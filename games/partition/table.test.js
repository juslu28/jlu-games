import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { createTable } from './table.js';
import { RuleError } from './engine.js';

const FAST = { turnMs: 60, awayMs: 10 };
const make = (t, settings) => {
  const table = createTable({ settings: { ...FAST, ...settings }, randInt: () => 0 });
  t.after(() => table.destroy());
  return table;
};
const place = (table, id, r, c, kind) => table.handle(id, { t: 'act', action: { type: 'place', r, c, kind } });

test('online: colours in join order, starts when full, each player controls only their colour', (t) => {
  const table = make(t, { mode: 'online', players: 2 });
  table.join('ann', 'Ann');
  let view = table.view('ann');
  assert.equal(view.board, null);
  assert.deepEqual(view.players.map((p) => [p.color, p.joined]), [['red', true], ['blue', false]]);
  assert.throws(() => table.handle('ann', { t: 'act', action: { type: 'place', r: 0, c: 0 } }), /not started/);
  table.join('bob', 'Bob');
  view = table.view('bob');
  assert.equal(view.board.phase, 'setup');
  assert.equal(view.board.turn, 0); // randInt is rigged to 0: red first
  assert.equal(view.you.seat, 1);
  assert.equal(view.you.canAct, false);
  assert.equal(table.view('ann').you.canAct, true);
  assert.throws(() => place(table, 'bob', 0, 0), /not your turn/);
  place(table, 'ann', 0, 0);
  assert.throws(() => place(table, 'ann', 0, 1), /not your turn/);
  place(table, 'bob', 0, 1);
  // A third person can watch but not play.
  table.join('eve', 'Eve');
  assert.equal(table.view('eve').you.seat, null);
  assert.throws(() => place(table, 'eve', 3, 3), /not your turn/);
  assert.throws(() => table.handle('zed', { t: 'act' }), RuleError);
  assert.throws(() => table.handle('ann', { t: 'nope' }), RuleError);
  assert.throws(() => table.handle('ann', null), RuleError);
});

test('online: a seat is released if its player leaves before the game starts', (t) => {
  const table = make(t, { mode: 'online', players: 3 });
  table.join('ann', 'Ann');
  table.join('bob', 'Bob');
  table.setConnected('ann', false);
  assert.deepEqual(table.view('bob').players.map((p) => p.joined), [false, true, false]);
  table.join('cat', 'Cat'); // takes red
  table.join('ann', 'Ann'); // back, takes blue: game starts
  const view = table.view('ann');
  assert.equal(view.board.phase, 'setup');
  assert.deepEqual(view.players.map((p) => p.name), ['Cat', 'Bob', 'Ann']);
  assert.deepEqual(view.board.breakers, [true, true, true]);
});

test('same device: one member plays every colour, red first, nobody else can act', (t) => {
  const table = make(t, { mode: 'local', players: 3 });
  table.join('me', 'Me');
  let view = table.view('me');
  assert.equal(view.mode, 'local');
  assert.equal(view.board.turn, 0);
  assert.deepEqual(view.players.map((p) => p.name), ['Red', 'Yellow', 'Blue']);
  assert.equal(view.you.canAct, true);
  place(table, 'me', 0, 0, 'square'); // red
  place(table, 'me', 0, 1, 'round'); // yellow
  place(table, 'me', 0, 2, 'square'); // blue
  view = table.view('me');
  assert.equal(view.board.turn, 2); // reverse order: blue again
  assert.equal(view.you.canAct, true);
  table.join('other', 'Other');
  assert.equal(table.view('other').you.canAct, false);
  assert.throws(() => place(table, 'other', 3, 3), /not your turn/);
});

test('the 90-second clock: setup timeout places a counter, play timeout skips the turn', async (t) => {
  const table = make(t, { mode: 'local', players: 2 });
  table.join('me', 'Me');
  assert.ok(table.view('me').board.timeLeft > 0);
  await sleep(90);
  let view = table.view('me');
  assert.equal(view.board.counters.length, 5); // 4 fixed round counters + 1 placed for red
  assert.equal(view.board.turn, 1);
  assert.ok(view.log.some((line) => line.includes('ran out of time')));
  place(table, 'me', 3, 3);
  place(table, 'me', 3, 4);
  place(table, 'me', 2, 3);
  view = table.view('me');
  assert.equal(view.board.phase, 'move');
  assert.equal(view.board.turn, 0);
  await sleep(90);
  view = table.view('me');
  assert.equal(view.board.turn, 1); // red was skipped
  assert.equal(view.board.walls.length, 0);
  // Moved but no wall yet: the wall is placed at random.
  const id = Object.keys(view.board.legal.moves).find((k) => view.board.legal.moves[k].length);
  const mv = view.board.legal.moves[id][0];
  table.handle('me', { t: 'act', action: { type: 'move', id, r: mv.r, c: mv.c } });
  await sleep(45); // the move does not restart the clock: about 30 ms of this turn had already gone
  view = table.view('me');
  assert.equal(view.board.walls.length, 1);
  assert.equal(view.board.turn, 0);
});

test('the clock pauses while nobody is there and restarts in full on return', async (t) => {
  const table = make(t, { mode: 'local', players: 2 });
  table.join('me', 'Me');
  table.setConnected('me', false);
  await sleep(90);
  assert.equal(table.view('me').board.counters.length, 4); // nothing happened
  assert.equal(table.view('me').board.timeLeft, null);
  table.join('me', 'Me');
  assert.ok(table.view('me').board.timeLeft > 40);
});

test('online: a player who is gone gets a short clock after their first timeout', async (t) => {
  const table = make(t, { mode: 'online', players: 2, turnMs: 80 });
  table.join('ann', 'Ann');
  table.join('bob', 'Bob');
  table.setConnected('ann', false);
  await sleep(110); // ann times out at full length; her counter is placed
  assert.equal(table.view('bob').board.turn, 1);
  place(table, 'bob', 3, 3);
  place(table, 'bob', 3, 4);
  await sleep(40); // ann's last placement: short clock this time
  assert.equal(table.view('bob').board.phase, 'move');
});

test('rematch after the game ends', (t) => {
  const table = make(t, { mode: 'local', players: 2 });
  table.join('me', 'Me');
  assert.throws(() => table.handle('me', { t: 'rematch' }), /still going/);
  table.game.phase = 'done';
  table.game.result = { reason: 'sealed', winners: [0], scores: [{ player: 0, total: 5, largest: 5, rank: 1 }, { player: 1, total: 3, largest: 3, rank: 2 }] };
  assert.equal(table.view('me').you.canRematch, true);
  table.join('other', 'Other');
  assert.throws(() => table.handle('other', { t: 'rematch' }), /Only players/);
  table.handle('me', { t: 'rematch' });
  const view = table.view('me');
  assert.equal(view.board.no, 2);
  assert.equal(view.board.phase, 'setup');
  assert.equal(view.board.walls.length, 0);
});
