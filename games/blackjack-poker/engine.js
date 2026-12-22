// Blackjack Poker — pure rules engine.
//
// No I/O, timers or randomness of its own: the caller passes `randInt(n)`
// (uniform integer in [0, n)) so rounds are reproducible in tests.
//
// One round:
//   ante -> roll the limit -> deal 3 face down -> everyone picks one card to
//   reveal (all turned over together)
//   -> betting -> hit/stay (hit cards are face up) -> betting -> showdown.
//
// `players` is always in turn order: index 0 is the round's first player.

export const DECK_SPEC = [[7, 1], [6, 2], [5, 3], [4, 4], [3, 5], [2, 6], [1, 7], [-1, 7]];
export const DECK_SIZE = DECK_SPEC.reduce((n, [, count]) => n + count, 0);
export const LIMIT_MIN = 5;
export const LIMIT_MAX = 12;
export const HAND_SIZE = 3;
export const MAX_PLAYERS = 5;

/** Thrown for any illegal move; the message is safe to show to the player. */
export class RuleError extends Error {}

export function buildDeck() {
  const deck = [];
  for (const [value, count] of DECK_SPEC) {
    for (let i = 0; i < count; i++) deck.push(value);
  }
  return deck;
}

export function shuffle(cards, randInt) {
  for (let i = cards.length - 1; i > 0; i--) {
    const j = randInt(i + 1);
    [cards[i], cards[j]] = [cards[j], cards[i]];
  }
  return cards;
}

/**
 * Start a round. `players` is [{ id, chips }] in turn order, first player first.
 * Everyone pays the ante (or all they have, if less).
 */
export function newRound({ players, randInt, ante = 1 }) {
  if (players.length < 2) throw new RuleError('Need at least 2 players');
  if (players.length > MAX_PLAYERS) throw new RuleError(`At most ${MAX_PLAYERS} players`);
  if (new Set(players.map((p) => p.id)).size !== players.length) throw new RuleError('Duplicate player');
  if (!Number.isInteger(ante) || ante < 1) throw new RuleError('The ante must be a whole number of chips');
  for (const p of players) {
    if (!Number.isInteger(p.chips) || p.chips < 1) throw new RuleError('Every player needs at least 1 chip');
  }

  const limit = LIMIT_MIN + randInt(LIMIT_MAX - LIMIT_MIN + 1);
  const deck = shuffle(buildDeck(), randInt);
  const state = {
    phase: 'reveal', // reveal | bet1 | hit | bet2 | done
    limit,
    ante,
    deck,
    seq: 0, // bumps on every accepted move
    turn: null, // index into players during bet1 / hit / bet2
    currentBet: 0, // highest roundBet in the current betting round
    result: null,
    events: [], // drained by the caller to build a play-by-play log
    players: players.map(({ id, chips }) => ({
      id,
      chips,
      hand: [],
      committed: 0, // total put in this round, ante included
      roundBet: 0, // put in during the current betting round
      folded: false,
      allIn: false,
      stayed: false,
      acted: false,
      revealed: false, // has chosen which card to show
      pick: null, // index of that card; turned face up once everyone has chosen
    })),
  };

  for (const pl of state.players) {
    pay(pl, ante);
    pl.roundBet = 0;
  }
  for (let c = 0; c < HAND_SIZE; c++) {
    for (const pl of state.players) pl.hand.push({ value: deck.pop(), up: false });
  }
  state.events.push({ type: 'deal', limit });
  return state;
}

// ---------------------------------------------------------------- queries

export const handTotal = (pl) => pl.hand.reduce((sum, card) => sum + card.value, 0);
export const potTotal = (state) => state.players.reduce((sum, pl) => sum + pl.committed, 0);

const isBetting = (state) => state.phase === 'bet1' || state.phase === 'bet2';
const canBet = (pl) => !pl.folded && !pl.allIn;
const livePlayers = (state) => state.players.filter((pl) => !pl.folded);

/** Ids of the players the round is waiting on. */
export function pending(state) {
  if (state.phase === 'done') return [];
  if (state.phase === 'reveal') {
    return state.players.filter((pl) => !pl.folded && !pl.revealed).map((pl) => pl.id);
  }
  return state.turn === null ? [] : [state.players[state.turn].id];
}

