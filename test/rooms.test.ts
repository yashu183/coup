import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { RoomManager, DEFAULT_SETTINGS } from '../src/rooms';

const GRACE = 45_000;

describe('lobby reconnect grace period', () => {
  let changes: number;
  let mgr: RoomManager;

  beforeEach(() => {
    vi.useFakeTimers();
    changes = 0;
    mgr = new RoomManager(() => { changes++; }, GRACE);
  });
  afterEach(() => vi.useRealTimers());

  function lobby() {
    const { room, member: host } = mgr.create('Host');
    const { member: guest } = mgr.join(room.code, 'Guest');
    return { room, host, guest };
  }

  it('keeps seat and host role when the host reloads within the grace period', () => {
    const { room, host } = lobby();
    mgr.disconnect(room, host.id);
    expect(room.members.find(m => m.id === host.id)?.connected).toBe(false);
    expect(room.hostId).toBe(host.id);

    vi.advanceTimersByTime(GRACE - 1);
    const { member } = mgr.join(room.code, 'Host', host.token);
    expect(member.id).toBe(host.id);
    expect(member.connected).toBe(true);
    expect(room.hostId).toBe(host.id);
    expect(room.members).toHaveLength(2);

    // The cancelled timer must not remove them later.
    vi.advanceTimersByTime(GRACE * 2);
    expect(room.members).toHaveLength(2);
    expect(room.hostId).toBe(host.id);
  });

  it('removes the member and hands off host after the grace period', () => {
    const { room, host, guest } = lobby();
    mgr.disconnect(room, host.id);
    vi.advanceTimersByTime(GRACE);
    expect(room.members.map(m => m.id)).toEqual([guest.id]);
    expect(room.hostId).toBe(guest.id);
    expect(changes).toBeGreaterThan(0);
  });

  it('keeps a lone player\'s room alive during the grace period, then deletes it', () => {
    const { room, member } = mgr.create('Solo');
    mgr.disconnect(room, member.id);
    expect(mgr.rooms.has(room.code)).toBe(true);
    expect(mgr.join(room.code, 'Solo', member.token).member.id).toBe(member.id);

    mgr.disconnect(room, member.id);
    vi.advanceTimersByTime(GRACE);
    expect(mgr.rooms.has(room.code)).toBe(false);
  });

  it('removes immediately when the player clicks Leave', () => {
    const { room, host, guest } = lobby();
    mgr.disconnect(room, host.id, true);
    expect(room.members.map(m => m.id)).toEqual([guest.id]);
    expect(room.hostId).toBe(guest.id);
  });

  it('drops still-offline members when the game starts', () => {
    const { room, host, guest } = lobby();
    const { member: third } = mgr.join(room.code, 'Third');
    mgr.disconnect(room, third.id);
    mgr.start(room, host.id);
    expect(room.members.map(m => m.id)).toEqual([host.id, guest.id]);
    expect(room.game!.players).toHaveLength(2);
    expect(() => mgr.join(room.code, 'Third', third.token)).toThrow('Game already in progress');
  });

  it('never removes a player who is in a running game', () => {
    const { room, host, guest } = lobby();
    mgr.start(room, host.id);
    mgr.disconnect(room, guest.id, true);
    vi.advanceTimersByTime(GRACE * 10);
    expect(room.members).toHaveLength(2);
    expect(mgr.join(room.code, 'Guest', guest.token).member.id).toBe(guest.id);
  });
});

