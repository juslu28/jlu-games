import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DECK_SIZE,
  RuleError,
  act,
  autoAction,
  buildDeck,
  buildPots,
  compareStandings,
  forceFold,
  legalActions,
  newRound,
  pending,
  potTotal,
  visibleHand,
} from './engine.js';

/** Small seeded generator so failures are reproducible. */
function seeded(seed) {
  let a = (seed * 0x9e3779b9) >>> 0;
  return (n) => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 2 ** 32) * n);
  };
}

/**
 * A round with chosen stacks, limit, hands and deck. `hands` is one array of
 * three values per player; `deck` is drawn from the end.
 */
function rig(chips, { limit = 10, hands, deck = [1, 1, 1, 1, 1, 1] } = {}) {
  const ids = ['a', 'b', 'c', 'd', 'e'].slice(0, chips.length);
  const state = newRound({ players: ids.map((id, i) => ({ id, chips: chips[i] })), randInt: seeded(1) });
  state.limit = limit;
  if (hands) {
    state.players.forEach((pl, i) => {
      pl.hand = hands[i].map((value) => ({ value, up: false }));
    });
  }
  state.deck = [...deck];
  return state;
}

const revealAll = (state) => {
  for (const id of pending(state)) act(state, id, { type: 'reveal', index: 0 });
};
const checkAround = (state) => {
  const phase = state.phase;
  while (state.phase === phase) act(state, pending(state)[0], { type: 'check' });
};
const stayAll = (state) => {
  while (state.phase === 'hit') act(state, pending(state)[0], { type: 'stay' });
};
const chips = (state) => Object.fromEntries(state.players.map((pl) => [pl.id, pl.chips]));

test('deck has 35 cards in the right mix', () => {
  const deck = buildDeck();
  assert.equal(deck.length, 35);
  assert.equal(DECK_SIZE, 35);
  const count = (v) => deck.filter((c) => c === v).length;
  assert.deepEqual([7, 6, 5, 4, 3, 2, 1, -1].map(count), [1, 2, 3, 4, 5, 6, 7, 7]);
});

test('new round: ante paid, three cards each, limit 5-12', () => {
  for (let seed = 0; seed < 200; seed++) {
    const state = newRound({
      players: [{ id: 'a', chips: 30 }, { id: 'b', chips: 30 }, { id: 'c', chips: 30 }],
      randInt: seeded(seed),
    });
    assert.ok(state.limit >= 5 && state.limit <= 12);
    assert.equal(state.deck.length, 35 - 9);
    for (const pl of state.players) {
      assert.equal(pl.chips, 29);
      assert.equal(pl.hand.length, 3);
    }
    assert.equal(potTotal(state), 3);
    assert.equal(state.phase, 'reveal');
  }
});

test('every limit from 5 to 12 comes up', () => {
  const seen = new Set();
  for (let seed = 0; seed < 300; seed++) {
    seen.add(newRound({ players: [{ id: 'a', chips: 5 }, { id: 'b', chips: 5 }], randInt: seeded(seed) }).limit);
  }
  assert.deepEqual([...seen].sort((x, y) => x - y), [5, 6, 7, 8, 9, 10, 11, 12]);
});

test('rejects bad setups', () => {
  const randInt = seeded(1);
  assert.throws(() => newRound({ players: [{ id: 'a', chips: 5 }], randInt }), RuleError);
  assert.throws(() => newRound({ players: [{ id: 'a', chips: 5 }, { id: 'b', chips: 0 }], randInt }), RuleError);
  assert.throws(() => newRound({ players: [{ id: 'a', chips: 5 }, { id: 'a', chips: 5 }], randInt }), RuleError);
  const six = ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => ({ id, chips: 5 }));
  assert.throws(() => newRound({ players: six, randInt }), RuleError);
});

test('reveal: any order, once each, then betting starts with the first player', () => {
  const state = rig([30, 30, 30]);
  assert.deepEqual(pending(state), ['a', 'b', 'c']);
  act(state, 'c', { type: 'reveal', index: 2 });
  assert.throws(() => act(state, 'c', { type: 'reveal', index: 1 }), RuleError);
  assert.throws(() => act(state, 'a', { type: 'check' }), RuleError);
  assert.throws(() => act(state, 'a', { type: 'reveal', index: 3 }), RuleError);
  act(state, 'a', { type: 'reveal', index: 0 });
  assert.equal(state.phase, 'reveal');
  act(state, 'b', { type: 'reveal', index: 1 });
  assert.equal(state.phase, 'bet1');
  assert.deepEqual(pending(state), ['a']);
  assert.deepEqual(state.players[2].hand.map((c) => c.up), [false, false, true]);
});