/**
 * Raise bounds for player i, as "raise to" totals for this betting round.
 * The minimum raise is 1 chip. The maximum is the player's whole stack, capped
 * at what the deepest opponent who can still bet could match (anything above
 * that would just be handed back).
 */
function raiseBounds(state, i) {
  const pl = state.players[i];
  let deepest = 0;
  state.players.forEach((other, j) => {
    if (j !== i && canBet(other)) deepest = Math.max(deepest, other.roundBet + other.chips);
  });
  return { min: state.currentBet + 1, max: Math.min(pl.roundBet + pl.chips, deepest) };
}

/** What `id` may do right now, or null if nothing. */
export function legalActions(state, id) {
  const i = state.players.findIndex((pl) => pl.id === id);
  if (i < 0 || state.phase === 'done') return null;
  const pl = state.players[i];
  if (pl.folded) return null;
  if (state.phase === 'reveal') return pl.revealed ? null : { phase: 'reveal', reveal: true };
  if (state.turn !== i) return null;
  if (state.phase === 'hit') return { phase: 'hit', hit: state.deck.length > 0, stay: true };
  const owe = state.currentBet - pl.roundBet;
  const { min, max } = raiseBounds(state, i);
  return {
    phase: state.phase,
    fold: true,
    check: owe === 0,
    call: owe > 0 ? Math.min(owe, pl.chips) : 0,
    raise: max >= min ? { min, max } : null,
    isBet: state.currentBet === 0, // "bet" when nobody has bet yet, otherwise "raise"
  };
}

/** The move made for a player who runs out of time. */
export function autoAction(state, id) {
  const legal = legalActions(state, id);
  if (!legal) return null;
  if (legal.phase === 'reveal') return { type: 'reveal', index: 0 };
  if (legal.phase === 'hit') return { type: 'stay' };
  return legal.check ? { type: 'check' } : { type: 'fold' };
}

// ------------------------------------------------------------------ moves

function pay(pl, amount) {
  const paid = Math.min(amount, pl.chips);
  pl.chips -= paid;
  pl.committed += paid;
  pl.roundBet += paid;
  if (pl.chips === 0) pl.allIn = true;
  return paid;
}

/**
 * Apply a move. Throws RuleError (and changes nothing) if it is illegal.
 * Actions: {type:'reveal', index} | {type:'fold'|'check'|'call'} |
 *          {type:'raise', to} | {type:'hit'|'stay'}
 */
export function act(state, id, action) {
  const i = state.players.findIndex((pl) => pl.id === id);
  if (i < 0) throw new RuleError('You are not in this round');
  if (state.phase === 'done') throw new RuleError('The round is over');
  const pl = state.players[i];
  if (pl.folded) throw new RuleError('You have folded');
  const type = action && action.type;

  if (state.phase === 'reveal') {
    if (type !== 'reveal') throw new RuleError('Choose a card to reveal first');
    if (pl.revealed) throw new RuleError('You already revealed a card');
    const k = action.index;
    if (!Number.isInteger(k) || k < 0 || k >= HAND_SIZE) throw new RuleError('Pick one of your three cards');
    // Kept face down until everyone has chosen, so nobody picks with extra information.
    pl.pick = k;
    pl.revealed = true;
    state.seq++;
    settle(state, 0);
    return;
  }

  if (state.turn !== i) throw new RuleError('It is not your turn');
  if (state.phase === 'hit') doHit(state, pl, type);
  else doBet(state, i, action);
  state.seq++;
  settle(state, i + 1);
}

function doHit(state, pl, type) {
  if (type === 'hit') {
    if (state.deck.length === 0) throw new RuleError('The deck is empty');
    const value = state.deck.pop();
    pl.hand.push({ value, up: true });
    state.events.push({ type: 'hit', id: pl.id, value });
  } else if (type === 'stay') {
    pl.stayed = true;
    state.events.push({ type: 'stay', id: pl.id });
  } else {
    throw new RuleError('Hit or stay');
  }
}

