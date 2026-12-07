// Pure Coup rules engine. No I/O: the server feeds it player inputs and
// broadcasts per-player views. All functions mutate the Game in place and
// throw GameError on illegal input.

export type Role = 'duke' | 'assassin' | 'captain' | 'ambassador' | 'contessa';
export const ROLES: Role[] = ['duke', 'assassin', 'captain', 'ambassador', 'contessa'];

export type ActionType =
  | 'income' | 'foreign_aid' | 'coup'
  | 'tax' | 'assassinate' | 'steal' | 'exchange';

interface ActionSpec {
  cost: number;
  role?: Role;              // character claimed (challengeable)
  targeted: boolean;
  blockers?: Role[];        // roles that can block it
  blockBy?: 'anyone' | 'target';
}

export const ACTIONS: Record<ActionType, ActionSpec> = {
  income:      { cost: 0, targeted: false },
  foreign_aid: { cost: 0, targeted: false, blockers: ['duke'], blockBy: 'anyone' },
  coup:        { cost: 7, targeted: true },
  tax:         { cost: 0, role: 'duke', targeted: false },
  assassinate: { cost: 3, role: 'assassin', targeted: true, blockers: ['contessa'], blockBy: 'target' },
  steal:       { cost: 0, role: 'captain', targeted: true, blockers: ['captain', 'ambassador'], blockBy: 'target' },
  exchange:    { cost: 0, role: 'ambassador', targeted: false },
};

export const MUST_COUP_AT = 10;
export const MIN_COPIES = 3;
export const MAX_COPIES = 9;
export const DEFAULT_COPIES = 3;

export interface Card { role: Role; revealed: boolean }
export interface Player { id: string; name: string; coins: number; cards: Card[] }
export interface PendingAction { type: ActionType; actor: string; target?: string }

/** What to do after an influence loss (or other interruption) completes. */
export type Step = { t: 'resolve' } | { t: 'openBlock' } | { t: 'endTurn' };

export type Phase =
  | { kind: 'action' }
  | {
      kind: 'respond';
      window: 'action' | 'block';
      waiting: string[];            // players who still need to respond
      allowChallenge: boolean;
      allowBlock: boolean;
      block?: { by: string; role: Role };
    }
  | { kind: 'lose'; player: string; next: Step }
  | { kind: 'exchange'; player: string; options: Role[]; keep: number }
  | { kind: 'over'; winner: string };

export type Response =
  | { type: 'pass' }
  | { type: 'challenge' }
  | { type: 'block'; role: Role };

/**
 * Public, ordered record of what just happened, so clients can animate it.
 * Only contains information every player is allowed to see.
 */
export type GameEventBody =
  | { type: 'start'; order: string[] }
  | { type: 'action'; actor: string; action: ActionType; target?: string; role?: Role }
  | { type: 'block'; by: string; role: Role }
  | { type: 'challenge'; by: string; claimant: string; role: Role }
  | { type: 'proof'; player: string; role: Role; index: number }   // claimant shows the card, then swaps it
  | { type: 'bluff'; player: string; role: Role }
  | { type: 'blocked'; action: ActionType }                         // a block stood, the action fails
  | { type: 'lose'; player: string; role: Role; index: number }     // a card is turned face up
  | { type: 'out'; player: string }
  | { type: 'coins'; player: string; delta: number; from?: string } // from: another player (steal); else the bank
  | { type: 'draw'; player: string; count: number }                 // exchange: draw from the deck
  | { type: 'exchanged'; player: string; count: number }            // exchange: return to the deck
  | { type: 'strike'; actor: string; target: string; action: 'coup' | 'assassinate' } // the hit lands
  | { type: 'timeout'; player: string }
  | { type: 'win'; player: string };
export type GameEvent = GameEventBody & { seq: number };
const MAX_EVENTS = 40;

