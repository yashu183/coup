import { describe, it, expect } from 'vitest';
import {
  Game, Role, createGame, takeAction, respond, chooseLoss, chooseExchange, passAll, viewFor,
  getPlayer, influence, GameError, changeCopies, minCopiesFor, removePlayer, currentPlayer,
} from '../src/engine';

/** Seeded RNG so games are reproducible. */
function rng(seed = 1) {
  return () => { seed = (seed * 16807) % 2147483647; return (seed - 1) / 2147483646; };
}

/** Create a game and force each player's hand (and coins) for deterministic tests. */
function setup(hands: Role[][], coins?: number[]): Game {
  const g = createGame(hands.map((_, i) => ({ id: `p${i}`, name: `P${i}` })), rng());
  hands.forEach((h, i) => {
    g.players[i].cards = h.map(role => ({ role, revealed: false }));
    g.players[i].coins = coins?.[i] ?? 2;
  });
  // Rebuild deck as the remainder of a full 15-card deck.
  const deck: Role[] = (['duke', 'assassin', 'captain', 'ambassador', 'contessa'] as Role[]).flatMap(r => [r, r, r]);
  for (const h of hands) for (const r of h) deck.splice(deck.indexOf(r), 1);
  g.deck = deck;
  return g;
}
const coins = (g: Game, id: string) => getPlayer(g, id).coins;
const passRest = (g: Game) => passAll(g);

describe('setup', () => {
  it('deals 2 cards and 2 coins each, 2-player starter gets 1', () => {
    const g = createGame([{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }], rng());
    expect(g.players.map(p => p.cards.length)).toEqual([2, 2]);
    expect(g.players.map(p => p.coins)).toEqual([1, 2]);
    expect(g.deck.length).toBe(11);
    const g3 = createGame(['a', 'b', 'c'].map(id => ({ id, name: id })), rng());
    expect(g3.players.every(p => p.coins === 2)).toBe(true);
  });
  it('builds the deck from the chosen copies per character', () => {
    const seats = [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }];
    for (const copies of [3, 4, 5, 9]) {
      const g = createGame(seats, rng(), { copies });
      const all = [...g.deck, ...g.players.flatMap(p => p.cards.map(c => c.role))];
      expect(all.length).toBe(copies * 5);
      for (const r of ['duke', 'assassin', 'captain', 'ambassador', 'contessa'] as Role[]) {
        expect(all.filter(x => x === r).length).toBe(copies);
      }
    }
    expect(() => createGame(seats, rng(), { copies: 2 })).toThrow(GameError);
    expect(() => createGame(seats, rng(), { copies: 10 })).toThrow(GameError);
    expect(createGame(seats, rng(), { twoPlayerRule: false }).players.map(p => p.coins)).toEqual([2, 2]);
  });
  it('rejects bad player counts', () => {
    expect(() => createGame([{ id: 'a', name: 'A' }])).toThrow(GameError);
  });
});

describe('basic actions', () => {
  it('income resolves immediately and passes the turn', () => {
    const g = setup([['duke', 'duke'], ['captain', 'contessa'], ['assassin', 'ambassador']]);
    takeAction(g, 'p0', 'income');
    expect(coins(g, 'p0')).toBe(3);
    expect(g.turn).toBe(1);
    expect(g.phase.kind).toBe('action');
  });

  it('rejects out-of-turn and unaffordable actions', () => {
    const g = setup([['duke', 'duke'], ['captain', 'contessa']]);
    expect(() => takeAction(g, 'p1', 'income')).toThrow('Not your turn');
    expect(() => takeAction(g, 'p0', 'coup', 'p1')).toThrow(/costs 7/);
    expect(() => takeAction(g, 'p0', 'assassinate', 'p1')).toThrow(/costs 3/);
  });

  it('forces a coup at 10+ coins', () => {
    const g = setup([['duke', 'duke'], ['captain', 'contessa']], [10, 2]);
    expect(() => takeAction(g, 'p0', 'income')).toThrow(/must Coup/);
    takeAction(g, 'p0', 'coup', 'p1');
    expect(g.phase).toMatchObject({ kind: 'lose', player: 'p1' });
    chooseLoss(g, 'p1', 0);
    expect(getPlayer(g, 'p1').cards[0].revealed).toBe(true);
    expect(coins(g, 'p0')).toBe(3);
  });

  it('unchallenged tax gives 3', () => {
    const g = setup([['contessa', 'contessa'], ['captain', 'captain'], ['assassin', 'assassin']]);
    takeAction(g, 'p0', 'tax');
    respond(g, 'p1', { type: 'pass' });
    respond(g, 'p2', { type: 'pass' });
    expect(coins(g, 'p0')).toBe(5);
  });
});

