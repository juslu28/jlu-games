// Partition — one game room.
//
// Wraps the rules engine with everything around it: who controls which colour,
// starting the game, the 90-second clock, and the view sent to each browser.
//
// Two modes, one rules engine:
//   online  each player joins from their own device and controls one colour.
//   local   one device plays every colour in turn (pass and play). The first
//           person to open the room owns it; nobody else can act.

import { randomInt } from 'node:crypto';
import { COLORS, RuleError, SIZE, act, legal, newGame, territory, timeout } from './engine.js';

const DEFAULTS = {
  mode: 'online',
  players: 2,
  turnMs: 90_000, // per placement in setup, per whole turn in play
  awayMs: 3_000, // an online player who is gone and already timed out once is moved along quickly
};
const LOG_LINES = 40;
const COLOR_NAMES = { red: 'Red', yellow: 'Yellow', blue: 'Blue' };

export class Table {
  constructor({ settings = {}, notify = () => {}, randInt = (n) => randomInt(n) } = {}) {
    this.cfg = { ...DEFAULTS, ...settings };
    this.cfg.mode = this.cfg.mode === 'local' ? 'local' : 'online';
    this.cfg.players = this.cfg.players === 3 ? 3 : 2;
    this.notify = notify;
    this.randInt = randInt;
    this.colors = COLORS[this.cfg.players];

    this.members = new Map(); // id -> { id, name, connected, away }
    this.seats = Array(this.cfg.players).fill(null); // online: colour index -> member id
    this.owner = null; // local: the member whose device plays every colour
    this.game = null;
    this.gameNo = 0;
    this.log = [];

    this.timer = null;
    this.timerKey = null;
    this.deadline = null;
  }

  get local() {
    return this.cfg.mode === 'local';
  }

  // ------------------------------------------------------------- people

  join(id, name) {
    let member = this.members.get(id);
    if (!member) {
      member = { id, name, connected: true, away: false };
      this.members.set(id, member);
    }
    member.name = name;
    member.connected = true;
    member.away = false;

    if (this.local) {
      if (this.owner === null) {
        this.owner = id;
        this.start();
        return;
      }
    } else if (!this.game && !this.seats.includes(id)) {
      // Colours are handed out in the order people arrive.
      const free = this.seats.indexOf(null);
      if (free >= 0) this.seats[free] = id;
      if (!this.seats.includes(null)) {
        this.start();
        return;
      }
    }
    this.arm();
    this.notify();
  }

  setConnected(id, connected) {
    const member = this.members.get(id);
    if (!member) return;
    member.connected = connected;
    if (connected) member.away = false;
    // Before the game starts, a seat only holds for someone who is actually here.
    if (!connected && !this.local && !this.game) {
      const seat = this.seats.indexOf(id);
      if (seat >= 0) this.seats[seat] = null;
    }
    this.arm();
    this.notify();
  }

  /** May this member act for the player whose turn it is? */
  canAct(id) {
    if (!this.game || this.game.phase === 'done') return false;
    return this.local ? id === this.owner : this.seats[this.game.turn] === id;
  }

  /** Handle a message from a member. Throws RuleError with a player-facing message. */
  handle(id, msg) {
    if (!this.members.has(id)) throw new RuleError('Join the game first');
    switch (msg && msg.t) {
      case 'act':
        if (!this.game) throw new RuleError('The game has not started');
        if (!this.canAct(id)) throw new RuleError('It is not your turn');
        act(this.game, msg.action);
        return this.afterChange();
      case 'rematch':
        if (!this.game || this.game.phase !== 'done') throw new RuleError('The game is still going');
        if (this.local ? id !== this.owner : !this.seats.includes(id)) throw new RuleError('Only players can start a new game');
        return this.start();
      default:
        throw new RuleError('Unknown request');
    }
  }

  // --------------------------------------------------------------- game

  start() {
    // Same device: red always goes first. Online: a random player does.
    const first = this.local ? 0 : this.randInt(this.cfg.players);
    this.game = newGame({ players: this.cfg.players, first });
    this.gameNo++;
    this.timerKey = null;
    this.say(`— Game ${this.gameNo}: ${this.label(first)} goes first —`);
    this.afterChange();
  }

  afterChange() {
    this.drainEvents();
    this.arm();
    this.notify();
  }

  /** (Re)start the clock whenever a new timed decision begins; pause it when nobody is here. */
  arm() {
    const game = this.game;
    const active = game && game.phase !== 'done';
    const present = this.local
      ? this.members.get(this.owner)?.connected
      : this.seats.some((id) => this.members.get(id)?.connected);
    if (!active || !present) {
      clearTimeout(this.timer);
      this.timer = null;
      this.timerKey = null;
      this.deadline = null;
      return;
    }
    const mover = this.local ? null : this.members.get(this.seats[game.turn]);
    const gone = !!mover && !mover.connected && mover.away;
    const key = `${this.gameNo}:${game.clock}:${gone}`;
    if (key === this.timerKey) return;
    this.timerKey = key;
    clearTimeout(this.timer);
    const ms = gone ? this.cfg.awayMs : this.cfg.turnMs;
    this.deadline = Date.now() + ms;
    this.timer = this.later(() => this.onTimeout(), ms);
  }