export interface Game {
  players: Player[];
  deck: Role[];
  turn: number;                     // index into players
  phase: Phase;
  pending?: PendingAction;
  log: string[];
  events: GameEvent[];
  eventSeq: number;
  copies: number;                   // copies of each character the deck was built with
  /** Per-player stats. Secret (they reveal bluffs), so only sent to clients once the game is over. */
  stats: Record<string, PlayerStats>;
  outOrder: string[];               // player ids in the order they were eliminated
  /** Off: a targeted action (Assassinate, Steal) is answered only by its target, and a block of it only by the actor. */
  openChallenges?: boolean;
  rng: () => number;
}

export interface PlayerStats {
  claims: number;          // character claims made (actions + blocks)
  bluffs: number;          // claims made without holding the character
  bluffsCaught: number;    // bluffs exposed by a challenge
  challengesWon: number;
  challengesLost: number;
  coinsGained: number;
  cardsTaken: number;      // cards other players lost because of you
}
const blankStats = (): PlayerStats => ({
  claims: 0, bluffs: 0, bluffsCaught: 0, challengesWon: 0, challengesLost: 0, coinsGained: 0, cardsTaken: 0,
});

export class GameError extends Error {}

// ---------- helpers ----------

function fail(msg: string): never { throw new GameError(msg); }

export const influence = (p: Player) => p.cards.filter(c => !c.revealed).length;
export const isAlive = (p: Player) => influence(p) > 0;

function shuffle<T>(arr: T[], rng: () => number) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
}

export function getPlayer(g: Game, id: string): Player {
  return g.players.find(p => p.id === id) ?? fail('Unknown player');
}

const nameOf = (g: Game, id: string) => getPlayer(g, id).name;
const log = (g: Game, msg: string) => { g.log.push(msg); if (g.log.length > 200) g.log.shift(); };
function emit(g: Game, e: GameEventBody) {
  track(g, e);
  g.events.push({ ...e, seq: ++g.eventSeq } as GameEvent);
  if (g.events.length > MAX_EVENTS) g.events.shift();
}
const st = (g: Game, id: string) => (g.stats[id] ??= blankStats());
const holds = (g: Game, id: string, role: Role) => getPlayer(g, id).cards.some(c => !c.revealed && c.role === role);
/** Update stats from an event (called before the state it describes changes further). */
function track(g: Game, e: GameEventBody) {
  switch (e.type) {
    case 'action':
      if (e.role) { st(g, e.actor).claims++; if (!holds(g, e.actor, e.role)) st(g, e.actor).bluffs++; }
      break;
    case 'block':
      st(g, e.by).claims++; if (!holds(g, e.by, e.role)) st(g, e.by).bluffs++;
      break;
    case 'coins': if (e.delta > 0) st(g, e.player).coinsGained += e.delta; break;
    case 'strike': st(g, e.actor).cardsTaken++; break;
    case 'bluff': st(g, e.player).bluffsCaught++; break;
    case 'out': g.outOrder.push(e.player); break;
  }
}
export const currentPlayer = (g: Game) => g.players[g.turn];
const aliveOthers = (g: Game, id: string) => g.players.filter(p => p.id !== id && isAlive(p));

const ROLE_LABEL: Record<Role, string> = {
  duke: 'Duke', assassin: 'Assassin', captain: 'Captain', ambassador: 'Ambassador', contessa: 'Contessa',
};
const article = (r: Role) => (/^[aeiou]/i.test(ROLE_LABEL[r]) ? 'an' : 'a');
const ACTION_LABEL: Record<ActionType, string> = {
  income: 'Income', foreign_aid: 'Foreign Aid', coup: 'Coup', tax: 'Tax',
  assassinate: 'Assassinate', steal: 'Steal', exchange: 'Exchange',
};

// ---------- setup ----------

export const MAX_PLAYERS = 10;
/** Fewest copies per character that deal everyone 2 cards and leave at least 3 in the court deck. */
export function minCopiesFor(players: number): number {
  let c = MIN_COPIES;
  while (c * ROLES.length - players * 2 < 3) c++;
  return c;
}

export interface GameOptions {
  copies?: number;          // copies of each character in the deck (MIN_COPIES–MAX_COPIES)
  twoPlayerRule?: boolean;  // 2-player games: the starting player begins with 1 coin
  openChallenges?: boolean; // anyone may challenge (standard). Off: only the players a targeted action involves
}