describe('room settings', () => {
  let mgr: RoomManager;
  beforeEach(() => { vi.useFakeTimers(); mgr = new RoomManager(() => {}, 45_000); });
  afterEach(() => vi.useRealTimers());

  it('creates with defaults merged over the host\'s saved settings', () => {
    const { room } = mgr.create('Host', { copies: 5, turnSec: 60 });
    expect(room.settings).toEqual({ ...DEFAULT_SETTINGS, copies: 5, turnSec: 60 });
  });

  it('rejects values outside the allowed choices', () => {
    expect(() => mgr.create('Host', { copies: 10 })).toThrow('Invalid value for copies');
    const { room, member } = mgr.create('Host');
    expect(() => mgr.updateSettings(room, member.id, { responseSec: 7 })).toThrow();
    expect(room.settings).toEqual(DEFAULT_SETTINGS);
  });

  it('only the host can change settings; mid-game changes apply right away', () => {
    const { room, member: host } = mgr.create('Host');
    const { member: guest } = mgr.join(room.code, 'Guest');
    expect(() => mgr.updateSettings(room, guest.id, { copies: 3 })).toThrow('Only the host');
    mgr.updateSettings(room, host.id, { copies: 3, twoPlayerRule: false });
    expect(room.settings.copies).toBe(3);
    mgr.start(room, host.id);
    expect(room.game!.players.map(p => p.coins)).toEqual([2, 2]);
    expect(room.game!.deck.length).toBe(15 - 4);
    mgr.updateSettings(room, host.id, { copies: 5 });
    expect(room.game!.copies).toBe(5);
    expect(room.game!.deck.length).toBe(25 - 4);
    expect(room.game!.log.at(-1)).toContain('copies of each character to 5');
    expect(() => mgr.updateSettings(room, guest.id, { turnSec: 30 })).toThrow('Only the host');
  });

  it('a failed mid-game copies change leaves settings untouched', () => {
    const { room, member: host } = mgr.create('Host', { copies: 3 });
    mgr.join(room.code, 'Guest');
    mgr.start(room, host.id);
    const g = room.game!;
    mgr.updateSettings(room, host.id, { copies: 4 });
    g.deck = g.deck.filter(r => r !== 'duke'); // pretend every Duke is in play
    expect(() => mgr.updateSettings(room, host.id, { copies: 3, turnSec: 90 })).toThrow('not enough Duke');
    expect(room.settings.copies).toBe(4);
    expect(room.settings.turnSec).toBe(0);
  });

  it('changing the current phase\'s time limit restarts its countdown', () => {
    const { room, member: host } = mgr.create('Host', { turnSec: 30 });
    mgr.join(room.code, 'Guest');
    mgr.start(room, host.id);
    vi.advanceTimersByTime(20_000);
    mgr.updateSettings(room, host.id, { turnSec: 60 });
    expect(room.deadline!.total).toBe(60_000);
    expect(room.deadline!.at - Date.now()).toBe(60_000);
    mgr.updateSettings(room, host.id, { turnSec: 0 });
    expect(room.deadline).toBeUndefined();
    vi.advanceTimersByTime(600_000);
    expect(room.game!.phase.kind).toBe('action');
    expect(room.game!.turn).toBe(0);
  });

  it('toLobby clears a finished game so settings can change', () => {
    const { room, member: host } = mgr.create('Host');
    mgr.join(room.code, 'Guest');
    mgr.start(room, host.id);
    expect(() => mgr.toLobby(room, host.id)).toThrow('still running');
    room.game!.phase = { kind: 'over', winner: host.id };
    mgr.toLobby(room, host.id);
    expect(room.game).toBeUndefined();
  });

  it('turn timer auto-plays Income when it runs out', () => {
    const { room, member: host } = mgr.create('Host', { turnSec: 30, responseSec: 0 });
    mgr.join(room.code, 'Guest');
    mgr.start(room, host.id);
    const g = room.game!;
    const first = g.players[0];
    const coins = first.coins;
    expect(room.deadline?.total).toBe(30_000);
    // The deal animation (start event) is added on top of the 30s.
    expect(room.deadline!.at - Date.now()).toBeGreaterThan(30_000);
    vi.advanceTimersByTime(30_000);
    expect(first.coins).toBe(coins);
    vi.advanceTimersByTime(room.deadline!.at - Date.now());
    expect(first.coins).toBe(coins + 1);
    expect(g.turn).toBe(1);
    expect(g.log.some(l => l.includes('ran out of time'))).toBe(true);
  });

  it('reaction window is not reset by each individual pass', () => {
    const { room, member: host } = mgr.create('Host', { responseSec: 20 });
    const { member: b } = mgr.join(room.code, 'B');
    mgr.join(room.code, 'C');
    mgr.start(room, host.id);
    const g = room.game!;
    const actor = g.players[0].id;
    mgr.move(room, actor, { kind: 'action', action: 'tax' });
    const deadline = room.deadline!.at;
    vi.advanceTimersByTime(5_000);
    const passer = g.players.find(p => p.id !== actor)!.id;
    mgr.move(room, passer, { kind: 'respond', response: { type: 'pass' } });
    expect(room.deadline!.at).toBe(deadline);
    vi.advanceTimersByTime(deadline - Date.now());
    expect(g.phase.kind).toBe('action');
    expect(b).toBeDefined();
  });
});