  onTimeout() {
    const game = this.game;
    if (!game || game.phase === 'done') return;
    const mover = this.local ? null : this.members.get(this.seats[game.turn]);
    if (mover && !mover.connected) mover.away = true;
    this.say(`${this.label(game.turn)} ran out of time.`);
    timeout(game, this.randInt);
    this.afterChange();
  }

  /** setTimeout whose callback can never throw into the event loop (that would end every game). */
  later(fn, ms) {
    const timer = setTimeout(() => {
      if (this.destroyed) return;
      try {
        fn();
      } catch (err) {
        console.error('partition timer failed', err);
      }
    }, ms);
    timer.unref?.();
    return timer;
  }

  destroy() {
    this.destroyed = true;
    clearTimeout(this.timer);
  }

  // ---------------------------------------------------------------- log

  /** What to call a player: their name online, their colour on a shared device. */
  label(player) {
    const color = COLOR_NAMES[this.colors[player]];
    if (this.local) return color;
    return this.members.get(this.seats[player])?.name ?? color;
  }

  say(text) {
    this.log.push(text);
    if (this.log.length > LOG_LINES) this.log.splice(0, this.log.length - LOG_LINES);
  }

  drainEvents() {
    for (const ev of this.game.events.splice(0)) {
      const who = ev.player === undefined ? '' : this.label(ev.player);
      if (ev.type === 'place') this.say(`${who} placed a ${ev.kind} counter${ev.auto ? ' (random, out of time)' : ''}.`);
      else if (ev.type === 'move') this.say(`${who} moved a ${ev.kind} counter${ev.broke ? ', breaking a wall' : ''}.`);
      else if (ev.type === 'wall') this.say(ev.auto ? `A wall was placed for ${who} at random.` : `${who} built a wall.`);
      else if (ev.type === 'skip' && ev.reason === 'blocked') this.say(`${who} cannot move and is skipped.`);
      else if (ev.type === 'skip') this.say(`${who}'s turn was skipped.`);
      else if (ev.type === 'end') this.say(this.resultLine());
    }
  }

  resultLine() {
    const { winners, scores, reason } = this.game.result;
    const names = winners.map((p) => this.label(p));
    const best = scores[winners[0]].total;
    const how = reason === 'stalemate' ? 'Nobody can move. ' : '';
    if (winners.length === 1) return `${how}${names[0]} wins with ${best} squares.`;
    return `${how}${names.join(' and ')} tie with ${best} squares each.`;
  }

  // --------------------------------------------------------------- view

  /** Everything a browser needs to draw the game. Nothing in Partition is secret. */
  view(viewerId) {
    const game = this.game;
    const players = this.colors.map((color, i) => {
      const member = this.local ? this.members.get(this.owner) : this.members.get(this.seats[i]);
      return {
        color,
        name: this.label(i),
        joined: this.local || this.seats[i] !== null,
        connected: member ? member.connected : false,
      };
    });
    const mySeat = this.local ? null : this.seats.indexOf(viewerId);

    let board = null;
    if (game) {
      const land = territory(game);
      board = {
        no: this.gameNo,
        size: SIZE,
        phase: game.phase,
        turn: game.turn,
        counters: game.counters.filter((k) => k.r !== null).map(({ id, owner, kind, r, c }) => ({ id, owner, kind, r, c })),
        unplaced: this.colors.map((_, p) => game.counters.filter((k) => k.owner === p && k.r === null).map((k) => k.kind)),
        walls: Object.entries(game.walls).map(([id, owner]) => ({ id, owner })),
        breakers: this.cfg.players === 3 ? [...game.breakers] : null,
        land: land.cells,
        totals: land.totals,
        last: game.last,
        legal: legal(game),
        timeLeft: this.deadline === null ? null : Math.max(0, this.deadline - Date.now()),
        result: game.result && { ...game.result, line: this.resultLine() },
      };
    }

    return {
      mode: this.cfg.mode,
      playerCount: this.cfg.players,
      turnMs: this.cfg.turnMs,
      players,
      board,
      you: {
        id: viewerId,
        seat: mySeat !== null && mySeat >= 0 ? mySeat : null,
        owner: this.local && viewerId === this.owner,
        canAct: this.canAct(viewerId),
        canRematch: !!game && game.phase === 'done' && (this.local ? viewerId === this.owner : this.seats.includes(viewerId)),
      },
      log: this.log.slice(-LOG_LINES),
    };
  }
}

export function createTable(options) {
  return new Table(options);
}