describe('challenges', () => {
  it('bluffer loses a card and the action fails', () => {
    const g = setup([['contessa', 'captain'], ['duke', 'duke'], ['assassin', 'assassin']]);
    takeAction(g, 'p0', 'tax');
    respond(g, 'p1', { type: 'challenge' });
    expect(g.phase).toMatchObject({ kind: 'lose', player: 'p0' });
    chooseLoss(g, 'p0', 1);
    expect(coins(g, 'p0')).toBe(2);
    expect(g.turn).toBe(1);
  });

  it('honest claimant swaps card; challenger loses a card; action resolves', () => {
    const g = setup([['duke', 'contessa'], ['captain', 'captain'], ['assassin', 'assassin']]);
    takeAction(g, 'p0', 'tax');
    respond(g, 'p1', { type: 'challenge' });
    // p1 has 2 cards so must choose
    expect(g.phase).toMatchObject({ kind: 'lose', player: 'p1' });
    chooseLoss(g, 'p1', 0);
    expect(coins(g, 'p0')).toBe(5);
    expect(g.deck.length).toBe(15 - 6); // revealed card went back, replacement drawn
  });
});

describe('blocks', () => {
  it('foreign aid can be blocked by any Duke; unchallenged block stands', () => {
    const g = setup([['captain', 'captain'], ['contessa', 'contessa'], ['duke', 'assassin']]);
    takeAction(g, 'p0', 'foreign_aid');
    respond(g, 'p2', { type: 'block', role: 'duke' });
    expect(g.phase).toMatchObject({ kind: 'respond', window: 'block' });
    passRest(g);
    expect(coins(g, 'p0')).toBe(2);
    expect(g.turn).toBe(1);
  });

  it('challenging a bluffed block makes the action go through', () => {
    const g = setup([['captain', 'captain'], ['contessa', 'contessa'], ['ambassador', 'assassin']]);
    takeAction(g, 'p0', 'foreign_aid');
    respond(g, 'p2', { type: 'block', role: 'duke' });
    respond(g, 'p0', { type: 'challenge' });
    chooseLoss(g, 'p2', 0);
    expect(coins(g, 'p0')).toBe(4);
  });

  it('only the target may block a steal', () => {
    const g = setup([['captain', 'duke'], ['contessa', 'contessa'], ['ambassador', 'captain']]);
    takeAction(g, 'p0', 'steal', 'p1');
    expect(() => respond(g, 'p2', { type: 'block', role: 'captain' })).toThrow(/cannot block/);
    respond(g, 'p1', { type: 'block', role: 'ambassador' });
    passRest(g);
    expect(coins(g, 'p1')).toBe(2);
  });

  it('steal takes at most what the target has', () => {
    const g = setup([['captain', 'duke'], ['contessa', 'contessa']], [2, 1]);
    takeAction(g, 'p0', 'steal', 'p1');
    passRest(g);
    expect(coins(g, 'p0')).toBe(3);
    expect(coins(g, 'p1')).toBe(0);
  });
});

