// Partition — pure rules engine.
//
// A territory game on a 7x7 grid. Players move counters and build walls on the
// edges between squares; the game ends when walls separate every player's
// counters from everyone else's, and the biggest walled-off territory wins.
//
// No I/O or timers here. Randomness (only used when a player runs out of time)
// comes from the caller as `randInt(n)`, a uniform integer in [0, n).
//
// Players are numbers 0..n-1 in colour order: red, blue (2 players) or
// red, yellow, blue (3 players). Squares are { r, c }, 0-based from the top-left.

export const SIZE = 7;
export const COLORS = { 2: ['red', 'blue'], 3: ['red', 'yellow', 'blue'] };

// Two-player game: the round counters start on the corners of the inner 5x5.
const ROUND_STARTS = [
  [[1, 1], [5, 5]], // red
  [[1, 5], [5, 1]], // blue
];

const STEP = { N: [-1, 0], E: [0, 1], S: [1, 0], W: [0, -1] };
const DIRS = Object.keys(STEP);
const TURNS = { N: ['W', 'E'], S: ['W', 'E'], E: ['N', 'S'], W: ['N', 'S'] };

/** Thrown for any illegal action; the message is safe to show to the player. */
export class RuleError extends Error {}

// ------------------------------------------------------------------ board

const inside = (r, c) => r >= 0 && r < SIZE && c >= 0 && c < SIZE;

/**
 * Id of the wall slot on side `dir` of square (r, c), or null for the outer
 * border. "h{r}{c}" lies under square (r, c); "v{r}{c}" lies to its right.
 */
export function wallId(r, c, dir) {
  if (dir === 'N') return r > 0 ? `h${r - 1}${c}` : null;
  if (dir === 'S') return r < SIZE - 1 ? `h${r}${c}` : null;
  if (dir === 'W') return c > 0 ? `v${r}${c - 1}` : null;
  if (dir === 'E') return c < SIZE - 1 ? `v${r}${c}` : null;
  return null;
}

const hasWall = (state, id) => id !== null && Object.hasOwn(state.walls, id);
const counterAt = (state, r, c) => state.counters.find((k) => k.r === r && k.c === c);
const nextPlayer = (state, p) => (p + 1) % state.n;

// ------------------------------------------------------------------ setup

/**
 * Start a game. `first` is the player who places and moves first.
 * The game opens with a placement phase:
 *   3 players: each places one counter (square or round, their choice) in turn
 *              order, then the other one in reverse order.
 *   2 players: round counters are pre-placed; the first player places one
 *              square counter, the second places both, the first places their last.
 */
export function newGame({ players = 2, first = 0 } = {}) {
  if (players !== 2 && players !== 3) throw new RuleError('Partition is for 2 or 3 players');
  if (!Number.isInteger(first) || first < 0 || first >= players) throw new RuleError('Bad first player');

  const counters = [];
  for (let p = 0; p < players; p++) {
    if (players === 3) {
      counters.push({ id: `${p}s`, owner: p, kind: 'square', r: null, c: null });
      counters.push({ id: `${p}r`, owner: p, kind: 'round', r: null, c: null });
    } else {
      counters.push({ id: `${p}s1`, owner: p, kind: 'square', r: null, c: null });
      counters.push({ id: `${p}s2`, owner: p, kind: 'square', r: null, c: null });
      ROUND_STARTS[p].forEach(([r, c], i) => {
        counters.push({ id: `${p}r${i + 1}`, owner: p, kind: 'round', r, c });
      });
    }
  }

  const a = first;
  const b = (first + 1) % players;
  const c = (first + 2) % players;
  return {
    n: players,
    first,
    phase: 'setup', // setup | move | wall | done
    turn: a, // whose action it is
    queue: players === 3 ? [a, b, c, c, b, a] : [a, b, b, a], // placements still to make
    counters,
    walls: Object.create(null), // wall id -> player who built it
    breakers: Array(players).fill(players === 3), // one wall breaker each, 3-player game only
    moved: null, // id of the counter that just moved, while its wall is owed
    last: { move: null, wall: null, broke: null }, // most recent actions, for display
    clock: 0, // bumps whenever a new timed decision starts (a placement or a turn)
    seq: 0, // bumps on every change
    events: [], // drained by the caller to build a log
    result: null,
  };
}

/** The kinds of counter the current player may place now. */
export function placeableKinds(state) {
  if (state.phase !== 'setup') return [];
  const kinds = state.counters.filter((k) => k.owner === state.turn && k.r === null).map((k) => k.kind);
  return [...new Set(kinds)];
}

// ---------------------------------------------------------------- movement

/**
 * Everywhere `counter` may move: [{ r, c, breaks }] where `breaks` is null for
 * an ordinary move, or the id of the one wall a wall breaker would remove.
 *
 * Square counter: 1 or 2 squares in a straight line.
 * Round counter: 1 square, then optionally 1 more after turning left or right.
 * Nothing moves onto or through another counter. A path crossing one wall is
 * only possible by spending the player's wall breaker; two walls never.
 */