function doBet(state, i, action) {
  const pl = state.players[i];
  const owe = state.currentBet - pl.roundBet;
  switch (action && action.type) {
    case 'fold':
      pl.folded = true;
      state.events.push({ type: 'fold', id: pl.id });
      break;
    case 'check':
      if (owe > 0) throw new RuleError(`You need to call ${Math.min(owe, pl.chips)} or fold`);
      pl.acted = true;
      state.events.push({ type: 'check', id: pl.id });
      break;
    case 'call': {
      if (owe <= 0) throw new RuleError('There is nothing to call');
      const paid = pay(pl, owe);
      pl.acted = true;
      state.events.push({ type: 'call', id: pl.id, amount: paid, allIn: pl.allIn });
      break;
    }
    case 'raise': {
      const { min, max } = raiseBounds(state, i);
      const to = action.to;
      if (max < min) throw new RuleError('You cannot raise here');
      if (!Number.isInteger(to) || to < min || to > max) {
        throw new RuleError(`Raise to between ${min} and ${max}`);
      }
      const opening = state.currentBet === 0;
      pay(pl, to - pl.roundBet);
      state.currentBet = to;
      for (const other of state.players) other.acted = false;
      pl.acted = true;
      state.events.push({ type: opening ? 'bet' : 'raise', id: pl.id, to, allIn: pl.allIn });
      break;
    }
    default:
      throw new RuleError('Fold, check, call or raise');
  }
}

/**
 * Fold a player regardless of whose turn it is (they left the table).
 * Returns false if there was nothing to fold.
 */
export function forceFold(state, id) {
  const pl = state.players.find((p) => p.id === id);
  if (!pl || pl.folded || state.phase === 'done') return false;
  pl.folded = true;
  state.events.push({ type: 'fold', id });
  state.seq++;
  settle(state, state.turn ?? 0);
  return true;
}

// -------------------------------------------------------------- game flow

/** After any move: find who is next, or advance the phase. `from` is where to start looking. */
function settle(state, from) {
  if (livePlayers(state).length === 1) {
    if (isBetting(state)) returnUncalled(state);
    return finishByFold(state);
  }
  if (state.phase === 'reveal') {
    if (livePlayers(state).every((pl) => pl.revealed)) {
      for (const pl of livePlayers(state)) {
        pl.hand[pl.pick].up = true;
        state.events.push({ type: 'reveal', id: pl.id, value: pl.hand[pl.pick].value });
      }
      startBetting(state, 'bet1');
    }
  } else if (state.phase === 'hit') {
    state.turn = nextHitter(state, from);
    if (state.turn === null) startBetting(state, 'bet2');
  } else {
    state.turn = nextBettor(state, from);
    if (state.turn === null) {
      returnUncalled(state);
      if (state.phase === 'bet1') startHits(state);
      else showdown(state);
    }
  }
}

function startBetting(state, phase) {
  state.phase = phase;
  state.currentBet = 0;
  for (const pl of state.players) {
    pl.roundBet = 0;
    pl.acted = false;
  }
  state.events.push({ type: 'phase', phase });
  settle(state, 0);
}

function startHits(state) {
  state.phase = 'hit';
  state.events.push({ type: 'phase', phase: 'hit' });
  settle(state, 0);
}

function nextBettor(state, from) {
  const n = state.players.length;
  const able = state.players.filter(canBet);
  // Nobody left to bet against: at most one player has chips, and they have matched
  // every bet still in play. (A bet from a player who has since left is not in play;
  // its unmatched part goes back to them when the round closes.)
  const toMatch = Math.max(...livePlayers(state).map((pl) => pl.roundBet));
  if (able.length <= 1 && able.every((pl) => pl.roundBet >= toMatch)) return null;
  for (let k = 0; k < n; k++) {
    const i = (from + k) % n;
    const pl = state.players[i];
    if (canBet(pl) && (!pl.acted || pl.roundBet < state.currentBet)) return i;
  }
  return null;
}

/**
 * When a betting round closes, the part of the biggest bet that nobody matched
 * goes straight back to the player who made it.
 */
function returnUncalled(state) {
  const [top, next] = [...state.players].sort((a, b) => b.roundBet - a.roundBet);
  const extra = top.roundBet - next.roundBet;
  if (extra <= 0) return;
  top.roundBet -= extra;
  top.committed -= extra;
  top.chips += extra;
  top.allIn = false;
  state.currentBet = top.roundBet;
  state.events.push({ type: 'refund', id: top.id, amount: extra });
}

function nextHitter(state, from) {
  if (state.deck.length === 0) return null;
  const n = state.players.length;
  for (let k = 0; k < n; k++) {
    const i = (from + k) % n;
    const pl = state.players[i];
    if (!pl.folded && !pl.stayed) return i;
  }
  return null;
}