describe('avatars, wins and emotes', () => {
  let mgr: RoomManager;
  beforeEach(() => { vi.useFakeTimers(); mgr = new RoomManager(() => {}, 45_000); });
  afterEach(() => vi.useRealTimers());

  it('keeps a valid avatar and replaces a bad one', () => {
    const { room, member } = mgr.create('Host', undefined, 5);
    expect(member.avatar).toBe(5);
    const { member: g } = mgr.join(room.code, 'Guest', undefined, 'evil');
    expect(Number.isInteger(g.avatar) && g.avatar >= 0 && g.avatar < 16).toBe(true);
  });

  it('counts each finished game once in the room tally', () => {
    const { room, member: host } = mgr.create('Host');
    const { member: guest } = mgr.join(room.code, 'Guest');
    mgr.start(room, host.id);
    const g = room.game!;
    const p0 = g.players[0].id, p1 = g.players[1].id;
    g.players[1].cards.forEach((c, i) => { c.revealed = i === 0; });
    g.players[0].coins = 7;
    mgr.move(room, p0, { kind: 'action', action: 'coup', target: p1 });
    expect(g.phase.kind).toBe('over');
    mgr.updateSettings(room, host.id, { turnSec: 30 }); // another broadcast must not double-count
    expect(mgr.stateFor(room, host.id).room.members.find(m => m.id === p0)!.wins).toBe(1);
    expect(guest).toBeDefined();
  });

  it('rate-limits emotes and rejects unknown ones', () => {
    const { room, member } = mgr.create('Host');
    expect(mgr.emote(room, member.id, 2)).toBe(2);
    expect(mgr.emote(room, member.id, 3)).toBeNull();
    vi.advanceTimersByTime(700);
    expect(mgr.emote(room, member.id, 3)).toBe(3);
    expect(() => mgr.emote(room, member.id, 99)).toThrow('Unknown emote');
  });
});