export function movesFor(state, counter) {
  const found = new Map();
  const canBreak = state.breakers[counter.owner];
  const add = (sq, walls) => {
    if (walls.length > 1 || (walls.length === 1 && !canBreak)) return;
    const breaks = walls[0] ?? null;
    found.set(`${sq.r},${sq.c},${breaks}`, { r: sq.r, c: sq.c, breaks });
  };
  const go = (r, c, dir) => {
    const to = { r: r + STEP[dir][0], c: c + STEP[dir][1] };
    if (!inside(to.r, to.c) || counterAt(state, to.r, to.c)) return null;
    const id = wallId(r, c, dir);
    return { to, wall: hasWall(state, id) ? id : null };
  };

  for (const dir of DIRS) {
    const one = go(counter.r, counter.c, dir);
    if (!one) continue;
    const crossed = one.wall ? [one.wall] : [];
    add(one.to, crossed);
    const onward = counter.kind === 'square' ? [dir] : TURNS[dir];
    for (const dir2 of onward) {
      const two = go(one.to.r, one.to.c, dir2);
      if (two) add(two.to, two.wall ? [...crossed, two.wall] : crossed);
    }
  }
  return [...found.values()];
}

const canMove = (state, player) =>
  state.counters.some((k) => k.owner === player && movesFor(state, k).length > 0);

/** Wall slots free on the four sides of the counter that just moved. */
export function wallOptions(state) {
  if (state.phase !== 'wall') return [];
  const k = state.counters.find((x) => x.id === state.moved);
  return DIRS.map((dir) => wallId(k.r, k.c, dir)).filter((id) => id !== null && !hasWall(state, id));
}

/** What the current player may do, in the shape the screen needs. */
export function legal(state) {
  if (state.phase === 'setup') return { phase: 'setup', player: state.turn, kinds: placeableKinds(state) };
  if (state.phase === 'move') {
    const moves = {};
    for (const k of state.counters) {
      if (k.owner === state.turn) moves[k.id] = movesFor(state, k);
    }
    return { phase: 'move', player: state.turn, moves };
  }
  if (state.phase === 'wall') return { phase: 'wall', player: state.turn, counter: state.moved, walls: wallOptions(state) };
  return null;
}

// ----------------------------------------------------------------- actions

const isSquare = (v) => Number.isInteger(v) && v >= 0 && v < SIZE;

/**
 * Apply an action by the current player. Throws RuleError (changing nothing) if illegal.
 *   { type: 'place', r, c, kind? }           setup; kind needed when both are unplaced
 *   { type: 'move', id, r, c, breaks? }      move counter `id`; breaks = wall id to use the wall breaker on
 *   { type: 'wall', id }                     build the wall owed after a move
 */
export function act(state, action) {
  if (state.phase === 'done') throw new RuleError('The game is over');
  const type = action && action.type;
  if (type === 'place') place(state, action);
  else if (type === 'move') move(state, action);
  else if (type === 'wall') wall(state, action.id);
  else throw new RuleError('Unknown action');
}

function place(state, action) {
  if (state.phase !== 'setup') throw new RuleError('Counters are already placed');
  const { r, c } = action;
  if (!isSquare(r) || !isSquare(c)) throw new RuleError('Pick a square on the board');
  if (counterAt(state, r, c)) throw new RuleError('That square is taken');
  const kinds = placeableKinds(state);
  const kind = kinds.length === 1 ? kinds[0] : action.kind;
  if (!kinds.includes(kind)) throw new RuleError('Choose a square or a round counter');

  const counter = state.counters.find((k) => k.owner === state.turn && k.kind === kind && k.r === null);
  counter.r = r;
  counter.c = c;
  state.events.push({ type: 'place', player: state.turn, kind, r, c, auto: !!action.auto });
  state.last = { move: { id: counter.id, from: null, to: { r, c } }, wall: null, broke: null };
  state.queue.shift();
  state.seq++;
  state.clock++;
  if (state.queue.length) {
    state.turn = state.queue[0];
  } else {
    state.turn = state.first;
    beginTurn(state);
  }
}

function move(state, action) {
  if (state.phase === 'setup') throw new RuleError('Place your counters first');
  if (state.phase !== 'move') throw new RuleError('Build a wall first');
  const counter = state.counters.find((k) => k.id === action.id);
  if (!counter || counter.owner !== state.turn) throw new RuleError('Move one of your own counters');
  const breaks = action.breaks ?? null;
  const option = movesFor(state, counter).find((m) => m.r === action.r && m.c === action.c && m.breaks === breaks);
  if (!option) throw new RuleError(breaks ? 'The wall breaker cannot be used that way' : 'That counter cannot move there');

  if (breaks) {
    delete state.walls[breaks];
    state.breakers[state.turn] = false;
  }
  const from = { r: counter.r, c: counter.c };
  counter.r = option.r;
  counter.c = option.c;
  state.moved = counter.id;
  state.phase = 'wall';
  state.last = { move: { id: counter.id, from, to: { r: option.r, c: option.c } }, wall: null, broke: breaks };
  state.events.push({ type: 'move', player: state.turn, kind: counter.kind, broke: breaks });
  state.seq++;
}