export function createGame(
  seats: { id: string; name: string }[],
  rng: () => number = Math.random,
  { copies = DEFAULT_COPIES, twoPlayerRule = true, openChallenges = true }: GameOptions = {},
): Game {
  if (seats.length < 2 || seats.length > MAX_PLAYERS) fail(`Coup needs 2–${MAX_PLAYERS} players`);
  if (!Number.isInteger(copies) || copies < MIN_COPIES || copies > MAX_COPIES) {
    fail(`Copies per character must be ${MIN_COPIES}–${MAX_COPIES}`);
  }
  if (copies < minCopiesFor(seats.length)) {
    fail(`${seats.length} players need at least ${minCopiesFor(seats.length)} copies of each character`);
  }
  const deck: Role[] = ROLES.flatMap(r => Array<Role>(copies).fill(r));
  shuffle(deck, rng);
  const players: Player[] = seats.map(s => ({
    id: s.id, name: s.name, coins: 2,
    cards: [{ role: deck.pop()!, revealed: false }, { role: deck.pop()!, revealed: false }],
  }));
  // Official 2-player rule: the starting player begins with 1 coin.
  if (twoPlayerRule && players.length === 2) players[0].coins = 1;
  const g: Game = { players, deck, turn: 0, phase: { kind: 'action' }, log: [], events: [], eventSeq: 0, copies, stats: {}, outOrder: [], rng, openChallenges };
  for (const p of players) st(g, p.id);
  log(g, `Game started. ${players[0].name} goes first.`);
  emit(g, { type: 'start', order: players.map(p => p.id) });
  return g;
}

// ---------- actions ----------

export function takeAction(g: Game, playerId: string, type: ActionType, targetId?: string): void {
  if (g.phase.kind !== 'action') fail('Not time to choose an action');
  const actor = currentPlayer(g);
  if (actor.id !== playerId) fail('Not your turn');
  const spec = ACTIONS[type] ?? fail('Unknown action');

  if (actor.coins >= MUST_COUP_AT && type !== 'coup') fail(`With ${MUST_COUP_AT}+ coins you must Coup`);
  if (actor.coins < spec.cost) fail(`${ACTION_LABEL[type]} costs ${spec.cost} coins`);

  if (spec.targeted) {
    if (!targetId) fail('Choose a target');
    const target = getPlayer(g, targetId!);
    if (target.id === actor.id) fail('You cannot target yourself');
    if (!isAlive(target)) fail('That player is out');
  } else {
    targetId = undefined;
  }

  actor.coins -= spec.cost; // spent on declaration, even if later blocked/challenged
  g.pending = { type, actor: actor.id, target: targetId };
  emit(g, { type: 'action', actor: actor.id, action: type, target: targetId, role: spec.role });
  if (spec.cost) emit(g, { type: 'coins', player: actor.id, delta: -spec.cost });
  log(g, `${actor.name} ${spec.role ? `claims ${ROLE_LABEL[spec.role]} and ` : ''}uses ${ACTION_LABEL[type]}${targetId ? ` on ${nameOf(g, targetId)}` : ''}.`);

  // Who can react to this action?
  // With open challenges off, bystanders sit out a targeted action: only the target answers it.
  const waiting = aliveOthers(g, actor.id)
    .filter(p => !!spec.role || canBlock(g, p.id))
    .filter(p => g.openChallenges !== false || !targetId || p.id === targetId)
    .map(p => p.id);

  if (waiting.length === 0) return runStep(g, { t: 'resolve' });
  g.phase = {
    kind: 'respond', window: 'action', waiting,
    allowChallenge: !!spec.role, allowBlock: !!spec.blockers,
  };
}

function canBlock(g: Game, playerId: string): boolean {
  const pa = g.pending; if (!pa) return false;
  const spec = ACTIONS[pa.type];
  if (!spec.blockers) return false;
  if (playerId === pa.actor) return false;
  if (!isAlive(getPlayer(g, playerId))) return false;
  return spec.blockBy === 'anyone' || pa.target === playerId;
}

// ---------- responses (challenge / block / pass) ----------