describe('assassination edge cases', () => {
  it('Contessa block stops it but the 3 coins stay spent', () => {
    const g = setup([['assassin', 'duke'], ['contessa', 'captain'], ['duke', 'duke']], [3, 2, 2]);
    takeAction(g, 'p0', 'assassinate', 'p1');
    respond(g, 'p1', { type: 'block', role: 'contessa' });
    passRest(g);
    expect(coins(g, 'p0')).toBe(0);
    expect(influence(getPlayer(g, 'p1'))).toBe(2);
  });

  it('target who wrongly challenges then still may block with Contessa', () => {
    const g = setup([['assassin', 'duke'], ['contessa', 'captain'], ['duke', 'duke']], [3, 2, 2]);
    takeAction(g, 'p0', 'assassinate', 'p1');
    respond(g, 'p1', { type: 'challenge' });     // p0 really has Assassin
    chooseLoss(g, 'p1', 1);                       // gives up Captain
    // Block window reopens for the target
    expect(g.phase).toMatchObject({ kind: 'respond', window: 'action', allowChallenge: false, allowBlock: true, waiting: ['p1'] });
    respond(g, 'p1', { type: 'block', role: 'contessa' });
    passRest(g);
    expect(influence(getPlayer(g, 'p1'))).toBe(1);
  });

  it('bluffed Contessa that gets challenged loses both cards (double loss)', () => {
    const g = setup([['assassin', 'duke'], ['captain', 'captain'], ['duke', 'duke']], [3, 2, 2]);
    takeAction(g, 'p0', 'assassinate', 'p1');
    respond(g, 'p1', { type: 'block', role: 'contessa' });
    respond(g, 'p0', { type: 'challenge' });
    chooseLoss(g, 'p1', 0);                      // lost the challenge
    // assassination now resolves; last card auto-revealed
    expect(influence(getPlayer(g, 'p1'))).toBe(0);
    expect(g.turn).toBe(2); // p1 skipped as eliminated
  });
});

describe('exchange', () => {
  it('lets the actor keep the right number of cards and returns the rest', () => {
    const g = setup([['ambassador', 'contessa'], ['duke', 'duke']]);
    takeAction(g, 'p0', 'exchange');
    passRest(g);
    expect(g.phase.kind).toBe('exchange');
    if (g.phase.kind !== 'exchange') return;
    expect(g.phase.options.length).toBe(4);
    expect(() => chooseExchange(g, 'p0', [0])).toThrow(/exactly 2/);
    const opts = [...g.phase.options];
    chooseExchange(g, 'p0', [2, 3]);
    expect(getPlayer(g, 'p0').cards.map(c => c.role)).toEqual([opts[2], opts[3]]);
    expect(g.deck.length).toBe(11);
  });

  it('hides exchange options and opponents\' cards from other viewers', () => {
    const g = setup([['ambassador', 'contessa'], ['duke', 'duke']]);
    takeAction(g, 'p0', 'exchange');
    passRest(g);
    const mine = viewFor(g, 'p0');
    const theirs = viewFor(g, 'p1');
    expect(mine.phase.kind === 'exchange' && mine.phase.options?.length).toBe(4);
    expect(theirs.phase.kind === 'exchange' && theirs.phase.options).toBeUndefined();
    expect(theirs.players[0].cards.every(c => c.role === null)).toBe(true);
    expect(theirs.players[1].cards.every(c => c.role !== null)).toBe(true);
  });
});

describe('game end', () => {
  it('declares a winner when one player remains', () => {
    const g = setup([['duke', 'duke'], ['captain', 'contessa']], [7, 2]);
    getPlayer(g, 'p1').cards[0].revealed = true;
    takeAction(g, 'p0', 'coup', 'p1');
    expect(g.phase).toEqual({ kind: 'over', winner: 'p0' });
  });

  it('plays random full games to completion without errors', () => {
    for (let seed = 1; seed <= 300; seed++) {
      const r = rng(seed);
      const n = 2 + (seed % 5);
      const g = createGame(Array.from({ length: n }, (_, i) => ({ id: `p${i}`, name: `P${i}` })), r);
      let steps = 0;
      while (g.phase.kind !== 'over' && steps++ < 5000) {
        const ph = g.phase;
        if (ph.kind === 'action') {
          const me = g.players[g.turn];
          const others = g.players.filter(p => p.id !== me.id && influence(p) > 0);
          const tgt = others[Math.floor(r() * others.length)].id;
          const opts: [any, string?][] = me.coins >= 10 ? [['coup', tgt]] : [
            ['income'], ['foreign_aid'], ['tax'], ['exchange'], ['steal', tgt],
            ...(me.coins >= 3 ? [['assassinate', tgt] as [any, string]] : []),
            ...(me.coins >= 7 ? [['coup', tgt] as [any, string]] : []),
          ];
          const [a, t] = opts[Math.floor(r() * opts.length)];
          takeAction(g, me.id, a, t);
        } else if (ph.kind === 'respond') {
          const who = ph.waiting[Math.floor(r() * ph.waiting.length)];
          const x = r();
          const v = viewFor(g, who);
          const blockRoles = v.phase.kind === 'respond' ? v.phase.myBlockRoles : [];
          if (x < 0.15 && ph.allowChallenge) respond(g, who, { type: 'challenge' });
          else if (x < 0.3 && blockRoles.length) respond(g, who, { type: 'block', role: blockRoles[0] });
          else respond(g, who, { type: 'pass' });
        } else if (ph.kind === 'lose') {
          const p = getPlayer(g, ph.player);
          chooseLoss(g, p.id, p.cards.findIndex(c => !c.revealed));
        } else if (ph.kind === 'exchange') {
          chooseExchange(g, ph.player, Array.from({ length: ph.keep }, (_, i) => i));
        }
        // Card conservation: 15 cards always
        const total = g.deck.length + g.players.reduce((s, p) => s + p.cards.length, 0)
          + (g.phase.kind === 'exchange' ? 2 : 0);
        expect(total).toBe(15);
      }
      expect(g.phase.kind).toBe('over');
    }
  });
});

