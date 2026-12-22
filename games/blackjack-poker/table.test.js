import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { createTable } from './table.js';
import { RuleError } from './engine.js';

const FAST = { turnMs: 60, extraMs: 80, awayMs: 10, idleMs: 25, showdownMs: 30, foldMs: 20, resumeMs: 10 };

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

function setup(names, settings = {}, t) {
  const table = createTable({ settings: { buyIn: 20, ...FAST, ...settings }, randInt: seeded(7) });
  t.after(() => table.destroy());
  names.forEach((name, i) => {
    table.join(name, name);
    table.handle(name, { t: 'sit', seat: i });
  });
  return table;
}

/** Play the current round to the end with everyone checking and staying. */
function passRound(table) {
  const round = table.round;
  let guard = 0;
  while (round.phase !== 'done') {
    assert.ok(++guard < 200);
    const view = table.view('ann');
    const id = view.round.waiting[0];
    const legal = table.view(id).you.legal;
    const action = legal.phase === 'reveal' ? { type: 'reveal', index: 0 }
      : legal.phase === 'hit' ? { type: 'stay' }
      : { type: 'check' };
    table.handle(id, { t: 'act', action });
  }
}

test('sitting, buying in and starting', (t) => {
  const table = createTable({ settings: { buyIn: 20, ...FAST } });
  t.after(() => table.destroy());
  table.join('ann', 'Ann');
  table.join('bob', 'Bob');
  assert.throws(() => table.handle('ann', { t: 'start' }), RuleError);
  table.handle('ann', { t: 'sit', seat: 0 });
  assert.throws(() => table.handle('bob', { t: 'sit', seat: 0 }), /taken/);
  assert.throws(() => table.handle('bob', { t: 'sit', seat: 9 }), RuleError);
  assert.throws(() => table.handle('ann', { t: 'sit', seat: 1 }), /already/);
  assert.throws(() => table.handle('ann', { t: 'start' }), /at least 2/);
  table.handle('bob', { t: 'sit', seat: 3 });
  assert.equal(table.view('ann').round, null);
  table.handle('bob', { t: 'start' });
  const view = table.view('ann');
  assert.equal(view.round.phase, 'reveal');
  assert.equal(view.round.pot, 2);
  assert.equal(view.seats[0].chips, 19);
  assert.deepEqual(view.ledger.map((l) => [l.name, l.bought, l.net]), [['Ann', 20, -1], ['Bob', 20, -1]]);
});

test("a view never contains another player's face-down cards or the deck", (t) => {
  const table = setup(['ann', 'bob', 'cat'], {}, t);
  table.handle('ann', { t: 'start' });
  table.handle('bob', { t: 'act', action: { type: 'reveal', index: 1 } });
  let view = table.view('ann');
  assert.ok(!('deck' in view.round) || typeof view.round.deck === 'number');
  // Bob has chosen, but nothing is turned over until everyone has.
  assert.ok(view.seats[1].cards.every((c) => c.value === null));
  assert.equal(view.seats[1].revealed, true);
  assert.equal(table.view('bob').seats[1].pick, 1);
  assert.equal(view.seats[1].pick, undefined);
  assert.ok(!view.log.some((line) => line.includes('showed')));
  table.handle('ann', { t: 'act', action: { type: 'reveal', index: 0 } });
  table.handle('cat', { t: 'act', action: { type: 'reveal', index: 2 } });
  view = table.view('ann');
  const bob = view.seats[1];
  assert.deepEqual(bob.cards.map((c) => c.value === null), [true, false, true]);
  assert.equal(bob.total, null);
  const cat = view.seats[2];
  assert.deepEqual(cat.cards.map((c) => c.value === null), [true, true, false]);
  const mine = view.seats[0];
  assert.ok(mine.cards.every((c) => Number.isInteger(c.value)));
  assert.equal(mine.total, mine.cards.reduce((s, c) => s + c.value, 0));
  assert.ok(!JSON.stringify(view).includes('"hand"'));
  // A spectator sees only face-up cards.
  table.join('eve', 'Eve');
  const spy = table.view('eve');
  assert.equal(spy.seats.filter(Boolean).flatMap((s) => s.cards).filter((c) => c.value !== null).length, 3);
});