export function respond(g: Game, playerId: string, r: Response): void {
  const ph = g.phase;
  if (ph.kind !== 'respond') fail('Nothing to respond to');
  if (!ph.waiting.includes(playerId)) fail('You have no response to make right now');
  const pa = g.pending!;

  if (r.type === 'pass') {
    ph.waiting = ph.waiting.filter(id => id !== playerId);
    if (ph.waiting.length === 0) allPassed(g);
    return;
  }

  if (r.type === 'challenge') {
    if (!ph.allowChallenge) fail('This cannot be challenged');
    const claimant = ph.window === 'action' ? pa.actor : ph.block!.by;
    const role = ph.window === 'action' ? ACTIONS[pa.type].role! : ph.block!.role;
    return resolveChallenge(g, playerId, claimant, role, ph.window);
  }

  if (r.type === 'block') {
    if (ph.window !== 'action' || !ph.allowBlock) fail('This cannot be blocked now');
    if (!canBlock(g, playerId)) fail('You cannot block this');
    if (!ACTIONS[pa.type].blockers!.includes(r.role)) fail(`${ROLE_LABEL[r.role]} cannot block that`);
    log(g, `${nameOf(g, playerId)} claims ${ROLE_LABEL[r.role]} to block.`);
    emit(g, { type: 'block', by: playerId, role: r.role });
    // With open challenges off, only the actor can challenge a block of a targeted action.
    const waiting = g.players.filter(p => p.id !== playerId && isAlive(p))
      .filter(p => g.openChallenges !== false || !pa.target || p.id === pa.actor)
      .map(p => p.id);
    g.phase = {
      kind: 'respond', window: 'block', waiting,
      allowChallenge: true, allowBlock: false, block: { by: playerId, role: r.role },
    };
    return;
  }
  fail('Unknown response');
}

/** Treat everyone still waiting as having passed (used for response timeouts). */
export function passAll(g: Game) {
  if (g.phase.kind !== 'respond') return;
  g.phase.waiting = [];
  allPassed(g);
}

function allPassed(g: Game): void {
  const ph = g.phase as Extract<Phase, { kind: 'respond' }>;
  if (ph.window === 'action') return runStep(g, { t: 'resolve' });
  log(g, `The block stands. ${ACTION_LABEL[g.pending!.type]} fails.`);
  emit(g, { type: 'blocked', action: g.pending!.type });
  runStep(g, { t: 'endTurn' });
}

function resolveChallenge(g: Game, challengerId: string, claimantId: string, role: Role, window: 'action' | 'block'): void {
  const claimant = getPlayer(g, claimantId);
  const challenger = getPlayer(g, challengerId);
  log(g, `${challenger.name} challenges ${claimant.name}'s ${ROLE_LABEL[role]}.`);
  emit(g, { type: 'challenge', by: challenger.id, claimant: claimant.id, role });
  const card = claimant.cards.find(c => !c.revealed && c.role === role);

  if (card) {
    // Truthful: show it, shuffle it back, draw a replacement. Challenger loses influence.
    log(g, `${claimant.name} reveals ${article(role)} ${ROLE_LABEL[role]}! ${challenger.name} loses the challenge.`);
    emit(g, { type: 'proof', player: claimant.id, role, index: claimant.cards.indexOf(card) });
    st(g, challenger.id).challengesLost++;
    st(g, claimant.id).cardsTaken++;
    g.deck.push(card.role);
    shuffle(g.deck, g.rng);
    card.role = g.deck.pop()!;
    const next: Step = window === 'action'
      ? (ACTIONS[g.pending!.type].blockers ? { t: 'openBlock' } : { t: 'resolve' })
      : { t: 'endTurn' }; // block stands
    if (window === 'block') {
      log(g, `The block stands. ${ACTION_LABEL[g.pending!.type]} fails.`);
      emit(g, { type: 'blocked', action: g.pending!.type });
    }
    return loseInfluence(g, challenger.id, next);
  }

  log(g, `${claimant.name} was bluffing!`);
  emit(g, { type: 'bluff', player: claimant.id, role });
  st(g, challenger.id).challengesWon++;
  st(g, challenger.id).cardsTaken++;
  if (window === 'action') {
    log(g, `${ACTION_LABEL[g.pending!.type]} fails.`);
    return loseInfluence(g, claimant.id, { t: 'endTurn' });
  }
  log(g, `The block fails.`);
  return loseInfluence(g, claimant.id, { t: 'resolve' });
}