describe('event stream', () => {
  const types = (g: Game, from = 0) => g.events.filter(e => e.seq > from).map(e => e.type);

  it('starts with a start event', () => {
    const g = setup([['duke', 'duke'], ['captain', 'contessa']]);
    expect(g.events[0]).toMatchObject({ type: 'start', seq: 1, order: ['p0', 'p1'] });
  });

  it('records a caught bluff and the chosen card', () => {
    const g = setup([['captain', 'contessa'], ['duke', 'assassin']]);
    const s = g.eventSeq;
    takeAction(g, 'p0', 'tax');
    respond(g, 'p1', { type: 'challenge' });
    expect(types(g, s)).toEqual(['action', 'challenge', 'bluff']);
    chooseLoss(g, 'p0', 1);
    expect(g.events.at(-1)).toMatchObject({ type: 'lose', player: 'p0', role: 'contessa', index: 1 });
  });

  it('records a proof with the card index before it is swapped', () => {
    const g = setup([['captain', 'duke'], ['ambassador', 'assassin']]);
    const s = g.eventSeq;
    takeAction(g, 'p0', 'tax');
    respond(g, 'p1', { type: 'challenge' });
    expect(g.events.filter(e => e.seq > s).find(e => e.type === 'proof')).toMatchObject({ player: 'p0', role: 'duke', index: 1 });
  });

  it('records coins, strikes, eliminations and the win', () => {
    const g = setup([['duke', 'duke'], ['captain', 'contessa']], [7, 2]);
    getPlayer(g, 'p1').cards[0].revealed = true;
    const s = g.eventSeq;
    takeAction(g, 'p0', 'coup', 'p1');
    expect(types(g, s)).toEqual(['action', 'coins', 'strike', 'lose', 'out', 'win']);
    expect(g.events.find(e => e.seq > s && e.type === 'coins')).toMatchObject({ player: 'p0', delta: -7 });
  });

  it('steal records where the coins came from', () => {
    const g = setup([['captain', 'duke'], ['duke', 'duke']], [2, 5]);
    takeAction(g, 'p0', 'steal', 'p1');
    passRest(g); // no challenge
    passRest(g); // no block
    expect(g.events.at(-1)).toMatchObject({ type: 'coins', player: 'p0', delta: 2, from: 'p1' });
  });

  it('exchange events never reveal the drawn roles', () => {
    const g = setup([['ambassador', 'duke'], ['captain', 'contessa']]);
    takeAction(g, 'p0', 'exchange');
    passRest(g);
    const draw = g.events.find(e => e.type === 'draw')!;
    expect(draw).toEqual({ type: 'draw', player: 'p0', count: 2, seq: draw.seq });
    chooseExchange(g, 'p0', [0, 1]);
    expect(g.events.at(-1)).toMatchObject({ type: 'exchanged', player: 'p0', count: 2 });
    expect(viewFor(g, 'p1').events).toBe(g.events);
  });
});