describe('big tables', () => {
  let mgr: RoomManager;
  beforeEach(() => { vi.useFakeTimers(); mgr = new RoomManager(() => {}, 45_000); });
  afterEach(() => vi.useRealTimers());

  it('seats up to 10 and grows the deck so everyone can be dealt in', () => {
    const { room, member: host } = mgr.create('P0', { copies: 3, maxPlayers: 10 });
    for (let i = 1; i < 10; i++) mgr.join(room.code, `P${i}`);
    expect(() => mgr.join(room.code, 'P10')).toThrow('Room is full (10 seats)');
    mgr.start(room, host.id);
    const g = room.game!;
    expect(g.players).toHaveLength(10);
    expect(room.settings.copies).toBe(5);
    expect(g.deck.length).toBe(25 - 20);
    expect(g.log.some(l => l.includes('Deck grown to 5'))).toBe(true);
  });

  it('keeps the host\'s deck size when it is already big enough', () => {
    const { room, member: host } = mgr.create('P0', { copies: 6, maxPlayers: 8 });
    for (let i = 1; i < 7; i++) mgr.join(room.code, `P${i}`);
    mgr.start(room, host.id);
    expect(room.settings.copies).toBe(6);
    expect(room.game!.log.some(l => l.includes('Deck grown'))).toBe(false);
  });

  it('only seats as many players as the table size the host picked', () => {
    const { room, member: host } = mgr.create('P0', { maxPlayers: 3 });
    expect(room.settings.maxPlayers).toBe(3);
    mgr.join(room.code, 'P1'); mgr.join(room.code, 'P2');
    expect(() => mgr.join(room.code, 'P3')).toThrow('Room is full (3 seats)');
    expect(() => mgr.updateSettings(room, host.id, { maxPlayers: 2 })).toThrow('3 players are already seated');
    mgr.updateSettings(room, host.id, { maxPlayers: 4 });
    expect(mgr.join(room.code, 'P3').member.name).toBe('P3');
    expect(() => mgr.create('X', { maxPlayers: 11 })).toThrow('Invalid value for maxPlayers');
  });

  it('defaults to a 6-seat table', () => {
    const { room } = mgr.create('P0');
    for (let i = 1; i < 6; i++) mgr.join(room.code, `P${i}`);
    expect(() => mgr.join(room.code, 'P6')).toThrow('Room is full (6 seats)');
  });
});

describe('ending a game early', () => {
  let mgr: RoomManager;
  beforeEach(() => { vi.useFakeTimers(); mgr = new RoomManager(() => {}, 45_000); });
  afterEach(() => vi.useRealTimers());

  it('only the host can end a running game, and it returns everyone to the lobby', () => {
    const { room, member: host } = mgr.create('Host', { turnSec: 30 });
    const { member: guest } = mgr.join(room.code, 'Guest');
    expect(() => mgr.endGame(room, host.id)).toThrow('No game running');
    mgr.start(room, host.id);
    expect(() => mgr.endGame(room, guest.id)).toThrow('Only the host');
    expect(mgr.endGame(room, host.id)).toBe('Host');
    expect(room.game).toBeUndefined();
    expect(room.deadline).toBeUndefined();
    vi.advanceTimersByTime(120_000); // the old turn timer must not fire
    expect(room.game).toBeUndefined();
    mgr.start(room, host.id); // and a new game can start right away
    expect(room.game!.players).toHaveLength(2);
  });
});

describe('host removes a player', () => {
  const mgr = () => new RoomManager(() => {}, GRACE);

  it('removes them from the lobby and refuses a rejoin with their seat', () => {
    const m = mgr();
    const { room, member: host } = m.create('Host');
    const { member: guest } = m.join(room.code, 'Guest');
    expect(m.kick(room, host.id, guest.id)).toBe('Guest');
    expect(room.members.map(x => x.id)).toEqual([host.id]);
    expect(() => m.join(room.code, 'Guest', guest.token)).toThrow(/removed/);
  });

  it('only the host can remove, and not themselves', () => {
    const m = mgr();
    const { room, member: host } = m.create('Host');
    const { member: guest } = m.join(room.code, 'Guest');
    expect(() => m.kick(room, guest.id, host.id)).toThrow(/Only the host/);
    expect(() => m.kick(room, host.id, host.id)).toThrow(/yourself/);
  });

  it('mid-game the removed player forfeits and the game carries on', () => {
    const m = mgr();
    const { room, member: host } = m.create('Host');
    const { member: a } = m.join(room.code, 'A');
    const { member: b } = m.join(room.code, 'B');
    m.start(room, host.id);
    m.kick(room, host.id, a.id);
    const g = room.game!;
    expect(g.players.find(p => p.id === a.id)!.cards.every(c => c.revealed)).toBe(true);
    expect(g.phase.kind).not.toBe('over');
    m.kick(room, host.id, b.id);
    expect(g.phase).toEqual({ kind: 'over', winner: host.id });
  });
});
