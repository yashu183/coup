import { randomBytes, randomUUID } from 'node:crypto';
import {
  Game, GameError, GameEvent, createGame, changeCopies, note, removePlayer, takeAction, respond, chooseLoss, chooseExchange, autoMove, viewFor,
  ActionType, Response, MAX_PLAYERS, minCopiesFor } from './engine.js';

export interface Member {
  id: string;        // public id (seen by others)
  token: string;     // secret reconnect token (only the owner knows it)
  name: string;
  avatar: number;    // index into the client's avatar list
  connected: boolean;
  lastEmote?: number;
}

export const AVATAR_COUNT = 16;
export const EMOTE_COUNT = 10; // 8 reactions + 2 taunts ("Called it!", "Told you!")
const EMOTE_COOLDOWN_MS = 600;
const cleanAvatar = (a: unknown) => {
  const n = Number(a);
  return Number.isInteger(n) && n >= 0 && n < AVATAR_COUNT ? n : Math.floor(Math.random() * AVATAR_COUNT);
};

/** Per-room game settings. The host edits these in the lobby before each game. */
export interface RoomSettings {
  copies: number;          // copies of each character in the deck
  twoPlayerRule: boolean;  // 2-player games: the starting player begins with 1 coin
  openChallenges: boolean; // anyone may challenge a targeted action. Off: only the target (and the actor, against a block)
  responseSec: number;     // time to challenge / block / allow (0 = no limit)
  turnSec: number;         // time to pick an action on your turn (0 = no limit)
  choiceSec: number;       // time to pick a card to lose or cards to keep (0 = no limit)
  maxPlayers: number;      // seats at the table (2 to MAX_PLAYERS); joins beyond this are refused
}

/** Allowed values for each numeric setting (the client renders these as dropdowns). */
export const SETTING_CHOICES = {
  copies: [3, 4, 5, 6, 7, 8, 9],
  responseSec: [0, 10, 15, 20, 30, 45, 60],
  turnSec: [0, 30, 45, 60, 90, 120],
  choiceSec: [0, 15, 30, 45, 60],
  maxPlayers: [2, 3, 4, 5, 6, 7, 8, 9, 10],
} as const;

export const DEFAULT_SETTINGS: RoomSettings = {
  copies: 4, twoPlayerRule: true, openChallenges: false, responseSec: 20, turnSec: 0, choiceSec: 0, maxPlayers: 6,
};

/** Merge a (possibly untrusted) partial settings object onto `base`, rejecting bad values. */
export function applySettings(base: RoomSettings, patch: unknown): RoomSettings {
  const next = { ...base };
  if (!patch || typeof patch !== 'object') return next;
  const p = patch as Record<string, unknown>;
  for (const key of Object.keys(SETTING_CHOICES) as (keyof typeof SETTING_CHOICES)[]) {
    if (p[key] === undefined) continue;
    const v = Number(p[key]);
    if (!(SETTING_CHOICES[key] as readonly number[]).includes(v)) throw new GameError(`Invalid value for ${key}`);
    next[key] = v;
  }
  if (p.twoPlayerRule !== undefined) next.twoPlayerRule = !!p.twoPlayerRule;
  if (p.openChallenges !== undefined) next.openChallenges = !!p.openChallenges;
  return next;
}

export interface Room {
  code: string;
  hostId: string;
  settings: RoomSettings;
  members: Member[];
  game?: Game;
  /** Timer for whoever the game is waiting on (reaction window, turn, or card choice). */
  phaseTimer?: NodeJS.Timeout;
  /** The phase object the timer was armed for, so moves within one window don't reset it. */
  timedPhase?: Game['phase'];
  deadline?: { at: number; total: number };
  /** Last event seq already accounted for in a timer's animation allowance. */
  animSeq: number;
  /** Lobby members who dropped and are waiting out the grace period, keyed by member id. */
  leaveTimers: Map<string, NodeJS.Timeout>;
  /** Seat tokens of players the host removed: they can't rejoin with them. */
  kicked: Set<string>;
  /** Games won in this room, by member id. */
  wins: Record<string, number>;
  /** The finished game already counted in `wins`. */
  scored?: Game;
  lastActivity: number;
}

/**
 * Roughly how long the client spends animating each event (keep in sync with public/app.js).
 * Timers get this much extra so animations don't eat into anyone's decision time.
 */
const ANIM_MS: Record<GameEvent['type'], number> = {
  start: 1600, action: 2000, block: 2000, challenge: 1900, proof: 3500, bluff: 2000, blocked: 1500,
  lose: 2900, out: 1700, coins: 900, draw: 1100, exchanged: 900, strike: 2300, timeout: 1000, win: 0,
};
const MAX_ANIM_MS = 9000;