// ---------- influence loss ----------

function loseInfluence(g: Game, playerId: string, next: Step): void {
  const p = getPlayer(g, playerId);
  const hidden = p.cards.filter(c => !c.revealed);
  if (hidden.length === 0) return runStep(g, next);
  if (hidden.length === 1) {
    revealCard(g, p, hidden[0]);
    return runStep(g, next);
  }
  g.phase = { kind: 'lose', player: playerId, next };
}

export function chooseLoss(g: Game, playerId: string, cardIndex: number): void {
  const ph = g.phase;
  if (ph.kind !== 'lose' || ph.player !== playerId) fail('You do not need to lose a card');
  const p = getPlayer(g, playerId);
  const card = p.cards[cardIndex];
  if (!card || card.revealed) fail('Pick one of your face-down cards');
  revealCard(g, p, card);
  runStep(g, (ph as Extract<Phase, { kind: 'lose' }>).next);
}

function revealCard(g: Game, p: Player, card: Card) {
  card.revealed = true;
  log(g, `${p.name} loses ${article(card.role)} ${ROLE_LABEL[card.role]}.`);
  emit(g, { type: 'lose', player: p.id, role: card.role, index: p.cards.indexOf(card) });
  if (!isAlive(p)) {
    log(g, `${p.name} is out of the game.`);
    emit(g, { type: 'out', player: p.id });
  }
}

// ---------- exchange ----------

export function chooseExchange(g: Game, playerId: string, keep: number[]): void {
  const ph = g.phase;
  if (ph.kind !== 'exchange' || ph.player !== playerId) fail('Not exchanging');
  const uniq = [...new Set(keep)];
  if (uniq.length !== ph.keep || uniq.some(i => i < 0 || i >= ph.options.length || !Number.isInteger(i))) {
    fail(`Choose exactly ${ph.keep} card${ph.keep > 1 ? 's' : ''}`);
  }
  const p = getPlayer(g, playerId);
  const kept = uniq.map(i => ph.options[i]);
  const returned = ph.options.filter((_, i) => !uniq.includes(i));
  p.cards.filter(c => !c.revealed).forEach((c, i) => { c.role = kept[i]; });
  g.deck.push(...returned);
  shuffle(g.deck, g.rng);
  log(g, `${p.name} exchanges cards with the deck.`);
  emit(g, { type: 'exchanged', player: p.id, count: returned.length });
  runStep(g, { t: 'endTurn' });
}

// ---------- mid-game changes ----------

/**
 * Take a player out of a running game (the host removed them): their face-down cards are
 * revealed, and anything the game was waiting on them for is settled so play carries on.
 */
export function removePlayer(g: Game, playerId: string): void {
  const p = getPlayer(g, playerId);
  if (g.phase.kind === 'over' || !isAlive(p)) return;
  log(g, `${p.name} was removed by the host.`);
  for (const c of p.cards) if (!c.revealed) revealCard(g, p, c);
  if (checkWinner(g)) return;
  const ph = g.phase, pa = g.pending;
  switch (ph.kind) {
    case 'action':
      if (currentPlayer(g).id === playerId) runStep(g, { t: 'endTurn' });
      return;
    case 'lose':
      if (ph.player === playerId) runStep(g, ph.next);
      return;
    case 'exchange':
      if (ph.player === playerId) {
        g.deck.push(...ph.options.slice(ph.keep)); // the two drawn cards go back
        shuffle(g.deck, g.rng);
        runStep(g, { t: 'endTurn' });
      }
      return;
    case 'respond':
      ph.waiting = ph.waiting.filter(id => id !== playerId);
      if (pa?.actor === playerId) return runStep(g, { t: 'endTurn' });  // their claim is void
      if (ph.window === 'block' && ph.block?.by === playerId) {         // their block is void
        log(g, 'The block fails.');
        return runStep(g, { t: 'resolve' });
      }
      if (ph.waiting.length === 0) allPassed(g);
  }
}