// ---------------------------------------------------------------- payouts

/** How a hand ranks at showdown. */
export function standing(pl, limit) {
  const total = handTotal(pl);
  return { total, cards: pl.hand.length, bust: total > limit };
}

/** > 0 if a beats b, < 0 if b beats a, 0 if tied. Busts all tie for last. */
export function compareStandings(a, b) {
  if (a.bust || b.bust) return (b.bust ? 1 : 0) - (a.bust ? 1 : 0);
  if (a.total !== b.total) return a.total - b.total; // closest to the limit
  return a.cards - b.cards; // then more cards
}

/**
 * Split what everyone put in into a main pot and side pots.
 * `players` is [{ id, committed, folded }]. Returns [{ amount, eligible: [id] }],
 * main pot first. Folded players' chips stay in the pots they reached. Nobody
 * who folded may have more in than the biggest remaining stake (see returnStranded).
 */
export function buildPots(players) {
  const live = players.filter((p) => !p.folded);
  const levels = [...new Set(live.map((p) => p.committed))].sort((a, b) => a - b);
  const pots = [];
  let prev = 0;
  for (const level of levels) {
    let amount = 0;
    for (const p of players) amount += Math.min(p.committed, level) - Math.min(p.committed, prev);
    pots.push({ amount, eligible: live.filter((p) => p.committed >= level).map((p) => p.id) });
    prev = level;
  }
  return pots;
}

/**
 * Chips a player who left put in above every remaining stake were never matched
 * by anyone still in the round, so they go back rather than into a pot.
 */
function returnStranded(state) {
  const top = Math.max(...livePlayers(state).map((pl) => pl.committed));
  for (const pl of state.players) {
    const extra = pl.committed - top;
    if (extra <= 0) continue;
    pl.committed -= extra;
    pl.chips += extra;
    state.events.push({ type: 'refund', id: pl.id, amount: extra });
  }
}

function showdown(state) {
  const live = livePlayers(state);
  for (const pl of live) for (const card of pl.hand) card.up = true;

  const hands = Object.create(null);
  for (const pl of live) hands[pl.id] = standing(pl, state.limit);

  returnStranded(state);
  const pots = buildPots(state.players);
  const payouts = Object.create(null);
  const add = (id, amount) => {
    payouts[id] = (payouts[id] || 0) + amount;
  };

  const order = new Map(state.players.map((pl, i) => [pl.id, i]));
  for (const pot of pots) {
    const best = pot.eligible.reduce((top, id) => (compareStandings(hands[id], hands[top]) > 0 ? id : top));
    // Turn order, so leftover chips go out starting from the first player.
    const winners = pot.eligible
      .filter((id) => compareStandings(hands[id], hands[best]) === 0)
      .sort((a, b) => order.get(a) - order.get(b));
    const share = Math.floor(pot.amount / winners.length);
    let odd = pot.amount - share * winners.length;
    for (const id of winners) {
      add(id, share + (odd > 0 ? 1 : 0));
      if (odd > 0) odd--;
    }
    pot.winners = winners;
    pot.allBust = hands[best].bust;
  }

  finish(state, { type: 'showdown', limit: state.limit, hands, pots, payouts });
}

function finishByFold(state) {
  const winner = livePlayers(state)[0];
  const payouts = Object.create(null);
  payouts[winner.id] = potTotal(state);
  finish(state, { type: 'fold', limit: state.limit, winner: winner.id, payouts });
}

function finish(state, result) {
  result.pot = potTotal(state);
  result.net = Object.create(null);
  for (const pl of state.players) {
    const won = result.payouts[pl.id] || 0;
    pl.chips += won;
    result.net[pl.id] = won - pl.committed;
  }
  state.phase = 'done';
  state.turn = null;
  state.result = result;
  state.events.push({ type: 'result' });
}

// ------------------------------------------------------------------ views

/**
 * One player's cards as `viewerId` is allowed to see them. Hidden cards have
 * value null. You always see your own; everyone sees face-up cards.
 */
export function visibleHand(state, pl, viewerId) {
  return pl.hand.map((card) => ({
    value: card.up || pl.id === viewerId ? card.value : null,
    up: card.up,
  }));
}