/** Which time limit applies to each phase. */
const TIMER_FOR: Record<Game['phase']['kind'], 'responseSec' | 'turnSec' | 'choiceSec' | undefined> = {
  respond: 'responseSec', action: 'turnSec', lose: 'choiceSec', exchange: 'choiceSec', over: undefined,
};

const secText = (v: number) => (v === 0 ? 'no limit' : v < 60 ? `${v} sec` : `${v / 60} min`);
/** Human-readable list of what changed, for the game log. */
function describeChanges(a: RoomSettings, b: RoomSettings): string[] {
  const out: string[] = [];
  if (a.copies !== b.copies) out.push(`copies of each character to ${b.copies} (${b.copies * 5} cards)`);
  if (a.twoPlayerRule !== b.twoPlayerRule) out.push(`the 2-player rule to ${b.twoPlayerRule ? 'on' : 'off'} (from next game)`);
  if (a.openChallenges !== b.openChallenges) out.push(`challenges on targeted actions to ${b.openChallenges ? 'anyone' : 'the target only'}`);
  if (a.responseSec !== b.responseSec) out.push(`the reaction window to ${secText(b.responseSec)}`);
  if (a.turnSec !== b.turnSec) out.push(`the turn time limit to ${secText(b.turnSec)}`);
  if (a.choiceSec !== b.choiceSec) out.push(`the card choice limit to ${secText(b.choiceSec)}`);
  if (a.maxPlayers !== b.maxPlayers) out.push(`the table size to ${b.maxPlayers} seats (from next game)`);
  return out;
}

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export { MAX_PLAYERS };

export class RoomManager {
  rooms = new Map<string, Room>();

  constructor(
    private onChange: (room: Room) => void,
    /** How long a dropped player keeps their lobby seat (and host role) before being removed. */
    private lobbyGraceMs = 45_000,
  ) {}