test('rounds keep coming, and the lead passes one seat clockwise', async (t) => {
  const table = setup(['ann', 'bob', 'cat'], {}, t);
  table.handle('ann', { t: 'start' });
  const leads = [];
  for (let i = 0; i < 4; i++) {
    leads.push(table.view('ann').seats.find((s) => s.first).seat);
    passRound(table);
    assert.ok(table.view('ann').nextIn !== null);
    await sleep(60);
    assert.equal(table.view('ann').round.no, i + 2);
  }
  const start = leads[0];
  assert.deepEqual(leads, [0, 1, 2, 3].map((k) => (start + k) % 3));
});

test('chips are conserved across rounds and the ledger nets to zero', async (t) => {
  const table = setup(['ann', 'bob', 'cat', 'dan'], {}, t);
  table.handle('ann', { t: 'start' });
  for (let i = 0; i < 5; i++) {
    passRound(table);
    const view = table.view('ann');
    assert.equal(view.seats.reduce((s, x) => s + (x ? x.chips : 0), 0), 80);
    assert.equal(view.ledger.reduce((s, l) => s + l.net, 0), 0);
    await sleep(60);
  }
});

test('running out of time: auto-reveal, then check or fold, then stay', async (t) => {
  const table = setup(['ann', 'bob'], { foldMs: 1000 }, t);
  table.handle('ann', { t: 'start' });
  await sleep(90);
  assert.equal(table.view('ann').round.phase, 'bet1');
  const first = table.view('ann').round.waiting[0];
  const second = first === 'ann' ? 'bob' : 'ann';
  table.handle(first, { t: 'act', action: { type: 'raise', to: 3 } });
  await sleep(90); // second times out facing a bet -> folds
  const view = table.view('ann');
  assert.equal(view.round.phase, 'done');
  assert.equal(view.round.result.type, 'fold');
  assert.equal(view.seats.find((s) => s.id === first).chips, 21);
  assert.ok(view.log.some((line) => line.includes('ran out of time')));
  assert.ok(second);
});

test('+15 seconds works once per round and only on your turn', async (t) => {
  const table = setup(['ann', 'bob'], {}, t);
  table.handle('ann', { t: 'start' });
  table.handle('ann', { t: 'act', action: { type: 'reveal', index: 0 } });
  assert.throws(() => table.handle('ann', { t: 'time' }), /not your turn/);
  assert.equal(table.view('bob').you.canExtend, true);
  table.handle('bob', { t: 'time' });
  assert.throws(() => table.handle('bob', { t: 'time' }), /already used/);
  await sleep(90); // past the normal clock, inside the extension
  assert.equal(table.view('ann').round.phase, 'reveal');
  await sleep(90);
  assert.equal(table.view('ann').round.phase, 'bet1');
});

test('busting out, rebuying and the game pausing when one player is left', async (t) => {
  const table = setup(['ann', 'bob'], { buyIn: 10 }, t);
  table.handle('ann', { t: 'start' });
  // Hand bob's chips to ann between rounds.
  passRound(table);
  table.players.get('ann').chips += table.players.get('bob').chips;
  table.players.get('bob').chips = 0;
  assert.equal(table.view('bob').you.canRebuy, true);
  assert.throws(() => table.handle('ann', { t: 'rebuy' }), /out of chips/);
  await sleep(80);
  assert.equal(table.view('ann').round.no, 1); // nobody to play against
  assert.equal(table.view('ann').nextIn, null);
  table.handle('bob', { t: 'rebuy' });
  await sleep(80);
  const view = table.view('ann');
  assert.equal(view.round.no, 2);
  assert.equal(view.ledger.find((l) => l.name === 'bob').bought, 20);
  // Mid-round the antes are in the pot, so stacks are short by exactly the pot.
  assert.equal(view.ledger.reduce((s, l) => s + l.net, 0), -view.round.pot);
});