test('hidden cards stay hidden from other players until showdown', () => {
  const state = rig([30, 30], { hands: [[1, 2, 3], [4, 5, 6]] });
  revealAll(state);
  const [a, b] = state.players;
  assert.deepEqual(visibleHand(state, a, 'b').map((c) => c.value), [1, null, null]);
  assert.deepEqual(visibleHand(state, a, 'a').map((c) => c.value), [1, 2, 3]);
  assert.deepEqual(visibleHand(state, b, 'nobody').map((c) => c.value), [4, null, null]);
  checkAround(state);
  stayAll(state);
  checkAround(state);
  assert.equal(state.phase, 'done');
  assert.deepEqual(visibleHand(state, a, 'b').map((c) => c.value), [1, 2, 3]);
});

test('betting: check, bet, raise, call and turn order', () => {
  const state = rig([30, 30, 30]);
  revealAll(state);
  assert.throws(() => act(state, 'b', { type: 'check' }), /not your turn/);
  assert.throws(() => act(state, 'a', { type: 'call' }), /nothing to call/);
  act(state, 'a', { type: 'check' });
  act(state, 'b', { type: 'raise', to: 4 });
  assert.throws(() => act(state, 'c', { type: 'check' }), /call 4/);
  assert.throws(() => act(state, 'c', { type: 'raise', to: 4 }), RuleError); // min raise is 1
  act(state, 'c', { type: 'raise', to: 5 });
  assert.deepEqual(pending(state), ['a']); // a checked earlier but must respond
  act(state, 'a', { type: 'call' });
  assert.deepEqual(pending(state), ['b']);
  act(state, 'b', { type: 'call' });
  assert.equal(state.phase, 'hit');
  assert.equal(potTotal(state), 3 + 15);
  assert.deepEqual(chips(state), { a: 24, b: 24, c: 24 });
});

test('a raise is capped at what the deepest opponent can match', () => {
  const state = rig([50, 10, 6]);
  revealAll(state);
  const legal = legalActions(state, 'a');
  assert.deepEqual(legal.raise, { min: 1, max: 9 }); // b has 9 behind after the ante
  assert.throws(() => act(state, 'a', { type: 'raise', to: 10 }), RuleError);
  assert.throws(() => act(state, 'a', { type: 'raise', to: 2.5 }), RuleError);
  act(state, 'a', { type: 'raise', to: 9 });
  assert.equal(legalActions(state, 'b').raise, null); // calling puts b all in
  assert.equal(legalActions(state, 'b').call, 9);
});

test('everyone else folds: last player takes the pot and shows nothing', () => {
  const state = rig([30, 30, 30], { hands: [[1, 1, 1], [2, 2, 2], [3, 3, 3]] });
  revealAll(state);
  act(state, 'a', { type: 'raise', to: 5 });
  act(state, 'b', { type: 'fold' });
  act(state, 'c', { type: 'fold' });
  assert.equal(state.phase, 'done');
  assert.equal(state.result.type, 'fold');
  assert.equal(state.result.winner, 'a');
  assert.deepEqual(chips(state), { a: 32, b: 29, c: 29 });
  assert.deepEqual({ ...state.result.net }, { a: 2, b: -1, c: -1 });
  assert.deepEqual(visibleHand(state, state.players[0], 'b').map((c) => c.value), [1, null, null]);
});

test('hit and stay: cards come face up, a stay is final, play loops until all stay', () => {
  const state = rig([30, 30], { hands: [[1, 1, 1], [2, 2, 2]], deck: [7, 6, 5, 4] });
  revealAll(state);
  checkAround(state);
  assert.equal(state.phase, 'hit');
  act(state, 'a', { type: 'hit' });
  assert.deepEqual(state.players[0].hand.at(-1), { value: 4, up: true });
  act(state, 'b', { type: 'stay' });
  assert.deepEqual(pending(state), ['a']); // b is skipped from now on
  act(state, 'a', { type: 'hit' });
  act(state, 'a', { type: 'hit' });
  assert.throws(() => act(state, 'b', { type: 'hit' }), RuleError);
  act(state, 'a', { type: 'stay' });
  assert.equal(state.phase, 'bet2');
  assert.deepEqual(state.players[0].hand.map((c) => c.value), [1, 1, 1, 4, 5, 6]);
});

