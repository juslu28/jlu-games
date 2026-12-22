import test from 'node:test';
import assert from 'node:assert/strict';
import {
  RuleError, SIZE, act, isSealed, legal, movesFor, newGame, placeableKinds, regions, territory, timeout, wallId, wallOptions,
} from './engine.js';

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

/** A game already in the move phase with counters where the test wants them. */
function board(players, spots, { walls = [], turn = 0 } = {}) {
  const state = newGame({ players });
  for (const k of state.counters) [k.r, k.c] = spots[k.id];
  for (const [id, owner] of walls) state.walls[id] = owner;
  state.queue = [];
  state.phase = 'move';
  state.turn = turn;
  return state;
}
const SPREAD3 = { '0s': [0, 0], '0r': [0, 6], '1s': [3, 3], '1r': [6, 0], '2s': [6, 6], '2r': [3, 0] };
const dests = (state, id, breaks = null) => movesFor(state, state.counters.find((k) => k.id === id))
  .filter((m) => m.breaks === breaks).map((m) => `${m.r},${m.c}`).sort();
const k = (state, id) => state.counters.find((x) => x.id === id);

test('wall ids: shared by the two squares on either side, null on the border', () => {
  assert.equal(wallId(0, 0, 'N'), null);
  assert.equal(wallId(0, 0, 'W'), null);
  assert.equal(wallId(6, 6, 'S'), null);
  assert.equal(wallId(6, 6, 'E'), null);
  assert.equal(wallId(2, 3, 'S'), wallId(3, 3, 'N'));
  assert.equal(wallId(2, 3, 'E'), wallId(2, 4, 'W'));
  const all = new Set();
  for (let r = 0; r < SIZE; r++) for (let c = 0; c < SIZE; c++) for (const d of 'NESW') all.add(wallId(r, c, d));
  all.delete(null);
  assert.equal(all.size, 84); // 2 * 7 * 6 inner edges
});

test('3-player setup: turn order then reverse, free choice of counter first', () => {
  const state = newGame({ players: 3, first: 1 });
  assert.deepEqual(state.queue, [1, 2, 0, 0, 2, 1]);
  assert.equal(state.turn, 1);
  assert.deepEqual(placeableKinds(state), ['square', 'round']);
  assert.throws(() => act(state, { type: 'place', r: 0, c: 0 }), /square or a round/);
  assert.throws(() => act(state, { type: 'move', id: '1s', r: 0, c: 0 }), /Place your counters/);
  act(state, { type: 'place', r: 0, c: 0, kind: 'round' });
  assert.equal(state.turn, 2);
  assert.throws(() => act(state, { type: 'place', r: 0, c: 0, kind: 'square' }), /taken/);
  assert.throws(() => act(state, { type: 'place', r: 7, c: 0, kind: 'square' }), RuleError);
  assert.throws(() => act(state, { type: 'place', r: 1.5, c: 0, kind: 'square' }), RuleError);
  act(state, { type: 'place', r: 0, c: 1, kind: 'square' });
  act(state, { type: 'place', r: 0, c: 2, kind: 'square' });
  assert.equal(state.turn, 0); // reverse order starts with the third player again
  assert.deepEqual(placeableKinds(state), ['round']);
  act(state, { type: 'place', r: 0, c: 3, kind: 'square' }); // only one kind left, so the choice is ignored
  assert.equal(k(state, '0r').c, 3);
  act(state, { type: 'place', r: 0, c: 4 });
  assert.equal(state.phase, 'setup');
  act(state, { type: 'place', r: 0, c: 5 });
  assert.equal(state.phase, 'move');
  assert.equal(state.turn, 1); // the first player moves first
  assert.deepEqual(state.breakers, [true, true, true]);
});

test('2-player setup: fixed round counters, squares placed 1-2-1', () => {
  const state = newGame({ players: 2, first: 1 });
  const at = (id) => [k(state, id).r, k(state, id).c];
  assert.deepEqual([at('0r1'), at('0r2'), at('1r1'), at('1r2')], [[1, 1], [5, 5], [1, 5], [5, 1]]);
  assert.deepEqual(state.queue, [1, 0, 0, 1]);
  assert.deepEqual(placeableKinds(state), ['square']);
  assert.throws(() => act(state, { type: 'place', r: 1, c: 1 }), /taken/);
  act(state, { type: 'place', r: 3, c: 3 });
  assert.equal(state.turn, 0);
  act(state, { type: 'place', r: 0, c: 0 });
  assert.equal(state.turn, 0);
  act(state, { type: 'place', r: 0, c: 1 });
  assert.equal(state.turn, 1);
  act(state, { type: 'place', r: 6, c: 6 });
  assert.equal(state.phase, 'move');
  assert.equal(state.turn, 1);
  assert.deepEqual(state.breakers, [false, false]);
});