/** Add a line to the game log (e.g. a settings change announced by the room). */
export function note(g: Game, msg: string) { log(g, msg); }

/**
 * Change how many copies of each character exist, mid-game. New copies go into the court deck.
 * Removing copies only takes cards from the deck; it fails if too many are in players' hands
 * or face up, or if the deck would be left with fewer than 2 cards (Exchange needs 2).
 */
export function changeCopies(g: Game, next: number): void {
  if (!Number.isInteger(next) || next < MIN_COPIES || next > MAX_COPIES) fail(`Copies per character must be ${MIN_COPIES}–${MAX_COPIES}`);
  const diff = next - g.copies;
  if (diff === 0) return;
  if (diff > 0) {
    for (const r of ROLES) for (let i = 0; i < diff; i++) g.deck.push(r);
  } else {
    const remove = -diff;
    for (const r of ROLES) {
      const inDeck = g.deck.filter(x => x === r).length;
      if (inDeck < remove) fail(`Can't go down to ${next}: not enough ${ROLE_LABEL[r]} cards left in the deck`);
    }
    if (g.deck.length - remove * ROLES.length < 2) fail(`Can't go down to ${next}: the deck would be too small`);
    for (const r of ROLES) for (let i = 0; i < remove; i++) g.deck.splice(g.deck.indexOf(r), 1);
  }
  shuffle(g.deck, g.rng);
  g.copies = next;
}

// ---------- timeouts ----------

/**
 * Make the default move for whoever the game is waiting on, used when a timer runs out:
 * reactions pass, a turn takes Income (or a Coup on a random opponent at 10+ coins),
 * a card loss gives up the first face-down card, and an exchange keeps the original cards.
 */
export function autoMove(g: Game): void {
  const ph = g.phase;
  switch (ph.kind) {
    case 'respond': return passAll(g);
    case 'action': {
      const me = currentPlayer(g);
      log(g, `${me.name} ran out of time.`);
      emit(g, { type: 'timeout', player: me.id });
      if (me.coins >= MUST_COUP_AT) {
        const targets = aliveOthers(g, me.id);
        return takeAction(g, me.id, 'coup', targets[Math.floor(g.rng() * targets.length)].id);
      }
      return takeAction(g, me.id, 'income');
    }
    case 'lose': {
      const p = getPlayer(g, ph.player);
      log(g, `${p.name} ran out of time.`);
      emit(g, { type: 'timeout', player: p.id });
      return chooseLoss(g, p.id, p.cards.findIndex(c => !c.revealed));
    }
    case 'exchange':
      log(g, `${nameOf(g, ph.player)} ran out of time and keeps their cards.`);
      emit(g, { type: 'timeout', player: ph.player });
      return chooseExchange(g, ph.player, Array.from({ length: ph.keep }, (_, i) => i));
  }
}

// ---------- step machine ----------

function checkWinner(g: Game): boolean {
  const alive = g.players.filter(isAlive);
  if (alive.length === 1) {
    g.phase = { kind: 'over', winner: alive[0].id };
    g.pending = undefined;
    log(g, `${alive[0].name} wins!`);
    emit(g, { type: 'win', player: alive[0].id });
    return true;
  }
  return false;
}

