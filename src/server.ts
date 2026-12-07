import express from 'express';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { Server, Socket } from 'socket.io';
import { RoomManager, Room, GameMove } from './rooms.js';
import { GameError } from './engine.js';

const PORT = Number(process.env.PORT ?? 3000);
const LOBBY_GRACE_MS = Number(process.env.LOBBY_GRACE_MS ?? 45_000);

const app = express();
const http = createServer(app);
const io = new Server(http);
const here = path.dirname(fileURLToPath(import.meta.url));
// no-cache: browsers revalidate on every load, so a rebuild is picked up immediately.
app.use(express.static(path.join(here, '..', 'public'), {
  setHeaders: res => res.setHeader('Cache-Control', 'no-cache'),
}));
app.get('/health', (_req, res) => res.send('ok'));

// socket.id -> { roomCode, memberId }
const sessions = new Map<string, { code: string; memberId: string }>();

/*
 * Socket.IO rooms. Every socket joins:
 *   - its game room (the room code): messages that are the same for everyone, like reactions
 *   - its seat channel ("seat:<memberId>"): lets us send to "everyone except this player"
 * Game state is NOT a room broadcast: each player gets their own view (only their own cards).
 */
const seatChannel = (memberId: string) => `seat:${memberId}`;

const manager = new RoomManager(broadcast, LOBBY_GRACE_MS);

/** Send each socket in the room its own view of the game. */
function broadcast(room: Room) {
  for (const sid of io.sockets.adapter.rooms.get(room.code) ?? []) {
    const s = sessions.get(sid);
    if (s) io.to(sid).emit('state', manager.stateFor(room, s.memberId));
  }
}

function bind(socket: Socket, code: string, memberId: string) {
  sessions.set(socket.id, { code, memberId });
  socket.join([code, seatChannel(memberId)]);
}

type Ack = (res: { ok: true; [k: string]: unknown } | { ok: false; error: string }) => void;

function guard(socket: Socket, ack: Ack | undefined, fn: () => Record<string, unknown> | void) {
  try {
    const extra = fn() ?? {};
    ack?.({ ok: true, ...extra });
  } catch (e) {
    const msg = e instanceof GameError ? e.message : 'Server error';
    if (!(e instanceof GameError)) console.error(e);
    ack?.({ ok: false, error: msg });
  }
}

function current(socket: Socket) {
  const s = sessions.get(socket.id);
  const room = s && manager.rooms.get(s.code);
  if (!s || !room) throw new GameError('Not in a room');
  return { room, memberId: s.memberId };
}

// Fingerprint of the client files: open tabs reload themselves when it changes after a deploy.
const publicDir = path.join(here, '..', 'public');
const BUILD = createHash('sha1')
  .update(readdirSync(publicDir).sort().map(f => { try { return f + readFileSync(path.join(publicDir, f)); } catch { return f; } }).join('|'))
  .digest('hex').slice(0, 10);

io.on('connection', socket => {
  socket.emit('hello', { build: BUILD });
  socket.on('create', (p: { name: string; settings?: unknown; avatar?: unknown }, ack?: Ack) => guard(socket, ack, () => {
    leave(socket);
    const { room, member } = manager.create(String(p?.name ?? ''), p?.settings, p?.avatar);
    bind(socket, room.code, member.id);
    broadcast(room);
    return { code: room.code, token: member.token, id: member.id };
  }));

  socket.on('join', (p: { code: string; name: string; token?: string; avatar?: unknown }, ack?: Ack) => guard(socket, ack, () => {
    leave(socket);
    const { room, member } = manager.join(String(p?.code ?? ''), String(p?.name ?? ''), p?.token, p?.avatar);
    bind(socket, room.code, member.id);
    broadcast(room);
    return { code: room.code, token: member.token, id: member.id };
  }));

  socket.on('start', (_p: unknown, ack?: Ack) => guard(socket, ack, () => {
    const { room, memberId } = current(socket);
    manager.start(room, memberId);
  }));

  socket.on('settings', (patch: unknown, ack?: Ack) => guard(socket, ack, () => {
    const { room, memberId } = current(socket);
    manager.updateSettings(room, memberId, patch);
  }));

  socket.on('toLobby', (_p: unknown, ack?: Ack) => guard(socket, ack, () => {
    const { room, memberId } = current(socket);
    manager.toLobby(room, memberId);
  }));

  socket.on('endGame', (_p: unknown, ack?: Ack) => guard(socket, ack, () => {
    const { room, memberId } = current(socket);
    const host = manager.endGame(room, memberId);
    io.to(room.code).except(seatChannel(memberId)).emit('notice', `${host} ended the game`);
  }));

  // Quick reactions: relayed to the room, not stored.
  socket.on('emote', (e: unknown, ack?: Ack) => guard(socket, ack, () => {
    const { room, memberId } = current(socket);
    const n = manager.emote(room, memberId, e);
    if (n === null) return;
    io.to(room.code).emit('emote', { from: memberId, e: n });
  }));

  socket.on('move', (m: GameMove, ack?: Ack) => guard(socket, ack, () => {
    const { room, memberId } = current(socket);
    manager.move(room, memberId, m);
  }));

  // Host removes a player: their tabs are told, unbound from the room, and can't rejoin with that seat.
  socket.on('kick', (p: { id?: string }, ack?: Ack) => guard(socket, ack, () => {
    const { room, memberId } = current(socket);
    const target = String(p?.id ?? '');
    const name = manager.kick(room, memberId, target);
    for (const sid of [...(io.sockets.adapter.rooms.get(seatChannel(target)) ?? [])]) {
      const ks = io.sockets.sockets.get(sid);
      sessions.delete(sid);
      ks?.leave(room.code); ks?.leave(seatChannel(target));
      ks?.emit('kicked', { code: room.code });
    }
    io.to(room.code).except(seatChannel(memberId)).emit('notice', `${name} was removed by the host`);
    broadcast(room);
    return { name };
  }));

  socket.on('leave', (_p: unknown, ack?: Ack) => guard(socket, ack, () => leave(socket, true)));
  socket.on('disconnect', () => leave(socket));
});

/** `immediate`: the player clicked Leave, so skip the lobby grace period. */
function leave(socket: Socket, immediate = false) {
  const s = sessions.get(socket.id);
  if (!s) return;
  sessions.delete(socket.id);
  socket.leave(s.code);
  socket.leave(seatChannel(s.memberId));
  const room = manager.rooms.get(s.code);
  if (!room) return;
  // Only mark disconnected if no other socket is bound to the same member.
  const stillHere = (io.sockets.adapter.rooms.get(seatChannel(s.memberId))?.size ?? 0) > 0;
  if (!stillHere) manager.disconnect(room, s.memberId, immediate);
  if (manager.rooms.has(room.code)) broadcast(room);
}

setInterval(() => manager.sweep(60 * 60 * 1000), 10 * 60 * 1000).unref();

http.listen(PORT, () => console.log(`Coup server on http://localhost:${PORT}`));