test('hitting stops when the deck runs out', () => {
  const state = rig([30, 30], { deck: [3, 2] });
  revealAll(state);
  checkAround(state);
  act(state, 'a', { type: 'hit' });
  act(state, 'b', { type: 'hit' });
  assert.equal(state.phase, 'bet2');
});

test('you may hit past the limit; a bust loses to anyone within it', () => {
  const state = rig([30, 30], { limit: 6, hands: [[3, 2, 1], [1, 1, -1]], deck: [1, 7] });
  revealAll(state);
  checkAround(state);
  act(state, 'a', { type: 'hit' }); // 13 against a limit of 6
  act(state, 'b', { type: 'stay' });
  act(state, 'a', { type: 'stay' });
  checkAround(state);
  assert.equal(state.result.hands.a.bust, true);
  assert.deepEqual(state.result.pots[0].winners, ['b']);
  assert.deepEqual(chips(state), { a: 29, b: 31 });
});

test('closest to the limit wins; exactly on the limit is not a bust', () => {
  const state = rig([30, 30, 30], { limit: 9, hands: [[3, 3, 3], [4, 3, 1], [7, 1, -1]] });
  revealAll(state);
  checkAround(state);
  stayAll(state);
  checkAround(state);
  assert.equal(state.result.hands.a.bust, false);
  assert.deepEqual(state.result.pots[0].winners, ['a']);
  assert.deepEqual(chips(state), { a: 32, b: 29, c: 29 });
});

test('same total: more cards wins', () => {
  const state = rig([30, 30], { limit: 10, hands: [[4, 3, 1], [5, 2, 2]], deck: [-1, 1] });
  revealAll(state);
  checkAround(state);
  act(state, 'a', { type: 'hit' }); // +1 = 9, four cards
  act(state, 'b', { type: 'stay' }); // 9, three cards
  act(state, 'a', { type: 'stay' });
  checkAround(state);
  assert.deepEqual(state.result.pots[0].winners, ['a']);
});

test('same total and card count: split, odd chip to the earlier player in turn order', () => {
  const state = rig([30, 30, 30], { limit: 10, hands: [[1, 1, 1], [4, 3, 2], [5, 3, 1]] });
  revealAll(state);
  checkAround(state);
  stayAll(state);
  checkAround(state);
  assert.deepEqual(state.result.pots[0].winners, ['b', 'c']);
  assert.deepEqual(chips(state), { a: 29, b: 31, c: 30 }); // pot of 3: b gets the odd chip
});

test('everyone busts: pot is split between them', () => {
  const state = rig([30, 30, 30], { limit: 5, hands: [[7, 1, 1], [6, 5, 4], [3, 2, 1]] });
  revealAll(state);
  act(state, 'a', { type: 'raise', to: 2 });
  act(state, 'b', { type: 'call' });
  act(state, 'c', { type: 'fold' });
  stayAll(state);
  checkAround(state);
  assert.equal(state.result.pots[0].allBust, true);
  assert.deepEqual(state.result.pots[0].winners, ['a', 'b']);
  assert.deepEqual(chips(state), { a: 31, b: 30, c: 29 }); // pot of 7: a gets the odd chip
});

test('negative totals are legal and rank below higher totals', () => {
  assert.ok(compareStandings({ total: 0, cards: 3, bust: false }, { total: -3, cards: 3, bust: false }) > 0);
  assert.ok(compareStandings({ total: -3, cards: 3, bust: false }, { total: 20, cards: 3, bust: true }) > 0);
  assert.equal(compareStandings({ total: 20, cards: 3, bust: true }, { total: 13, cards: 5, bust: true }), 0);
});

test('side pot: short stack can only win what it matched', () => {
  // a has 5, b and c have 30. a is all in for 5 total; b and c go on to 12 each.
  const state = rig([5, 30, 30], { limit: 10, hands: [[5, 4, 1], [4, 4, 1], [3, 3, 2]] });
  revealAll(state);
  act(state, 'a', { type: 'raise', to: 4 }); // all in
  assert.equal(state.players[0].allIn, true);
  act(state, 'b', { type: 'raise', to: 11 });
  act(state, 'c', { type: 'call' });
  assert.equal(state.phase, 'hit'); // a has nothing left to call with
  stayAll(state);
  checkAround(state);
  const { pots } = state.result;
  assert.deepEqual(pots.map((p) => [p.amount, p.eligible]), [[15, ['a', 'b', 'c']], [14, ['b', 'c']]]);
  assert.deepEqual(pots.map((p) => p.winners), [['a'], ['b']]); // a: 10, b: 9, c: 8
  assert.deepEqual(chips(state), { a: 15, b: 18 + 14, c: 18 });
});