test('square counter: 1 or 2 in a straight line, never diagonal', () => {
  const state = board(3, { ...SPREAD3, '1s': [3, 3] }, { turn: 1 });
  assert.deepEqual(dests(state, '1s'), ['1,3', '2,3', '3,1', '3,2', '3,4', '3,5', '4,3', '5,3'].sort());
  const corner = board(3, SPREAD3);
  assert.deepEqual(dests(corner, '0s'), ['0,1', '0,2', '1,0', '2,0']);
});

test('round counter: 1 step, or 1 step then a turn; never 2 straight', () => {
  const state = board(3, { ...SPREAD3, '1r': [3, 3], '1s': [6, 3] }, { turn: 1 });
  assert.deepEqual(dests(state, '1r'), ['2,2', '2,3', '2,4', '3,2', '3,4', '4,2', '4,3', '4,4'].sort());
});

test('counters block: no landing on or passing through another counter', () => {
  // Square at (3,3) with a counter directly east at (3,4): cannot reach (3,4) or (3,5).
  const state = board(3, { ...SPREAD3, '1s': [3, 3], '2r': [3, 4] }, { turn: 1 });
  assert.ok(!dests(state, '1s').includes('3,4'));
  assert.ok(!dests(state, '1s').includes('3,5'));
  // Round at (3,3): neighbours N and E occupied, so the NE diagonal has no route.
  const boxed = board(3, { ...SPREAD3, '1r': [3, 3], '1s': [2, 3], '2r': [3, 4] }, { turn: 1 });
  assert.ok(!dests(boxed, '1r').includes('2,4'));
  assert.ok(dests(boxed, '1r').includes('4,4')); // via south or... east is blocked, south is open
  // One route to a diagonal blocked, the other open: still reachable.
  const half = board(3, { ...SPREAD3, '1r': [3, 3], '1s': [2, 3] }, { turn: 1 });
  assert.ok(dests(half, '1r').includes('2,4'));
});

test('walls block movement', () => {
  const east = wallId(3, 3, 'E');
  const two = board(2, { '0s1': [3, 3], '0s2': [0, 0], '0r1': [1, 1], '0r2': [5, 5], '1s1': [6, 0], '1s2': [0, 6], '1r1': [1, 5], '1r2': [5, 1] },
    { walls: [[east, 1]] });
  assert.ok(!dests(two, '0s1').includes('3,4'));
  assert.ok(!dests(two, '0s1').includes('3,5'));
  // A wall after the first step stops the second step only.
  const far = board(2, { '0s1': [3, 3], '0s2': [0, 0], '0r1': [1, 1], '0r2': [5, 5], '1s1': [6, 0], '1s2': [0, 6], '1r1': [1, 5], '1r2': [5, 1] },
    { walls: [[wallId(3, 4, 'E'), 1]] });
  assert.ok(dests(far, '0s1').includes('3,4'));
  assert.ok(!dests(far, '0s1').includes('3,5'));
  // No wall breakers in the 2-player game.
  assert.deepEqual(movesFor(two, k(two, '0s1')).filter((m) => m.breaks), []);
});

test('a turn is move then wall; the wall must touch the moved counter', () => {
  const state = board(3, SPREAD3);
  assert.throws(() => act(state, { type: 'wall', id: 'h00' }), /Move a counter first/);
  assert.throws(() => act(state, { type: 'move', id: '1s', r: 3, c: 4 }), /your own/);
  assert.throws(() => act(state, { type: 'move', id: '0s', r: 0, c: 0 }), /cannot move there/); // staying put
  assert.throws(() => act(state, { type: 'move', id: '0s', r: 1, c: 1 }), /cannot move there/);
  act(state, { type: 'move', id: '0s', r: 0, c: 2 });
  assert.equal(state.phase, 'wall');
  assert.throws(() => act(state, { type: 'move', id: '0r', r: 0, c: 5 }), /Build a wall first/);
  assert.deepEqual(wallOptions(state).sort(), [wallId(0, 2, 'E'), wallId(0, 2, 'S'), wallId(0, 2, 'W')].sort());
  assert.throws(() => act(state, { type: 'wall', id: wallId(4, 4, 'N') }), RuleError);
  assert.throws(() => act(state, { type: 'wall', id: null }), RuleError);
  act(state, { type: 'wall', id: wallId(0, 2, 'S') });
  assert.equal(state.walls[wallId(0, 2, 'S')], 0);
  assert.equal(state.phase, 'move');
  assert.equal(state.turn, 1);
  // An existing wall cannot be built on again.
  const again = board(3, { ...SPREAD3, '1s': [1, 4] }, { walls: [[wallId(0, 2, 'S'), 0]], turn: 1 });
  act(again, { type: 'move', id: '1s', r: 1, c: 2 });
  assert.ok(!wallOptions(again).includes(wallId(1, 2, 'N')));
  assert.throws(() => act(again, { type: 'wall', id: wallId(1, 2, 'N') }), RuleError);
});