test('standing up mid-round folds you and cashes you out when the round ends', async (t) => {
  const table = setup(['ann', 'bob', 'cat'], {}, t);
  table.handle('ann', { t: 'start' });
  table.handle('cat', { t: 'stand' });
  let view = table.view('ann');
  assert.equal(view.seats[2].folded, true);
  assert.equal(view.seats[2].leaving, true);
  assert.throws(() => table.handle('cat', { t: 'sit', seat: 4 }), /already/);
  passRound(table);
  view = table.view('ann');
  assert.equal(view.seats[2], null);
  const cat = view.ledger.find((l) => l.name === 'cat');
  assert.deepEqual([cat.seated, cat.cashedOut, cat.net], [false, 19, -1]);
  assert.equal(view.ledger.reduce((s, l) => s + l.net, 0), 0);
  // They can sit back down with a fresh buy-in and join the next round.
  table.handle('cat', { t: 'sit', seat: 4 });
  await sleep(80);
  assert.equal(table.view('cat').seats[4].inRound, true);
});

test('standing up heads-up ends the round and the game waits', async (t) => {
  const table = setup(['ann', 'bob'], {}, t);
  table.handle('ann', { t: 'start' });
  table.handle('bob', { t: 'stand' });
  const view = table.view('ann');
  assert.equal(view.round.result.type, 'fold');
  assert.equal(view.seats[0].chips, 21);
  assert.equal(view.seats[1], null);
  await sleep(80);
  assert.equal(table.view('ann').round.no, 1);
});

test('sitting out and pausing skip the deal', async (t) => {
  const table = setup(['ann', 'bob', 'cat'], {}, t);
  table.handle('ann', { t: 'start' });
  table.handle('cat', { t: 'sitout', value: true });
  passRound(table);
  await sleep(80);
  let view = table.view('ann');
  assert.equal(view.round.no, 2);
  assert.equal(view.seats[2].inRound, false);
  table.handle('ann', { t: 'pause', value: true });
  passRound(table);
  await sleep(80);
  assert.equal(table.view('ann').round.no, 2);
  table.handle('cat', { t: 'sitout', value: false });
  table.handle('bob', { t: 'pause', value: false });
  await sleep(80);
  view = table.view('ann');
  assert.equal(view.round.no, 3);
  assert.equal(view.seats[2].inRound, true);
});

test('a disconnected player is timed out, skipped next round, and dealt back in on return', async (t) => {
  const table = setup(['ann', 'bob', 'cat'], {}, t);
  table.handle('ann', { t: 'start' });
  table.setConnected('cat', false);
  table.handle('ann', { t: 'act', action: { type: 'reveal', index: 0 } });
  table.handle('bob', { t: 'act', action: { type: 'reveal', index: 0 } });
  await sleep(90); // cat's reveal times out
  assert.equal(table.players.get('cat').away, true);
  await passRoundSkipping(table, 'cat');
  await sleep(80);
  let view = table.view('ann');
  assert.equal(view.round.no, 2);
  assert.equal(view.seats[2].inRound, false);
  assert.equal(view.seats[2].sittingOut, true);
  table.join('cat', 'cat'); // reconnects
  passRound(table);
  await sleep(80);
  view = table.view('ann');
  assert.equal(view.seats[2].inRound, true);
});

/** Like passRound, but lets the away player's short clock act for them. */
async function passRoundSkipping(table, awayId) {
  const round = table.round;
  let guard = 0;
  while (round.phase !== 'done') {
    assert.ok(++guard < 400);
    const id = table.view('ann').round.waiting[0];
    if (id === awayId) {
      await sleep(15);
      continue;
    }
    const legal = table.view(id).you.legal;
    const action = legal.phase === 'hit' ? { type: 'stay' } : { type: 'check' };
    table.handle(id, { t: 'act', action });
  }
}

test('bad requests are rejected without breaking the table', (t) => {
  const table = setup(['ann', 'bob'], {}, t);
  assert.throws(() => table.handle('zed', { t: 'sit', seat: 2 }), RuleError);
  assert.throws(() => table.handle('ann', { t: 'nope' }), RuleError);
  assert.throws(() => table.handle('ann', null), RuleError);
  assert.throws(() => table.handle('ann', { t: 'act', action: { type: 'check' } }), /No round/);
  table.handle('ann', { t: 'start' });
  assert.throws(() => table.handle('ann', { t: 'act' }), RuleError);
  assert.throws(() => table.handle('ann', { t: 'act', action: { type: 'reveal', index: '__proto__' } }), RuleError);
  assert.throws(() => table.handle('ann', { t: 'start' }), /already running/);
  assert.throws(() => table.handle('ann', { t: 'rebuy' }), RuleError);
  assert.equal(table.view('ann').round.phase, 'reveal');
});