test('side pot: the short stack busting does not stop the others playing for the main pot', () => {
  const state = rig([3, 30, 30], { limit: 8, hands: [[7, 6, 5], [4, 3, 1], [2, 2, 2]] });
  revealAll(state);
  act(state, 'a', { type: 'raise', to: 2 }); // all in
  act(state, 'b', { type: 'raise', to: 6 });
  act(state, 'c', { type: 'call' });
  stayAll(state);
  checkAround(state);
  assert.deepEqual(state.result.pots.map((p) => p.winners), [['b'], ['b']]);
  assert.deepEqual(chips(state), { a: 0, b: 23 + 9 + 8, c: 23 });
});

test('the unmatched part of a bet comes straight back when betting closes', () => {
  // a bets 9; b folds; c can only put in 4.
  const state = rig([10, 30, 5], { limit: 10, hands: [[1, 1, 1], [2, 2, 2], [5, 4, 1]] });
  revealAll(state);
  act(state, 'a', { type: 'raise', to: 9 }); // a is all in
  assert.equal(state.players[0].allIn, true);
  act(state, 'b', { type: 'fold' });
  act(state, 'c', { type: 'call' }); // all in for 4
  assert.equal(state.phase, 'hit');
  assert.deepEqual(chips(state), { a: 5, b: 29, c: 0 }); // 5 of a's 9 came back
  assert.equal(state.players[0].allIn, false);
  assert.equal(potTotal(state), 3 + 4 + 4);
  stayAll(state);
  assert.equal(state.phase, 'done'); // nobody left for a to bet against
  assert.deepEqual(state.result.pots.map((p) => [p.amount, p.winners]), [[11, ['c']]]);
  assert.deepEqual(chips(state), { a: 5, b: 29, c: 11 });
});

test('buildPots: folded chips stay in, three-way all-ins layer correctly', () => {
  const pots = buildPots([
    { id: 'a', committed: 4, folded: false },
    { id: 'b', committed: 10, folded: false },
    { id: 'c', committed: 25, folded: false },
    { id: 'd', committed: 25, folded: false },
    { id: 'e', committed: 7, folded: true },
  ]);
  assert.deepEqual(pots, [
    { amount: 20, eligible: ['a', 'b', 'c', 'd'] },
    { amount: 6 * 3 + 3, eligible: ['b', 'c', 'd'] },
    { amount: 30, eligible: ['c', 'd'] },
  ]);
  assert.equal(pots.reduce((s, p) => s + p.amount, 0), 4 + 10 + 25 + 25 + 7);
});

test('players who leave get back chips that nobody still in the round matched', () => {
  // a and b put in 6 each, c is all in for 3, d for 4. Then a and b both leave.
  const state = rig([20, 20, 3, 4], { limit: 10, hands: [[1, 1, 1], [1, 1, 1], [2, 2, 2], [2, 2, 2]] });
  revealAll(state);
  act(state, 'a', { type: 'raise', to: 5 });
  act(state, 'b', { type: 'call' });
  act(state, 'c', { type: 'call' });
  act(state, 'd', { type: 'call' });
  forceFold(state, 'a');
  forceFold(state, 'b');
  stayAll(state);
  assert.equal(state.phase, 'done');
  // Only the first 4 chips from each of a and b were matched by anyone left.
  assert.deepEqual(state.result.pots.map((p) => [p.amount, p.eligible]), [[12, ['c', 'd']], [3, ['d']]]);
  assert.deepEqual({ ...state.result.net }, { a: -4, b: -4, c: 3, d: 5 });
  assert.deepEqual(chips(state), { a: 16, b: 16, c: 6, d: 9 });
});