function wall(state, id, auto = false) {
  if (state.phase !== 'wall') throw new RuleError('Move a counter first');
  if (!wallOptions(state).includes(id)) throw new RuleError('Build the wall on a free side of the counter you moved');
  state.walls[id] = state.turn;
  state.moved = null;
  state.last.wall = id;
  state.events.push({ type: 'wall', player: state.turn, id, auto });
  state.seq++;
  // The end is only ever checked here, right after a wall goes up.
  if (isSealed(state)) return finish(state, 'sealed');
  endTurn(state);
}

/**
 * The current player ran out of time.
 *   Setup: their counter goes on a random empty square.
 *   Before moving: the whole turn is skipped.
 *   After moving: the wall goes on a random free side.
 */
export function timeout(state, randInt) {
  if (state.phase === 'done') return;
  if (state.phase === 'setup') {
    const empty = [];
    for (let r = 0; r < SIZE; r++) {
      for (let c = 0; c < SIZE; c++) if (!counterAt(state, r, c)) empty.push({ r, c });
    }
    const kinds = placeableKinds(state);
    const spot = empty[randInt(empty.length)];
    place(state, { ...spot, kind: kinds[randInt(kinds.length)], auto: true });
  } else if (state.phase === 'move') {
    state.events.push({ type: 'skip', player: state.turn, reason: 'timeout' });
    state.seq++;
    endTurn(state);
  } else {
    const options = wallOptions(state);
    if (options.length) wall(state, options[randInt(options.length)], true);
    else endTurn(state); // cannot happen: the side just crossed is always free
  }
}

function endTurn(state) {
  state.turn = nextPlayer(state, state.turn);
  beginTurn(state);
}

/** Hand the turn to the next player who can move; players with no legal move are skipped. */
function beginTurn(state) {
  state.clock++;
  for (let tries = 0; tries < state.n; tries++) {
    if (canMove(state, state.turn)) {
      state.phase = 'move';
      return;
    }
    state.events.push({ type: 'skip', player: state.turn, reason: 'blocked' });
    state.turn = nextPlayer(state, state.turn);
  }
  // Nobody can move at all, so no more walls can ever be built.
  finish(state, 'stalemate');
}

// ----------------------------------------------------------------- scoring

/**
 * The board's enclosed regions: [{ cells: [{r, c}], owners: [player] }], where
 * owners are the players with at least one counter inside.
 */
export function regions(state) {
  const seen = Array.from({ length: SIZE }, () => Array(SIZE).fill(false));
  const out = [];
  for (let r0 = 0; r0 < SIZE; r0++) {
    for (let c0 = 0; c0 < SIZE; c0++) {
      if (seen[r0][c0]) continue;
      const cells = [];
      const owners = new Set();
      const stack = [{ r: r0, c: c0 }];
      seen[r0][c0] = true;
      while (stack.length) {
        const sq = stack.pop();
        cells.push(sq);
        const k = counterAt(state, sq.r, sq.c);
        if (k) owners.add(k.owner);
        for (const dir of DIRS) {
          const r = sq.r + STEP[dir][0];
          const c = sq.c + STEP[dir][1];
          if (!inside(r, c) || seen[r][c] || hasWall(state, wallId(sq.r, sq.c, dir))) continue;
          seen[r][c] = true;
          stack.push({ r, c });
        }
      }
      out.push({ cells, owners: [...owners].sort() });
    }
  }
  return out;
}

/** True once no region holds counters of more than one player. */
export function isSealed(state) {
  return regions(state).every((region) => region.owners.length <= 1);
}

/**
 * Territory as it stands: a region belongs to a player only if theirs are the
 * only counters in it. Returns per-square owners (row-major, -1 for nobody)
 * and, per player, their total and their largest single region.
 */
export function territory(state) {
  const cells = Array(SIZE * SIZE).fill(-1);
  const totals = Array(state.n).fill(0);
  const largest = Array(state.n).fill(0);
  for (const region of regions(state)) {
    if (region.owners.length !== 1) continue;
    const p = region.owners[0];
    totals[p] += region.cells.length;
    largest[p] = Math.max(largest[p], region.cells.length);
    for (const sq of region.cells) cells[sq.r * SIZE + sq.c] = p;
  }
  return { cells, totals, largest };
}

function finish(state, reason) {
  const { totals, largest } = territory(state);
  // Most squares wins; a tie goes to the larger single region; equal on both share the rank.
  const beats = (a, b) => totals[a] > totals[b] || (totals[a] === totals[b] && largest[a] > largest[b]);
  const scores = totals.map((total, player) => ({
    player,
    total,
    largest: largest[player],
    rank: 1 + totals.filter((_, other) => beats(other, player)).length,
  }));
  state.phase = 'done';
  state.moved = null;
  state.result = { reason, scores, winners: scores.filter((s) => s.rank === 1).map((s) => s.player) };
  state.events.push({ type: 'end', reason });
  state.seq++;
}