test('wall breaker: removes the one wall in the way, once per player, wall may be rebuilt there', () => {
  const east = wallId(3, 3, 'E');
  const state = board(3, { ...SPREAD3, '1s': [3, 3] }, { walls: [[east, 0], [wallId(3, 3, 'N'), 0], [wallId(2, 3, 'N'), 0]], turn: 1 });
  assert.ok(!dests(state, '1s').includes('3,4'));
  assert.deepEqual(dests(state, '1s', east), ['3,4', '3,5']);
  assert.deepEqual(dests(state, '1s', wallId(3, 3, 'N')), ['2,3']); // (1,3) would need two walls broken
  assert.throws(() => act(state, { type: 'move', id: '1s', r: 3, c: 4, breaks: wallId(3, 3, 'N') }), /wall breaker/);
  assert.throws(() => act(state, { type: 'move', id: '1s', r: 3, c: 2, breaks: east }), /wall breaker/); // not on that path
  act(state, { type: 'move', id: '1s', r: 3, c: 4, breaks: east });
  assert.equal(east in state.walls, false);
  assert.deepEqual(state.breakers, [true, false, true]);
  assert.ok(wallOptions(state).includes(east));
  act(state, { type: 'wall', id: east });
  assert.equal(state.walls[east], 1);
  // Next time round, player 1 has no breaker left.
  state.turn = 1;
  assert.deepEqual(movesFor(state, k(state, '1s')).filter((m) => m.breaks), []);
});

test('wall breaker on a round counter: each route offers its own wall', () => {
  // From (3,3) to (2,4): north-then-east crosses wall A, east-then-north crosses wall B.
  const a = wallId(3, 3, 'N');
  const b = wallId(3, 4, 'N');
  const state = board(3, { ...SPREAD3, '1r': [3, 3], '1s': [6, 3] }, { walls: [[a, 0], [b, 0]], turn: 1 });
  const options = movesFor(state, k(state, '1r')).filter((m) => m.r === 2 && m.c === 4).map((m) => m.breaks).sort();
  assert.deepEqual(options, [a, b].sort());
  // A square reachable normally can still be reached by breaking a wall on the other route.
  const open = board(3, { ...SPREAD3, '1r': [3, 3], '1s': [6, 3] }, { walls: [[a, 0]], turn: 1 });
  const both = movesFor(open, k(open, '1r')).filter((m) => m.r === 2 && m.c === 4).map((m) => m.breaks);
  assert.deepEqual(both.sort(), [a, null].sort());
});

test('regions, sealing and territory', () => {
  // Wall off the left two columns: red inside, blue outside.
  const walls = [];
  for (let r = 0; r < SIZE; r++) walls.push([wallId(r, 1, 'E'), 0]);
  const spots = { '0s1': [0, 0], '0s2': [1, 0], '0r1': [2, 0], '0r2': [3, 1], '1s1': [0, 6], '1s2': [1, 6], '1r1': [2, 6], '1r2': [3, 5] };
  const state = board(2, spots, { walls });
  assert.equal(regions(state).length, 2);
  assert.equal(isSealed(state), true);
  assert.deepEqual(territory(state).totals, [14, 35]);
  // One gap in the wall and it is a single shared region owned by nobody.
  delete state.walls[wallId(3, 1, 'E')];
  assert.equal(isSealed(state), false);
  assert.deepEqual(territory(state).totals, [0, 0]);
  assert.ok(territory(state).cells.every((c) => c === -1));
});