test('a bettor who leaves: unmatched chips come back whether the round ends by fold or showdown', () => {
  const start = () => {
    const state = rig([30, 3, 30], { limit: 10, hands: [[1, 1, 1], [2, 2, 2], [3, 3, 3]] });
    revealAll(state);
    act(state, 'a', { type: 'raise', to: 10 });
    act(state, 'b', { type: 'call' }); // all in for 2
    return state;
  };
  let state = start();
  forceFold(state, 'a');
  act(state, 'c', { type: 'fold' }); // b wins by fold
  assert.equal(state.result.type, 'fold');
  assert.deepEqual(chips(state), { a: 27, b: 7, c: 29 });

  state = start();
  act(state, 'c', { type: 'fold' }); // betting closes, then a leaves
  forceFold(state, 'a');
  assert.deepEqual(chips(state), { a: 27, b: 7, c: 29 });
});

test('nobody has to call a bet from a player who left when there is no one else to bet against', () => {
  const state = rig([20, 20, 1], { limit: 10, hands: [[1, 1, 1], [3, 3, 3], [2, 2, 2]] });
  revealAll(state); // c is all in from the ante
  act(state, 'a', { type: 'raise', to: 10 });
  forceFold(state, 'a');
  assert.equal(state.phase, 'hit'); // b is not asked to call a dead bet
  assert.deepEqual(chips(state), { a: 19, b: 19, c: 0 });
  stayAll(state);
  assert.deepEqual(chips(state), { a: 19, b: 22, c: 0 });
});

test('reveals are simultaneous: a chosen card stays hidden until everyone has chosen', () => {
  const state = rig([30, 30, 30], { hands: [[1, 2, 3], [4, 5, 6], [7, 1, 1]] });
  act(state, 'a', { type: 'reveal', index: 1 });
  act(state, 'b', { type: 'reveal', index: 2 });
  assert.equal(state.players[0].revealed, true);
  assert.deepEqual(visibleHand(state, state.players[0], 'c').map((c) => c.value), [null, null, null]);
  assert.ok(!state.events.some((e) => e.type === 'reveal'));
  act(state, 'c', { type: 'reveal', index: 0 });
  assert.deepEqual(visibleHand(state, state.players[0], 'c').map((c) => c.value), [null, 2, null]);
  assert.deepEqual(visibleHand(state, state.players[1], 'c').map((c) => c.value), [null, null, 6]);
  assert.deepEqual(state.events.filter((e) => e.type === 'reveal').map((e) => [e.id, e.value]), [['a', 2], ['b', 6], ['c', 7]]);
});

test('odd ids and antes cannot corrupt stacks', () => {
  const randInt = seeded(3);
  const state = newRound({ players: [{ id: 'toString', chips: 30 }, { id: '__proto__', chips: 30 }], randInt });
  revealAll(state);
  act(state, 'toString', { type: 'fold' });
  assert.deepEqual(state.players.map((pl) => pl.chips), [29, 31]);
  for (const ante of [0, -3, 1.5, NaN]) {
    assert.throws(() => newRound({ players: [{ id: 'a', chips: 5 }, { id: 'b', chips: 5 }], randInt, ante }), RuleError);
  }
});

test('betting is skipped when at most one player has chips left', () => {
  const state = rig([1, 1, 30], { limit: 10, hands: [[1, 1, 1], [2, 2, 2], [3, 3, 3]] });
  revealAll(state); // a and b are all in from the ante
  assert.equal(state.phase, 'hit');
  stayAll(state);
  assert.equal(state.phase, 'done');
  assert.deepEqual(chips(state), { a: 0, b: 0, c: 32 });
});

test('a player who is all in still gets to hit', () => {
  const state = rig([1, 30], { limit: 10, hands: [[1, 1, 1], [3, 3, 2]], deck: [1, 6] });
  revealAll(state);
  assert.deepEqual(pending(state), ['a']);
  act(state, 'a', { type: 'hit' }); // 9
  act(state, 'b', { type: 'stay' });
  act(state, 'a', { type: 'stay' });
  assert.equal(state.phase, 'done');
  assert.deepEqual(chips(state), { a: 2, b: 29 });
});

test('auto actions: reveal first card, check if free, otherwise fold, stay', () => {
  const state = rig([30, 30, 30]);
  assert.deepEqual(autoAction(state, 'a'), { type: 'reveal', index: 0 });
  revealAll(state);
  assert.deepEqual(autoAction(state, 'a'), { type: 'check' });
  assert.equal(autoAction(state, 'b'), null);
  act(state, 'a', { type: 'raise', to: 2 });
  assert.deepEqual(autoAction(state, 'b'), { type: 'fold' });
  act(state, 'b', { type: 'call' });
  act(state, 'c', { type: 'call' });
  assert.deepEqual(autoAction(state, 'a'), { type: 'stay' });
});