  private newCode(): string {
    for (;;) {
      const bytes = randomBytes(4);
      const code = [...bytes].map(b => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');
      if (!this.rooms.has(code)) return code;
    }
  }

  create(name: string, settings?: unknown, avatar?: unknown): { room: Room; member: Member } {
    const s = applySettings(DEFAULT_SETTINGS, settings);
    const member = this.newMember(name, avatar);
    const room: Room = {
      code: this.newCode(), hostId: member.id, settings: s, members: [member],
      leaveTimers: new Map(), kicked: new Set(), wins: {}, animSeq: 0, lastActivity: Date.now(),
    };
    this.rooms.set(room.code, room);
    return { room, member };
  }

  join(code: string, name: string, token?: string, avatar?: unknown): { room: Room; member: Member } {
    const room = this.rooms.get(code.toUpperCase().trim());
    if (!room) throw new GameError('Room not found');
    if (token && room.kicked.has(token)) throw new GameError('The host removed you from this room');
    const existing = token ? room.members.find(m => m.token === token) : undefined;
    if (existing) {
      existing.connected = true;
      this.cancelLeave(room, existing.id);
      return { room, member: existing };
    }
    if (this.running(room)) throw new GameError('Game already in progress');
    if (room.members.length >= room.settings.maxPlayers) throw new GameError(`Room is full (${room.settings.maxPlayers} seats)`);
    const member = this.newMember(name, avatar);
    room.members.push(member);
    room.lastActivity = Date.now();
    return { room, member };
  }

  private newMember(name: string, avatar?: unknown): Member {
    const clean = name.trim().slice(0, 16);
    if (!clean) throw new GameError('Enter a name');
    return { id: randomUUID().slice(0, 8), token: randomUUID(), name: clean, avatar: cleanAvatar(avatar), connected: true };
  }

  /** Validate an emote; returns false if the member is sending too fast. */
  emote(room: Room, memberId: string, e: unknown): number | null {
    const n = Number(e);
    if (!Number.isInteger(n) || n < 0 || n >= EMOTE_COUNT) throw new GameError('Unknown emote');
    const m = room.members.find(x => x.id === memberId);
    if (!m) throw new GameError('Not in this room');
    const now = Date.now();
    if (m.lastEmote && now - m.lastEmote < EMOTE_COOLDOWN_MS) return null;
    m.lastEmote = now;
    return n;
  }

  private running(room: Room) {
    return !!room.game && room.game.phase.kind !== 'over';
  }

  /**
   * Host changes settings. In the lobby they apply to the next game. During a game they apply
   * right away: copies change the court deck, and a changed time limit restarts the current countdown.
   */
  updateSettings(room: Room, memberId: string, patch: unknown) {
    if (room.hostId !== memberId) throw new GameError('Only the host can change settings');
    const prev = room.settings;
    const next = applySettings(prev, patch);
    if (next.maxPlayers < room.members.length) throw new GameError(`${room.members.length} players are already seated`);
    const g = this.running(room) ? room.game! : undefined;
    if (g && next.copies !== prev.copies) changeCopies(g, next.copies); // may throw: settings stay unchanged
    room.settings = next;
    room.lastActivity = Date.now();
    if (g) g.openChallenges = next.openChallenges; // takes effect from the next action
    if (g) {
      const host = room.members.find(m => m.id === memberId)?.name ?? 'Host';
      for (const line of describeChanges(prev, next)) note(g, `${host} changed ${line}.`);
      const key = TIMER_FOR[g.phase.kind];
      if (key && next[key] !== prev[key]) {
        // Restart the running countdown with the new limit (or stop it for "no limit").
        this.clearTimer(room);
        this.armTimer(room);
      }
    }
    this.onChange(room);
  }

  /** After a game ends, the host takes everyone back to the lobby (to change settings). */
  /** Host stops the current game early; everyone goes back to the lobby. Returns the host's name. */
  endGame(room: Room, memberId: string): string {
    if (room.hostId !== memberId) throw new GameError('Only the host can end the game');
    if (!room.game) throw new GameError('No game running');
    room.game = undefined;
    this.clearTimer(room);
    for (const m of room.members) if (!m.connected && !room.leaveTimers.has(m.id)) this.disconnect(room, m.id);
    this.onChange(room);
    return room.members.find(m => m.id === memberId)?.name ?? 'The host';
  }

  toLobby(room: Room, memberId: string) {
    if (room.hostId !== memberId) throw new GameError('Only the host can do that');
    if (this.running(room)) throw new GameError('Game still running');
    room.game = undefined;
    this.clearTimer(room);
    // Players who dropped mid-game now get the normal lobby grace period.
    for (const m of room.members) if (!m.connected && !room.leaveTimers.has(m.id)) this.disconnect(room, m.id);
    this.onChange(room);
  }

  /**
   * A member's last connection went away. During a game they keep their seat indefinitely.
   * In the lobby they keep it for a grace period (so a page reload doesn't cost them their
   * seat or host role), unless they left on purpose (`immediate`).
   */
  disconnect(room: Room, memberId: string, immediate = false) {
    const m = room.members.find(x => x.id === memberId);
    if (!m) return;
    m.connected = false;
    if (this.inGame(room, memberId)) return;
    this.cancelLeave(room, memberId);
    if (immediate || this.lobbyGraceMs <= 0) return this.remove(room, memberId);
    const t = setTimeout(() => {
      room.leaveTimers.delete(memberId);
      if (m.connected || this.inGame(room, memberId)) return;
      this.remove(room, memberId);
      if (this.rooms.has(room.code)) this.onChange(room);
    }, this.lobbyGraceMs);
    t.unref?.();
    room.leaveTimers.set(memberId, t);
  }

  /** True if the member holds a seat in a game that is still running. */
  private inGame(room: Room, memberId: string) {
    return this.running(room) && room.game!.players.some(p => p.id === memberId);
  }

  private cancelLeave(room: Room, memberId: string) {
    const t = room.leaveTimers.get(memberId);
    if (t) clearTimeout(t);
    room.leaveTimers.delete(memberId);
  }

  /** Drop a member, hand off host (preferring someone connected), and delete the room if it's empty. */
  private remove(room: Room, memberId: string) {
    room.members = room.members.filter(x => x.id !== memberId);
    if (room.hostId === memberId && room.members.length) {
      room.hostId = (room.members.find(x => x.connected) ?? room.members[0]).id;
    }
    if (room.members.length === 0) this.deleteRoom(room);
  }

  private deleteRoom(room: Room) {
    this.clearTimer(room);
    for (const t of room.leaveTimers.values()) clearTimeout(t);
    room.leaveTimers.clear();
    this.rooms.delete(room.code);
  }

  start(room: Room, memberId: string) {
    if (room.hostId !== memberId) throw new GameError('Only the host can start');
    if (this.running(room)) throw new GameError('Game already running');
    const seats = room.members.filter(m => m.connected);
    if (seats.length < 2) throw new GameError('Need at least 2 connected players');
    // Anyone still offline (mid-reload) when the game starts misses this game.
    for (const m of room.members.filter(x => !x.connected)) { this.cancelLeave(room, m.id); this.remove(room, m.id); }
    // Random seating order
    for (let i = seats.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [seats[i], seats[j]] = [seats[j], seats[i]];
    }
    // Big tables need a bigger deck: grow it rather than refuse to start.
    const need = minCopiesFor(seats.length);
    const grown = room.settings.copies < need;
    if (grown) room.settings = { ...room.settings, copies: need };
    const { copies, twoPlayerRule, openChallenges } = room.settings;
    room.game = createGame(seats.map(m => ({ id: m.id, name: m.name })), Math.random, { copies, twoPlayerRule, openChallenges });
    if (grown) note(room.game, `Deck grown to ${need} of each character (${need * 5} cards) for ${seats.length} players.`);
    room.animSeq = 0;
    this.afterMove(room);
  }

  /** Apply a game move from a member, then re-arm timers and broadcast. */
  /**
   * Host removes a player. Mid-game they forfeit (cards revealed) and play carries on.
   * Returns the player's name. The caller disconnects their sockets and broadcasts.
   */
  kick(room: Room, hostId: string, targetId: string): string {
    if (room.hostId !== hostId) throw new GameError('Only the host can remove players');
    if (targetId === hostId) throw new GameError('You cannot remove yourself');
    const m = room.members.find(x => x.id === targetId);
    if (!m) throw new GameError('That player has already left');
    const g = room.game;
    if (g && this.running(room) && g.players.some(p => p.id === targetId)) {
      removePlayer(g, targetId);
      this.afterMove(room, false);
    }
    room.kicked.add(m.token);
    this.cancelLeave(room, targetId);
    this.remove(room, targetId);
    room.lastActivity = Date.now();
    return m.name;
  }

  move(room: Room, memberId: string, msg: GameMove) {
    const g = room.game;
    if (!g) throw new GameError('No game running');
    switch (msg.kind) {
      case 'action': takeAction(g, memberId, msg.action, msg.target); break;
      case 'respond': respond(g, memberId, msg.response); break;
      case 'lose': chooseLoss(g, memberId, msg.index); break;
      case 'exchange': chooseExchange(g, memberId, msg.keep); break;
      default: throw new GameError('Unknown move');
    }
    this.afterMove(room);
  }

  private afterMove(room: Room, notify = true) {
    room.lastActivity = Date.now();
    const g = room.game;
    if (g?.phase.kind === 'over' && room.scored !== g) {
      room.scored = g;
      room.wins[g.phase.winner] = (room.wins[g.phase.winner] ?? 0) + 1;
    }
    const anim = this.takeAnimMs(room);
    this.armTimer(room, anim);
    if (notify) this.onChange(room);
  }

  /** Animation time for events produced since the last move. */
  private takeAnimMs(room: Room) {
    const g = room.game;
    if (!g) return 0;
    let ms = 0;
    for (const e of g.events) if (e.seq > room.animSeq) ms += ANIM_MS[e.type] ?? 0;
    room.animSeq = g.eventSeq;
    return Math.min(ms, MAX_ANIM_MS);
  }

  /** Start the countdown for the current phase, unless it's the same window that's already timed. */
  private armTimer(room: Room, animMs = 0) {
    const g = room.game;
    if (g && g.phase === room.timedPhase && room.phaseTimer) return;
    this.clearTimer(room);
    if (!g) return;
    const s = room.settings;
    const sec = { respond: s.responseSec, action: s.turnSec, lose: s.choiceSec, exchange: s.choiceSec, over: 0 }[g.phase.kind];
    if (!sec) return;
    const ms = sec * 1000;
    const phaseRef = g.phase;
    room.timedPhase = phaseRef;
    room.deadline = { at: Date.now() + animMs + ms, total: ms };
    room.phaseTimer = setTimeout(() => {
      room.phaseTimer = undefined;
      if (room.game?.phase !== phaseRef) return;
      try { autoMove(room.game); } catch (e) { console.error('autoMove failed', e); }
      this.afterMove(room);
    }, animMs + ms);
  }

  private clearTimer(room: Room) {
    if (room.phaseTimer) clearTimeout(room.phaseTimer);
    room.phaseTimer = undefined;
    room.timedPhase = undefined;
    room.deadline = undefined;
  }

  /** State sent to one member: lobby info + their private game view. */
  stateFor(room: Room, memberId: string) {
    return {
      room: {
        code: room.code,
        hostId: room.hostId,
        settings: room.settings,
        members: room.members.map(m => ({ id: m.id, name: m.name, avatar: m.avatar, connected: m.connected, wins: room.wins[m.id] ?? 0 })),
        deadline: room.deadline ? { ...room.deadline, now: Date.now() } : null,
      },
      you: memberId,
      game: room.game ? viewFor(room.game, memberId) : null,
    };
  }

  /** Remove rooms idle for longer than maxIdleMs. */
  sweep(maxIdleMs: number) {
    const now = Date.now();
    for (const room of this.rooms.values()) {
      const anyoneHere = room.members.some(m => m.connected);
      if (!anyoneHere && now - room.lastActivity > maxIdleMs) this.deleteRoom(room);
    }
  }
}

export type GameMove =
  | { kind: 'action'; action: ActionType; target?: string }
  | { kind: 'respond'; response: Response }
  | { kind: 'lose'; index: number }
  | { kind: 'exchange'; keep: number[] };