test('the game ends on the wall that completes the separation, and empty regions score for nobody', () => {
  const walls = [];
  for (let r = 0; r < SIZE; r++) if (r !== 3) walls.push([wallId(r, 1, 'E'), 0]);
  // A sealed empty pocket in the top-right corner.
  walls.push([wallId(0, 6, 'W'), 1], [wallId(0, 6, 'S'), 1]);
  const spots = { '0s1': [0, 0], '0s2': [1, 0], '0r1': [2, 0], '0r2': [3, 0], '1s1': [6, 6], '1s2': [1, 6], '1r1': [2, 6], '1r2': [3, 5] };
  const state = board(2, spots, { walls });
  act(state, { type: 'move', id: '0r2', r: 3, c: 1 });
  assert.equal(state.phase, 'wall');
  act(state, { type: 'wall', id: wallId(3, 1, 'E') });
  assert.equal(state.phase, 'done');
  assert.equal(state.result.reason, 'sealed');
  assert.deepEqual(state.result.scores.map((s) => [s.total, s.rank]), [[14, 2], [34, 1]]);
  assert.deepEqual(state.result.winners, [1]);
  assert.equal(territory(state).cells[6], -1); // the empty pocket
  assert.throws(() => act(state, { type: 'move', id: '1s1', r: 6, c: 5 }), /over/);
});

test('a player who is sealed off keeps taking turns until everyone is separated', () => {
  // Three players. Red is sealed in the left two columns; yellow and blue still share the rest.
  const walls = [];
  for (let r = 0; r < SIZE; r++) walls.push([wallId(r, 1, 'E'), 0]);
  const spots = { '0s': [0, 0], '0r': [5, 0], '1s': [0, 3], '1r': [1, 3], '2s': [6, 6], '2r': [5, 6] };
  const state = board(3, spots, { walls });
  assert.equal(isSealed(state), false);
  act(state, { type: 'move', id: '0s', r: 1, c: 0 });
  act(state, { type: 'wall', id: wallId(1, 0, 'N') });
  assert.equal(state.phase, 'move'); // not over: yellow and blue are still connected
  assert.equal(state.turn, 1);
  assert.deepEqual(territory(state).totals, [14, 0, 0]); // red's area is theirs already; the others own nothing yet
});

test('ranking: total, then largest single region, then shared', () => {
  // Red: 12 + 9 = 21. Blue: 21 in one piece. Blue ranks higher on the tiebreak.
  const walls = [];
  for (let c = 0; c < SIZE; c++) walls.push([wallId(2, c, 'S'), 0], [wallId(3, c, 'S'), 0]); // rows 0-2 | row 3 | rows 4-6
  for (let r = 0; r <= 2; r++) walls.push([wallId(r, 3, 'E'), 0]); // rows 0-2: cols 0-3 (12) | cols 4-6 (9)
  const spots = { '0s1': [0, 0], '0s2': [0, 1], '0r1': [0, 6], '0r2': [1, 6], '1s1': [6, 0], '1s2': [6, 1], '1r1': [6, 2], '1r2': [5, 2] };
  const state = board(2, spots, { walls });
  delete state.walls[wallId(0, 3, 'E')];
  act(state, { type: 'move', id: '0s2', r: 0, c: 3 });
  act(state, { type: 'wall', id: wallId(0, 3, 'E') });
  assert.equal(state.phase, 'done');
  assert.deepEqual(state.result.scores.map((s) => [s.total, s.largest, s.rank]), [[21, 12, 2], [21, 21, 1]]);
  assert.deepEqual(state.result.winners, [1]);

  // Mirror-image halves: shared first place.
  const split = [];
  for (let r = 0; r < SIZE; r++) split.push([wallId(r, 2, 'E'), 0], [wallId(r, 3, 'E'), 0]);
  const even = board(2, { '0s1': [0, 0], '0s2': [1, 0], '0r1': [2, 0], '0r2': [3, 1], '1s1': [0, 6], '1s2': [1, 6], '1r1': [2, 6], '1r2': [3, 5] }, { walls: split });
  delete even.walls[wallId(3, 2, 'E')];
  act(even, { type: 'move', id: '0r2', r: 3, c: 2 });
  act(even, { type: 'wall', id: wallId(3, 2, 'E') });
  assert.deepEqual(even.result.scores.map((s) => [s.total, s.rank]), [[21, 1], [21, 1]]);
  assert.deepEqual(even.result.winners, [0, 1]);
});

test('a player with no legal move is skipped entirely', () => {
  // Yellow's two counters are boxed in by walls in the top-left; red and blue still share a region.
  const walls = [[wallId(0, 0, 'S'), 0], [wallId(0, 1, 'S'), 0], [wallId(0, 1, 'E'), 0]];
  const spots = { '1s': [0, 0], '1r': [0, 1], '0s': [3, 3], '0r': [4, 4], '2s': [6, 6], '2r': [6, 0] };
  const state = board(3, spots, { walls });
  state.breakers[1] = false;
  act(state, { type: 'move', id: '0s', r: 3, c: 4 });
  act(state, { type: 'wall', id: wallId(3, 4, 'N') });
  assert.equal(state.turn, 2); // yellow skipped
  assert.deepEqual(state.events.filter((e) => e.type === 'skip'), [{ type: 'skip', player: 1, reason: 'blocked' }]);
  // With a wall breaker in hand, yellow is not blocked.
  const armed = board(3, spots, { walls });
  act(armed, { type: 'move', id: '0s', r: 3, c: 4 });
  act(armed, { type: 'wall', id: wallId(3, 4, 'N') });
  assert.equal(armed.turn, 1);
});