describe('changing copies mid-game', () => {
  const count = (g: Game, r: Role) => g.deck.filter(x => x === r).length
    + g.players.flatMap(p => p.cards).filter(c => c.role === r).length;

  it('adds copies to the deck', () => {
    const g = createGame([{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }], rng(), { copies: 3 });
    changeCopies(g, 5);
    expect(g.copies).toBe(5);
    for (const r of ['duke', 'assassin', 'captain', 'ambassador', 'contessa'] as Role[]) expect(count(g, r)).toBe(5);
  });

  it('removes copies from the deck when it can', () => {
    const g = setup([['duke', 'captain'], ['contessa', 'assassin']]);
    g.copies = 3;
    changeCopies(g, 4);
    changeCopies(g, 3);
    for (const r of ['duke', 'assassin', 'captain', 'ambassador', 'contessa'] as Role[]) expect(count(g, r)).toBe(3);
  });

  it('refuses to remove cards that are in play', () => {
    const g = setup([['duke', 'duke'], ['duke', 'captain']]);
    g.copies = 3;
    // all three Dukes are in hands, so dropping copies would need a Duke from the deck
    expect(() => changeCopies(g, 2)).toThrow(GameError);
    g.copies = 4; g.deck.push('duke', 'assassin', 'captain', 'ambassador', 'contessa');
    changeCopies(g, 3);
    expect(() => changeCopies(g, 3 - 1)).toThrow();
  });
});

describe('end-of-game stats', () => {
  it('counts bluffs, catches and cards taken, and keeps them secret until the end', () => {
    const g = setup([['captain', 'contessa'], ['duke', 'assassin']]);
    takeAction(g, 'p0', 'tax');            // bluff: p0 has no Duke
    respond(g, 'p1', { type: 'challenge' });
    chooseLoss(g, 'p0', 0);
    expect(g.stats.p0).toMatchObject({ claims: 1, bluffs: 1, bluffsCaught: 1 });
    expect(g.stats.p1).toMatchObject({ challengesWon: 1, cardsTaken: 1 });

    const mid = viewFor(g, 'p1');
    expect(mid.stats).toBeUndefined();
    expect(mid.players[0].cards.filter(c => !c.revealed).every(c => c.role === null)).toBe(true);

    takeAction(g, 'p1', 'tax');            // honest
    passRest(g);
    expect(g.stats.p1).toMatchObject({ claims: 1, bluffs: 0, coinsGained: 3 });

    getPlayer(g, 'p1').coins = 7;
    takeAction(g, 'p0', 'income');
    takeAction(g, 'p1', 'coup', 'p0');
    expect(g.phase.kind).toBe('over');
    const end = viewFor(g, 'p1');
    expect(end.stats?.p1.cardsTaken).toBe(2);
    expect(end.outOrder).toEqual(['p0']);
    expect(end.players[0].cards.every(c => c.role !== null)).toBe(true); // hands shown at the end
  });

  it('counts a failed challenge against the challenger', () => {
    const g = setup([['duke', 'captain'], ['contessa', 'assassin']]);
    takeAction(g, 'p0', 'tax');
    respond(g, 'p1', { type: 'challenge' });
    expect(g.stats.p1.challengesLost).toBe(1);
    expect(g.stats.p0).toMatchObject({ bluffs: 0, cardsTaken: 1 });
  });
});

describe('player limits', () => {
  it('needs enough copies for the table size', () => {
    const seats = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `p${i}`, name: `P${i}` }));
    expect(minCopiesFor(6)).toBe(3);
    expect(minCopiesFor(7)).toBe(4);
    expect(minCopiesFor(8)).toBe(4);
    expect(minCopiesFor(10)).toBe(5);
    expect(() => createGame(seats(7), Math.random, { copies: 3 })).toThrow('7 players need at least 4');
    expect(createGame(seats(10), Math.random, { copies: 5 }).players).toHaveLength(10);
    expect(() => createGame(seats(11), Math.random, { copies: 9 })).toThrow('2–10 players');
  });
});