function runStep(g: Game, step: Step): void {
  if (checkWinner(g)) return;
  const pa = g.pending;

  if (step.t === 'endTurn' || !pa) {
    g.pending = undefined;
    const n = g.players.length;
    let i = g.turn;
    do { i = (i + 1) % n; } while (!isAlive(g.players[i]));
    g.turn = i;
    g.phase = { kind: 'action' };
    return;
  }

  if (step.t === 'openBlock') {
    const waiting = g.players.filter(p => canBlock(g, p.id)).map(p => p.id);
    if (waiting.length === 0) return runStep(g, { t: 'resolve' });
    g.phase = { kind: 'respond', window: 'action', waiting, allowChallenge: false, allowBlock: true };
    return;
  }

  // step.t === 'resolve'
  const actor = getPlayer(g, pa.actor);
  const target = pa.target ? getPlayer(g, pa.target) : undefined;
  if (!isAlive(actor)) return runStep(g, { t: 'endTurn' });

  switch (pa.type) {
    case 'income': actor.coins += 1; emit(g, { type: 'coins', player: actor.id, delta: 1 }); break;
    case 'foreign_aid':
      actor.coins += 2; log(g, `${actor.name} takes 2 coins.`);
      emit(g, { type: 'coins', player: actor.id, delta: 2 });
      break;
    case 'tax':
      actor.coins += 3; log(g, `${actor.name} takes 3 coins.`);
      emit(g, { type: 'coins', player: actor.id, delta: 3 });
      break;
    case 'steal': {
      if (target && isAlive(target)) {
        const amt = Math.min(2, target.coins);
        target.coins -= amt; actor.coins += amt;
        if (amt) emit(g, { type: 'coins', player: actor.id, delta: amt, from: target.id });
        log(g, `${actor.name} steals ${amt} coin${amt === 1 ? '' : 's'} from ${target.name}.`);
      }
      break;
    }
    case 'coup':
    case 'assassinate':
      if (target && isAlive(target)) {
        emit(g, { type: 'strike', actor: actor.id, target: target.id, action: pa.type });
        return loseInfluence(g, target.id, { t: 'endTurn' });
      }
      break;
    case 'exchange': {
      const drawn = [g.deck.pop()!, g.deck.pop()!];
      emit(g, { type: 'draw', player: actor.id, count: drawn.length });
      const hidden = actor.cards.filter(c => !c.revealed).map(c => c.role);
      g.phase = { kind: 'exchange', player: actor.id, options: [...hidden, ...drawn], keep: hidden.length };
      return;
    }
  }
  runStep(g, { t: 'endTurn' });
}

// ---------- per-player view (hides secret info) ----------

export interface PlayerView {
  id: string; name: string; coins: number; alive: boolean;
  cards: { role: Role | null; revealed: boolean }[];
}

export interface GameView {
  players: PlayerView[];
  deckCount: number;
  turnPlayer: string;
  pending?: PendingAction;
  phase:
    | { kind: 'action' }
    | { kind: 'respond'; window: 'action' | 'block'; waiting: string[]; allowChallenge: boolean; allowBlock: boolean; block?: { by: string; role: Role }; myBlockRoles: Role[] }
    | { kind: 'lose'; player: string }
    | { kind: 'exchange'; player: string; options?: Role[]; keep: number }
    | { kind: 'over'; winner: string };
  log: string[];
  events: GameEvent[];
  stats?: Record<string, PlayerStats>;   // only once the game is over
  outOrder?: string[];
}

export function viewFor(g: Game, viewerId: string): GameView {
  const over = g.phase.kind === 'over';
  const ph = g.phase;
  let phase: GameView['phase'];
  switch (ph.kind) {
    case 'respond':
      phase = {
        kind: 'respond', window: ph.window, waiting: ph.waiting,
        allowChallenge: ph.allowChallenge, allowBlock: ph.allowBlock, block: ph.block,
        myBlockRoles: ph.allowBlock && canBlock(g, viewerId) ? ACTIONS[g.pending!.type].blockers! : [],
      };
      break;
    case 'lose': phase = { kind: 'lose', player: ph.player }; break;
    case 'exchange':
      phase = { kind: 'exchange', player: ph.player, keep: ph.keep, options: ph.player === viewerId ? ph.options : undefined };
      break;
    default: phase = ph;
  }
  return {
    players: g.players.map(p => ({
      id: p.id, name: p.name, coins: p.coins, alive: isAlive(p),
      // Once the game is over everyone's hidden cards are shown.
      cards: p.cards.map(c => ({ role: c.revealed || p.id === viewerId || over ? c.role : null, revealed: c.revealed })),
    })),
    deckCount: g.deck.length,
    turnPlayer: currentPlayer(g).id,
    pending: g.pending,
    phase,
    log: g.log.slice(-60),
    events: g.events,
    ...(over ? { stats: g.stats, outOrder: g.outOrder } : {}),
  };
}