test('timeouts: random placement in setup, skipped turn before moving, random wall after moving', () => {
  const rand = seeded(5);
  const setup = newGame({ players: 3 });
  timeout(setup, rand);
  assert.equal(setup.counters.filter((c) => c.r !== null).length, 1);
  assert.equal(setup.turn, 1);
  assert.equal(setup.events.at(-1).auto, true);

  const state = board(3, SPREAD3);
  timeout(state, rand);
  assert.equal(state.turn, 1);
  assert.equal(Object.keys(state.walls).length, 0); // no move and no wall
  act(state, { type: 'move', id: '1s', r: 3, c: 4 });
  timeout(state, rand);
  assert.equal(Object.keys(state.walls).length, 1);
  const [built] = Object.keys(state.walls);
  assert.ok(['N', 'E', 'S', 'W'].map((d) => wallId(3, 4, d)).includes(built));
  assert.equal(state.turn, 2);
});

test('legal() matches what act() accepts', () => {
  const state = board(3, SPREAD3);
  const info = legal(state);
  assert.equal(info.phase, 'move');
  assert.deepEqual(Object.keys(info.moves).sort(), ['0r', '0s']);
  const m = info.moves['0r'][0];
  act(state, { type: 'move', id: '0r', r: m.r, c: m.c });
  const after = legal(state);
  assert.equal(after.phase, 'wall');
  act(state, { type: 'wall', id: after.walls[0] });
});

test('fuzz: random legal play always ends, with consistent scores', () => {
  for (let seed = 1; seed <= 400; seed++) {
    const rand = seeded(seed);
    const players = 2 + rand(2);
    const state = newGame({ players, first: rand(players) });
    let steps = 0;
    while (state.phase !== 'done') {
      assert.ok(++steps < 1500, `seed ${seed} did not finish`);
      if (rand(25) === 0) { timeout(state, rand); continue; }
      const info = legal(state);
      if (info.phase === 'setup') {
        const spot = { r: rand(SIZE), c: rand(SIZE) };
        if (state.counters.some((c) => c.r === spot.r && c.c === spot.c)) continue;
        act(state, { type: 'place', ...spot, kind: info.kinds[rand(info.kinds.length)] });
        continue;
      }
      if (info.phase === 'move') {
        const all = Object.entries(info.moves).flatMap(([id, list]) => list.map((mv) => ({ id, ...mv })));
        assert.ok(all.length > 0, `seed ${seed}: current player has no move`);
        const mv = all[rand(all.length)];
        act(state, { type: 'move', id: mv.id, r: mv.r, c: mv.c, breaks: mv.breaks });
      } else {
        assert.ok(info.walls.length > 0, `seed ${seed}: no free side for the wall`);
        act(state, { type: 'wall', id: info.walls[rand(info.walls.length)] });
      }
      // No two counters ever share a square.
      const seen = new Set(state.counters.filter((c) => c.r !== null).map((c) => `${c.r},${c.c}`));
      assert.equal(seen.size, state.counters.filter((c) => c.r !== null).length);
    }
    const { scores, reason } = state.result;
    if (reason === 'sealed') assert.equal(isSealed(state), true);
    assert.ok(scores.reduce((s, x) => s + x.total, 0) <= SIZE * SIZE);
    assert.ok(scores.some((s) => s.rank === 1));
    for (const s of scores) assert.ok(s.largest <= s.total);
  }
});

test('place errors on a bad setup or first player', () => {
  assert.throws(() => newGame({ players: 4 }), RuleError);
  assert.throws(() => newGame({ players: 2, first: 2 }), RuleError);
  const state = newGame({ players: 2 });
  assert.throws(() => act(state, null), RuleError);
  assert.throws(() => act(state, { type: 'place', r: '0', c: 0 }), RuleError);
});

test('a player cannot mark their own placement as automatic', () => {
  const state = newGame({ players: 3, first: 0 });
  act(state, { type: 'place', r: 0, c: 0, kind: 'square', auto: true });
  assert.equal(state.events.at(-1).auto, false);
  timeout(state, () => 0);
  assert.equal(state.events.find((e) => e.type === 'place' && e.player === 1).auto, true);
});