describe('open challenges off (target-only house rule)', () => {
  const closed = (hands: Role[][], c?: number[]) => { const g = setup(hands, c); g.openChallenges = false; return g; };

  it('only the target answers an Assassinate, and only the actor can challenge its block', () => {
    const g = closed([['assassin', 'duke'], ['contessa', 'captain'], ['duke', 'duke']], [3, 2, 2]);
    takeAction(g, 'p0', 'assassinate', 'p1');
    expect(g.phase).toMatchObject({ kind: 'respond', window: 'action', waiting: ['p1'] });
    expect(() => respond(g, 'p2', { type: 'challenge' })).toThrow(GameError);
    respond(g, 'p1', { type: 'block', role: 'contessa' });
    expect(g.phase).toMatchObject({ kind: 'respond', window: 'block', waiting: ['p0'] });
  });

  it('only the target answers a Steal', () => {
    const g = closed([['captain', 'duke'], ['duke', 'duke'], ['duke', 'duke']]);
    takeAction(g, 'p0', 'steal', 'p1');
    expect(g.phase).toMatchObject({ waiting: ['p1'] });
  });

  it('untargeted claims and Foreign Aid stay open to everyone', () => {
    const g = closed([['duke', 'duke'], ['captain', 'captain'], ['captain', 'captain']]);
    takeAction(g, 'p0', 'tax');
    expect(g.phase).toMatchObject({ waiting: ['p1', 'p2'] });
    passRest(g);
    takeAction(g, 'p1', 'foreign_aid');
    expect((g.phase as any).waiting.sort()).toEqual(['p0', 'p2']);
    respond(g, 'p2', { type: 'block', role: 'duke' });
    expect(g.phase).toMatchObject({ window: 'block' });
    expect((g.phase as any).waiting.sort()).toEqual(['p0', 'p1']);
  });
});

describe('host removes a player mid-game', () => {
  it('removing the player whose turn it is moves the turn on', () => {
    const g = setup([['duke', 'duke'], ['captain', 'captain'], ['contessa', 'contessa']]);
    removePlayer(g, 'p0');
    expect(influence(getPlayer(g, 'p0'))).toBe(0);
    expect(currentPlayer(g).id).toBe('p1');
    expect(g.phase.kind).toBe('action');
  });

  it('a removed claimant voids their action', () => {
    const g = setup([['duke', 'duke'], ['captain', 'captain'], ['contessa', 'contessa']]);
    takeAction(g, 'p0', 'tax');
    removePlayer(g, 'p0');
    expect(coins(g, 'p0')).toBe(2);
    expect(currentPlayer(g).id).toBe('p1');
  });

  it('the last undecided player being removed lets the action resolve', () => {
    const g = setup([['duke', 'duke'], ['captain', 'captain'], ['contessa', 'contessa']]);
    takeAction(g, 'p0', 'tax');
    respond(g, 'p1', { type: 'pass' });
    removePlayer(g, 'p2');
    expect(coins(g, 'p0')).toBe(5);
    expect(currentPlayer(g).id).toBe('p1');
  });

  it('a removed blocker voids the block, so the action goes through', () => {
    const g = setup([['captain', 'duke'], ['captain', 'ambassador'], ['contessa', 'contessa']], [2, 2, 2]);
    takeAction(g, 'p0', 'foreign_aid');
    respond(g, 'p2', { type: 'block', role: 'duke' });
    removePlayer(g, 'p2');
    expect(coins(g, 'p0')).toBe(4);
  });

  it('a removed player who must lose a card no longer holds up the game', () => {
    const g = setup([['assassin', 'duke'], ['captain', 'captain'], ['contessa', 'contessa']], [3, 2, 2]);
    takeAction(g, 'p0', 'assassinate', 'p1');
    passRest(g);
    expect(g.phase).toMatchObject({ kind: 'lose', player: 'p1' });
    removePlayer(g, 'p1');
    expect(currentPlayer(g).id).toBe('p2');
    expect(g.phase.kind).toBe('action');
  });

  it('a removed exchanger returns the drawn cards', () => {
    const g = setup([['ambassador', 'duke'], ['captain', 'captain'], ['contessa', 'contessa']]);
    const before = g.deck.length;
    takeAction(g, 'p0', 'exchange');
    passRest(g);
    removePlayer(g, 'p0');
    expect(g.deck.length).toBe(before);
    expect(currentPlayer(g).id).toBe('p1');
  });

  it('removing down to one player ends the game', () => {
    const g = setup([['duke', 'duke'], ['captain', 'captain']]);
    removePlayer(g, 'p1');
    expect(g.phase).toEqual({ kind: 'over', winner: 'p0' });
  });
});