test('a connected player who lets the clock run out sits out until they act or say they are back', async (t) => {
  const table = setup(['ann', 'bob', 'cat'], { idleMs: 200 }, t);
  table.handle('ann', { t: 'start' });
  table.handle('ann', { t: 'act', action: { type: 'reveal', index: 0 } });
  table.handle('bob', { t: 'act', action: { type: 'reveal', index: 0 } });
  await sleep(80); // cat (still connected) times out on the reveal
  assert.equal(table.view('cat').you.sittingOut, true);
  await passRoundSkipping(table, 'cat'); // the short idle clock moves cat along
  await sleep(80);
  let view = table.view('ann');
  assert.equal(view.round.no, 2);
  assert.equal(view.seats[2].inRound, false);
  table.handle('cat', { t: 'sitout', value: false });
  passRound(table);
  await sleep(80);
  assert.equal(table.view('ann').seats[2].inRound, true);

  // Acting again in the same round cancels the sit-out.
  table.handle('ann', { t: 'act', action: { type: 'reveal', index: 0 } });
  table.handle('bob', { t: 'act', action: { type: 'reveal', index: 0 } });
  await sleep(80);
  assert.equal(table.view('cat').you.sittingOut, true);
  assert.equal(table.view('ann').round.phase, 'bet1');
  while (table.view('ann').round.waiting[0] !== 'cat') {
    table.handle(table.view('ann').round.waiting[0], { t: 'act', action: { type: 'check' } });
  }
  table.handle('cat', { t: 'act', action: { type: 'check' } });
  assert.equal(table.view('cat').you.sittingOut, false);
});

test('leaving and coming back does not shrink or reset a winning stack', (t) => {
  const table = setup(['ann', 'bob'], {}, t);
  table.players.get('ann').chips = 35; // pretend ann won 15 from bob
  table.players.get('bob').chips = 5;
  table.handle('ann', { t: 'stand' });
  table.handle('ann', { t: 'sit', seat: 3 });
  table.handle('bob', { t: 'stand' });
  table.handle('bob', { t: 'sit', seat: 1 });
  const view = table.view('ann');
  assert.equal(view.seats[3].chips, 35);
  assert.equal(view.seats[1].chips, 20);
  assert.equal(view.ledger.reduce((s, l) => s + l.net, 0), 0);
  assert.deepEqual(view.ledger.map((l) => l.net), [15, -15]);
});

test('a seat whose player stays disconnected is freed and their chips cashed out', async (t) => {
  const table = setup(['ann', 'bob', 'cat'], { offlineMs: 40 }, t);
  table.setConnected('cat', false);
  table.setConnected('bob', false);
  table.join('bob', 'bob'); // bob comes straight back
  await sleep(70);
  const view = table.view('ann');
  assert.equal(view.seats[2], null);
  assert.equal(view.seats[1].id, 'bob');
  const cat = view.ledger.find((l) => l.name === 'cat');
  assert.deepEqual([cat.seated, cat.cashedOut, cat.net], [false, 20, 0]);
  // If they do come back later, they sit down with what they left with.
  table.join('cat', 'cat');
  assert.equal(table.view('cat').you.sitWith, 20);
});

test('a busted player can buy back in while the next round is being played', async (t) => {
  const table = setup(['ann', 'bob', 'cat'], {}, t);
  table.handle('ann', { t: 'start' });
  passRound(table);
  table.players.get('ann').chips += table.players.get('cat').chips;
  table.players.get('cat').chips = 0;
  await sleep(80); // round 2 starts without cat
  assert.equal(table.view('ann').round.no, 2);
  assert.equal(table.view('cat').you.canRebuy, true);
  table.handle('cat', { t: 'rebuy' });
  assert.equal(table.view('cat').seats[2].chips, 20);
  passRound(table);
  await sleep(80);
  assert.equal(table.view('cat').seats[2].inRound, true);
});