test('forceFold works out of turn and in every phase', () => {
  let state = rig([30, 30, 30]);
  assert.equal(forceFold(state, 'b'), true); // during reveal
  assert.equal(forceFold(state, 'b'), false);
  assert.deepEqual(pending(state), ['a', 'c']);
  revealAll(state);
  assert.deepEqual(pending(state), ['a']);
  assert.equal(forceFold(state, 'c'), true); // out of turn, leaves one player
  assert.equal(state.result.winner, 'a');

  state = rig([30, 30, 30]);
  revealAll(state);
  forceFold(state, 'a'); // on their own turn
  assert.deepEqual(pending(state), ['b']);
  checkAround(state);
  assert.deepEqual(pending(state), ['b']); // hit phase starts with the next live player
  forceFold(state, 'c');
  assert.equal(state.result.winner, 'b');

  // Out-of-turn fold that leaves only one player able to bet ends the betting.
  state = rig([30, 1, 30]);
  revealAll(state); // b is all in from the ante
  assert.deepEqual(pending(state), ['a']);
  forceFold(state, 'c');
  assert.equal(state.phase, 'hit'); // a has nobody left to bet against

  // A player who bets and then leaves gets the unmatched part back.
  state = rig([30, 3, 30]);
  revealAll(state);
  act(state, 'a', { type: 'raise', to: 10 });
  act(state, 'b', { type: 'call' }); // all in for 2
  forceFold(state, 'a');
  assert.deepEqual(pending(state), ['c']);
  act(state, 'c', { type: 'call' });
  assert.equal(state.phase, 'hit');
  assert.deepEqual(chips(state), { a: 19, b: 0, c: 19 });
});

test('fuzz: random legal play conserves chips and always finishes', () => {
  for (let seed = 1; seed <= 3000; seed++) {
    const rand = seeded(seed);
    const n = 2 + rand(4);
    const players = Array.from({ length: n }, (_, i) => ({ id: `p${i}`, chips: 1 + rand(40) }));
    const before = players.reduce((s, p) => s + p.chips, 0);
    const state = newRound({ players, randInt: rand });
    let steps = 0;
    while (state.phase !== 'done') {
      assert.ok(++steps < 500, `seed ${seed} did not finish`);
      if (rand(40) === 0) {
        const live = state.players.filter((pl) => !pl.folded);
        forceFold(state, live[rand(live.length)].id);
        continue;
      }
      const ids = pending(state);
      assert.ok(ids.length > 0, `seed ${seed}: nobody to act in ${state.phase}`);
      const id = ids[rand(ids.length)];
      const legal = legalActions(state, id);
      let action;
      if (legal.phase === 'reveal') action = { type: 'reveal', index: rand(3) };
      else if (legal.phase === 'hit') action = legal.hit && rand(3) > 0 ? { type: 'hit' } : { type: 'stay' };
      else {
        const options = ['fold'];
        if (legal.check) options.push('check', 'check');
        if (legal.call) options.push('call', 'call', 'call');
        if (legal.raise) options.push('raise', 'raise');
        const type = options[rand(options.length)];
        action = type === 'raise'
          ? { type, to: legal.raise.min + rand(legal.raise.max - legal.raise.min + 1) }
          : { type };
      }
      act(state, id, action);
      for (const pl of state.players) assert.ok(pl.chips >= 0, `seed ${seed}: negative stack`);
    }
    const after = state.players.reduce((s, p) => s + p.chips, 0);
    assert.equal(after, before, `seed ${seed}: chips not conserved`);
    const net = Object.values(state.result.net).reduce((s, v) => s + v, 0);
    assert.equal(net, 0, `seed ${seed}: net does not sum to zero`);
    if (state.result.type === 'showdown') {
      const { pots } = state.result;
      const paid = pots.reduce((s, p) => s + p.amount, 0);
      assert.equal(paid, state.result.pot, `seed ${seed}: pots do not add up`);
      for (const pot of pots) {
        assert.ok(pot.winners.length > 0);
        for (const id of pot.winners) assert.ok(pot.eligible.includes(id));
      }
      // Nobody wins more than their own stake from each other player.
      for (const pl of state.players) {
        const cap = state.players.reduce((s, o) => s + Math.min(o.committed, pl.committed), 0);
        assert.ok((state.result.payouts[pl.id] || 0) <= cap, `seed ${seed}: ${pl.id} overpaid`);
      }
    }
  }
});
