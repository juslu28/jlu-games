import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { createServer } from './index.js';

async function boot(t) {
  const app = createServer();
  app.server.listen(0);
  await once(app.server, 'listening');
  const { port } = app.server.address();
  const sockets = [];
  t.after(async () => {
    for (const ws of sockets) ws.terminate();
    app.wss.close();
    app.server.close();
  });
  const base = `http://localhost:${port}`;

  /** Open a socket whose messages can be awaited one at a time. */
  async function client() {
    const ws = new WebSocket(`ws://localhost:${port}/ws`);
    sockets.push(ws);
    const inbox = [];
    const waiters = [];
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      const waiter = waiters.findIndex((w) => w.match(msg));
      if (waiter >= 0) waiters.splice(waiter, 1)[0].resolve(msg);
      else inbox.push(msg);
    });
    await once(ws, 'open');
    return {
      ws,
      send: (msg) => ws.send(JSON.stringify(msg)),
      /** Next message satisfying `match` (checks ones already received first). */
      next(match = () => true) {
        const i = inbox.findIndex(match);
        if (i >= 0) return Promise.resolve(inbox.splice(i, 1)[0]);
        return new Promise((resolve) => waiters.push({ match, resolve }));
      },
      drain: () => inbox.splice(0),
    };
  }
  return { app, base, client };
}

const post = (url, body) => fetch(url, { method: 'POST', body: JSON.stringify(body) });

test('pages, health check and safe file serving', async (t) => {
  const { base } = await boot(t);
  assert.equal((await fetch(`${base}/health`)).status, 200);
  for (const bad of ['/../package.json', '/%2e%2e/package.json', '/blackjack-poker/../../package.json',
    '/blackjack-poker/..%2f..%2fpackage.json', '/.gitignore', '/blackjack-poker/%00']) {
    const res = await fetch(`${base}${bad}`);
    assert.ok(res.status === 404 || res.status === 400, `${bad} -> ${res.status}`);
    assert.ok(!(await res.text()).includes('"dependencies"'));
  }
  assert.equal((await fetch(`${base}/api/rooms/ZZZZ`)).status, 404);
  assert.equal((await post(`${base}/api/rooms`, { game: 'nope' })).status, 400);
  assert.equal((await fetch(`${base}/api/rooms`, { method: 'POST', body: '{' })).status, 400);
});

test('two players create a table, join, sit and start; hidden cards stay hidden', async (t) => {
  const { base, client } = await boot(t);
  const created = await (await post(`${base}/api/rooms`, { game: 'blackjack-poker', settings: { buyIn: 40 } })).json();
  assert.match(created.code, /^[A-Z]{4}$/);
  assert.equal((await (await fetch(`${base}/api/rooms/${created.code.toLowerCase()}`)).json()).game, 'blackjack-poker');

  const ann = await client();
  ann.send({ t: 'sit', seat: 0 });
  assert.match((await ann.next((m) => m.t === 'error')).message, /Join/);
  ann.send({ t: 'join', code: 'QQQQ', token: 'token-ann-123', name: 'Ann' });
  assert.equal((await ann.next((m) => m.t === 'error')).fatal, true);
  ann.send({ t: 'join', code: created.code, token: 'token-ann-123', name: '   ' });
  assert.equal((await ann.next((m) => m.t === 'error')).needName, true);
  ann.send({ t: 'join', code: created.code, token: 'token-ann-123', name: '  Ann <b>  ' });
  const joined = await ann.next((m) => m.t === 'joined');
  let state = await ann.next((m) => m.t === 'state');
  assert.equal(state.you.name, 'Ann <b>');
  assert.equal(state.settings.buyIn, 40);

  const bob = await client();
  bob.send({ t: 'join', code: created.code.toLowerCase(), token: 'token-bob-456', name: 'Bob' });
  const bobJoined = await bob.next((m) => m.t === 'joined');
  assert.notEqual(bobJoined.you, joined.you);

  ann.send({ t: 'sit', seat: 0 });
  bob.send({ t: 'sit', seat: 2 });
  await bob.next((m) => m.t === 'state' && m.seats[2]);
  bob.send({ t: 'start' });
  state = await ann.next((m) => m.t === 'state' && m.round);
  const bobState = await bob.next((m) => m.t === 'state' && m.round);
  assert.equal(state.round.phase, 'reveal');
  assert.ok(state.seats[0].cards.every((c) => c.value !== null));
  assert.ok(state.seats[2].cards.every((c) => c.value === null));
  assert.ok(bobState.seats[0].cards.every((c) => c.value === null));
  // Nothing ever sent to a client mentions private tokens.
  assert.ok(!JSON.stringify([state, bobState]).includes('token-'));

  // An illegal move gets an error for that player only.
  ann.send({ t: 'act', action: { type: 'check' } });
  assert.match((await ann.next((m) => m.t === 'error')).message, /reveal/);

  // Reconnecting with the same token resumes the same seat and hand.
  const before = state.seats[0].cards.map((c) => c.value);
  ann.ws.close();
  await bob.next((m) => m.t === 'state' && m.seats[0]?.connected === false);
  const ann2 = await client();
  ann2.send({ t: 'join', code: created.code, token: 'token-ann-123', name: 'Ann' });
  assert.equal((await ann2.next((m) => m.t === 'joined')).you, joined.you);
  state = await ann2.next((m) => m.t === 'state');
  assert.equal(state.you.seat, 0);
  assert.deepEqual(state.seats[0].cards.map((c) => c.value), before);
});

test('malformed messages never take the server down', async (t) => {
  const { base, client } = await boot(t);
  const created = await (await post(`${base}/api/rooms`, { game: 'blackjack-poker' })).json();
  const bad = await client();
  const frames = [
    '{"t":"join","code":{"toString":1},"token":"aaaaaaaaaaaa","name":"x"}',
    '{"t":"join","code":[{"valueOf":0,"toString":0}],"token":"aaaaaaaaaaaa","name":"x"}',
    `{"t":"join","code":"${created.code}","token":{"length":20},"name":"x"}`,
    `{"t":"join","code":"${created.code}","token":"aaaaaaaaaaaa","name":{"toString":1}}`,
    'null', '[]', '"join"', '{"t":{"toString":1}}', '{"__proto__":{"t":"join"}}', 'not json',
  ];
  for (const frame of frames) bad.ws.send(frame);
  bad.send({ t: 'join', code: created.code, token: 'token-bad-1234', name: 'Mallory' });
  await bad.next((m) => m.t === 'joined');
  for (const msg of [
    { t: 'sit', seat: { valueOf: 1 } }, { t: 'sit', seat: 1e99 }, { t: 'sit', seat: '0' }, { t: 'act', action: 7 },
    { t: 'act', action: { type: { toString: 1 } } }, { t: 'sitout', value: {} }, { t: 'constructor' }, { t: '__proto__' },
  ]) bad.send(msg);
  bad.send({ t: 'ping' });
  await bad.next((m) => m.t === 'pong');
  assert.equal((await fetch(`${base}/health`)).status, 200);
  assert.equal((await post(`${base}/api/rooms`, { game: { toString: 1 } })).status, 400);
  assert.equal((await fetch(`${base}/api/rooms/${created.code}`)).status, 200);
});
