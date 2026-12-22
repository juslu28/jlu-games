// One small server for every game: serves the pages, creates rooms, and relays
// moves over WebSockets. All game state lives in memory, so a restart (or the
// host putting an idle server to sleep) ends any games in progress.

import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { randomInt } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { games } from '../games/index.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAX_ROOMS = 300;
const MAX_PEOPLE_PER_ROOM = 24;
const EMPTY_ROOM_TTL = 3 * 60 * 60 * 1000;
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ'; // no I or O
const CODE_LENGTH = 4;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
};

export function createServer() {
  /** code -> { code, game, table, sockets: Map<ws, playerId>, ids: Map<token, playerId>, emptySince } */
  const rooms = new Map();

  // ------------------------------------------------------------- rooms

  function newCode() {
    for (;;) {
      let code = '';
      for (let i = 0; i < CODE_LENGTH; i++) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
      if (!rooms.has(code)) return code;
    }
  }

  function createRoom(gameId, rawSettings) {
    const game = games[gameId];
    if (!game) throw new HttpError(400, 'Unknown game');
    if (rooms.size >= MAX_ROOMS) throw new HttpError(503, 'Too many tables are open right now');
    const code = newCode();
    const room = { code, game: gameId, sockets: new Map(), ids: new Map(), emptySince: Date.now(), nextId: 1 };
    room.table = game.createTable({ settings: game.cleanSettings(rawSettings), notify: () => broadcast(room) });
    rooms.set(code, room);
    return room;
  }

  function broadcast(room) {
    for (const [ws, playerId] of room.sockets) {
      // One bad view must never stop the others, or take the server down from a timer.
      try {
        send(ws, { t: 'state', code: room.code, game: room.game, ...room.table.view(playerId) });
      } catch (err) {
        console.error('broadcast failed', err);
      }
    }
  }

  function send(ws, message) {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(message));
  }

  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [code, room] of rooms) {
      if (room.sockets.size === 0 && now - room.emptySince > EMPTY_ROOM_TTL) {
        room.table.destroy();
        rooms.delete(code);
      }
    }
  }, 10 * 60 * 1000);
  sweep.unref();

  // -------------------------------------------------------------- http

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname === '/health') return json(res, 200, { ok: true });
      if (url.pathname === '/api/rooms' && req.method === 'POST') {
        const body = await readJson(req);
        const room = createRoom(typeof body.game === 'string' ? body.game : '', body.settings);
        return json(res, 201, { code: room.code, game: room.game });
      }
      const lookup = url.pathname.match(/^\/api\/rooms\/([A-Za-z]{1,8})$/);
      if (lookup && req.method === 'GET') {
        const room = rooms.get(lookup[1].toUpperCase());
        if (!room) throw new HttpError(404, 'No table with that code');
        return json(res, 200, { code: room.code, game: room.game });
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
      return await serveFile(url.pathname, req, res);
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      if (status === 500) console.error(err);
      json(res, status, { error: err instanceof HttpError ? err.message : 'Something went wrong' });
    }
  });

  /** "/" and other top-level files come from public/; "/<game>/..." from games/<game>/public/. */
  async function serveFile(pathname, req, res) {
    let decoded;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      throw new HttpError(400, 'Bad path');
    }
    const parts = decoded.split('/').filter(Boolean);
    if (parts.some((part) => part.startsWith('.') || part.includes('\\') || part.includes('\0'))) {
      throw new HttpError(404, 'Not found');
    }
    let base = path.join(ROOT, 'public');
    if (parts.length && Object.hasOwn(games, parts[0])) {
      if (parts.length === 1 && !pathname.endsWith('/')) {
        // Relative links in the game page need the trailing slash.
        const query = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
        res.writeHead(302, { Location: `/${parts[0]}/${query}` });
        return res.end();
      }
      base = path.join(ROOT, 'games', parts.shift(), 'public');
    }
    if (!parts.length || pathname.endsWith('/')) parts.push('index.html');
    const file = path.join(base, ...parts);
    if (!file.startsWith(base + path.sep)) throw new HttpError(404, 'Not found');
    let data;
    try {
      data = await readFile(file);
    } catch {
      throw new HttpError(404, 'Not found');
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(req.method === 'HEAD' ? undefined : data);
  }

  // --------------------------------------------------------- websockets

  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 4096 });

  wss.on('connection', (ws) => {
    let room = null;
    let playerId = null;
    let recent = 0; // messages in the current second
    ws.isAlive = true;
    ws.on('pong', () => {
      ws.isAlive = true;
    });
    const meter = setInterval(() => {
      recent = 0;
    }, 1000);

    const onMessage = (raw) => {
      if (++recent > 40) return ws.close(1008, 'Too many messages');
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return send(ws, { t: 'error', message: 'Bad message' });
      }
      if (!msg || typeof msg !== 'object') return;
      if (msg.t === 'ping') return send(ws, { t: 'pong' });

      if (msg.t === 'join') {
        if (room) return;
        const found = rooms.get(typeof msg.code === 'string' ? msg.code.toUpperCase() : '');
        if (!found) return send(ws, { t: 'error', fatal: true, message: 'That table no longer exists.' });
        const token = typeof msg.token === 'string' ? msg.token : '';
        if (token.length < 8 || token.length > 80) return send(ws, { t: 'error', fatal: true, message: 'Bad session' });
        const name = cleanName(msg.name);
        if (!name) return send(ws, { t: 'error', needName: true, message: 'Enter a name to join.' });
        if (!found.ids.has(token)) {
          if (found.ids.size >= MAX_PEOPLE_PER_ROOM) {
            return send(ws, { t: 'error', fatal: true, message: 'This table is full.' });
          }
          // The token stays private; everyone else only ever sees this public id.
          found.ids.set(token, `p${found.nextId++}`);
        }
        room = found;
        playerId = room.ids.get(token);
        room.sockets.set(ws, playerId);
        room.emptySince = null;
        send(ws, { t: 'joined', you: playerId, code: room.code, game: room.game });
        room.table.join(playerId, name); // notifies everyone, including this socket
        return;
      }

      if (!room) return send(ws, { t: 'error', message: 'Join a table first' });
      try {
        room.table.handle(playerId, msg);
      } catch (err) {
        if (isRuleError(err)) {
          send(ws, { t: 'error', message: err.message });
        } else {
          console.error(err);
          send(ws, { t: 'error', message: 'Something went wrong' });
        }
      }
    };

    // Nothing a client sends may throw out of here: an uncaught error would end every game.
    ws.on('message', (raw) => {
      try {
        onMessage(raw);
      } catch (err) {
        console.error('message failed', err);
        send(ws, { t: 'error', message: 'Something went wrong' });
      }
    });

    ws.on('close', () => {
      clearInterval(meter);
      if (!room) return;
      room.sockets.delete(ws);
      if (room.sockets.size === 0) room.emptySince = Date.now();
      try {
        // Only mark them disconnected when their last tab closes.
        if (![...room.sockets.values()].includes(playerId)) room.table.setConnected(playerId, false);
      } catch (err) {
        console.error('disconnect failed', err);
      }
    });
    ws.on('error', () => {});
  });

  // Drop connections that stopped answering (phone asleep, network gone).
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.isAlive) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
  }, 25_000);
  heartbeat.unref();

  server.on('close', () => {
    clearInterval(sweep);
    clearInterval(heartbeat);
    for (const room of rooms.values()) room.table.destroy();
  });

  return { server, wss, rooms };
}

// ------------------------------------------------------------- helpers

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const isRuleError = (err) => err?.constructor?.name === 'RuleError';

function cleanName(raw) {
  if (typeof raw !== 'string') return '';
  // Printable characters only, single spaces, at most 14 characters.
  return raw.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202f\ufeff]/g, '').replace(/\s+/g, ' ').trim().slice(0, 14);
}

function json(res, status, body) {
  if (res.headersSent) return res.end();
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 4096) {
        reject(new HttpError(413, 'Request too large'));
        req.destroy();
      } else {
        chunks.push(chunk);
      }
    });
    req.on('end', () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
        resolve(body && typeof body === 'object' ? body : {});
      } catch {
        reject(new HttpError(400, 'Bad JSON'));
      }
    });
    req.on('error', reject);
  });
}

// Start listening when run directly (npm start); tests import createServer instead.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT) || 3000;
  createServer().server.listen(port, () => {
    console.log(`jlu-games listening on http://localhost:${port}`);
  });
}
