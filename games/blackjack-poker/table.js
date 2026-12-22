// Blackjack Poker — one table (room).
//
// Owns everything around the rules engine: seats, buy-ins and rebuys, dealing
// round after round, turn timers, and the per-player view that keeps other
// players' face-down cards secret.

import { randomInt } from 'node:crypto';
import {
  HAND_SIZE,
  MAX_PLAYERS,
  RuleError,
  act,
  autoAction,
  forceFold,
  handTotal,
  legalActions,
  newRound,
  pending,
  potTotal,
  visibleHand,
} from './engine.js';

export const SEATS = MAX_PLAYERS;
export const BUY_IN_MIN = 10;
export const BUY_IN_MAX = 1000;

const DEFAULTS = {
  buyIn: 50,
  ante: 1,
  turnMs: 30_000, // time to act
  extraMs: 15_000, // "+15s", once per player per round
  awayMs: 1_500, // a disconnected player who already timed out is moved along quickly
  idleMs: 8_000, // a connected player who already timed out this round gets a short clock
  offlineMs: 3 * 60_000, // a seat whose player stays disconnected this long is freed
  showdownMs: 9_000, // pause on the result before the next deal
  foldMs: 4_500, // shorter pause when the round ended by folds
  resumeMs: 3_000, // pause before dealing once enough players are ready again
};
const LOG_LINES = 60;

const cardName = (value) => (value < 0 ? `−${-value}` : String(value));
const chipWord = (n) => (n === 1 ? '1 chip' : `${n} chips`);

function listNames(names) {
  if (names.length <= 1) return names.join('');
  return `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

export class Table {
  /**
   * @param settings  { buyIn } from the room creator, plus timing overrides for tests
   * @param notify    called with no arguments whenever any player's view may have changed
   */
  constructor({ settings = {}, notify = () => {}, randInt = (n) => randomInt(n) } = {}) {
    const buyIn = Number.isInteger(settings.buyIn) ? settings.buyIn : DEFAULTS.buyIn;
    this.cfg = { ...DEFAULTS, ...settings, buyIn: Math.min(BUY_IN_MAX, Math.max(BUY_IN_MIN, buyIn)) };
    this.notify = notify;
    this.randInt = randInt;

    this.players = new Map(); // id -> player record (kept after they stand, for the ledger)
    this.seats = Array(SEATS).fill(null); // seat index -> player id; seats run clockwise
    this.round = null; // engine state of the current or most recent round
    this.roundNo = 0;
    this.roundClosed = true;
    this.roundEndedAt = 0;
    this.roundFirstSeat = null;
    this.firstSeat = null; // seat that should lead the next round
    this.running = false;
    this.paused = false;
    this.log = [];

    this.turnTimer = null;
    this.timerKey = null;
    this.deadline = null;
    this.nextTimer = null;
    this.nextAt = null;
  }

  // ------------------------------------------------------------ people

  join(id, name) {
    let pl = this.players.get(id);
    if (!pl) {
      pl = {
        id,
        name,
        seat: null,
        chips: 0,
        bought: 0, // total chips bought in
        cashedOut: 0, // total chips taken off the table
        connected: true,
        away: false, // timed out while disconnected; skipped until they return
        idle: false, // timed out while connected; sits out until they act or say they are back
        lastStack: 0, // what they left the table with, so they cannot return with less
        goneTimer: null, // frees their seat if they stay disconnected
        sittingOut: false,
        leaving: false, // stood up mid-round; unseated when the round ends
        usedExtra: false,
      };
      this.players.set(id, pl);
    }
    pl.name = name;
    pl.connected = true;
    pl.away = false;
    clearTimeout(pl.goneTimer);
    this.arm(); // back in time for their own turn: give them a full clock
    this.kick();
  }

  setConnected(id, connected) {
    const pl = this.players.get(id);
    if (!pl) return;
    pl.connected = connected;
    if (connected) pl.away = false;
    clearTimeout(pl.goneTimer);
    if (!connected) pl.goneTimer = this.later(() => this.freeSeatIfGone(pl), this.cfg.offlineMs);
    this.arm(); // a now-absent pending player may be on the short timer
    this.kick();
  }

  /**
   * Someone who lost their connection for good (new phone, cleared browser data)
   * must not hold a seat forever. Their chips are cashed out to the ledger.
   */
  freeSeatIfGone(pl) {
    if (pl.connected || pl.seat === null) return;
    if (this.inActiveRound(pl.id)) {
      // The turn clock is already folding them; check again once the round is over.
      pl.goneTimer = this.later(() => this.freeSeatIfGone(pl), 15_000);
      return;
    }
    this.unseat(pl);
    this.kick();
  }

  /** setTimeout whose callback can never throw into the event loop (that would end every game). */
  later(fn, ms) {
    const timer = setTimeout(() => {
      if (this.destroyed) return;
      try {
        fn();
      } catch (err) {
        console.error('table timer failed', err);
      }
    }, ms);
    timer.unref?.(); // a table's clocks alone should not keep the server process running
    return timer;
  }

  /** Handle a message from a player. Throws RuleError with a player-facing message. */
  handle(id, msg) {
    const pl = this.players.get(id);
    if (!pl) throw new RuleError('Join the table first');
    switch (msg && msg.t) {
      case 'sit': return this.sit(pl, msg.seat);
      case 'stand': return this.stand(pl);
      case 'rebuy': return this.rebuy(pl);
      case 'sitout': return this.setSittingOut(pl, !!msg.value);
      case 'start': return this.start(pl);
      case 'pause': return this.setPaused(pl, !!msg.value);
      case 'act': return this.play(pl, msg.action);
      case 'time': return this.addTime(pl);
      default: throw new RuleError('Unknown request');
    }
  }

  sit(pl, seat) {
    if (pl.seat !== null) throw new RuleError('You already have a seat');
    if (!Number.isInteger(seat) || seat < 0 || seat >= SEATS) throw new RuleError('No such seat');
    if (this.seats[seat] !== null) throw new RuleError('That seat is taken');
    this.seats[seat] = pl.id;
    pl.seat = seat;
    // Coming back means bringing back at least what you left with.
    pl.chips = Math.max(this.cfg.buyIn, pl.lastStack);
    pl.bought += pl.chips;
    pl.sittingOut = false;
    pl.idle = false;
    pl.leaving = false;
    this.say(`${pl.name} sat down with ${chipWord(pl.chips)}.`);
    this.kick();
  }

  stand(pl) {
    if (pl.seat === null) throw new RuleError('You are not seated');
    if (this.inActiveRound(pl.id)) {
      pl.leaving = true;
      forceFold(this.round, pl.id);
      this.afterChange(); // unseats them if that ended the round
    } else {
      this.unseat(pl);
      this.kick();
    }
  }

  unseat(pl) {
    this.say(`${pl.name} left the table with ${chipWord(pl.chips)}.`);
    pl.cashedOut += pl.chips;
    pl.lastStack = pl.chips;
    pl.chips = 0;
    this.seats[pl.seat] = null;
    pl.seat = null;
    pl.leaving = false;
    pl.sittingOut = false;
  }

  rebuy(pl) {
    if (pl.seat === null) throw new RuleError('Take a seat first');
    if (pl.leaving) throw new RuleError('You are leaving the table');
    if (this.inActiveRound(pl.id)) throw new RuleError('Wait for the round to finish');
    if (pl.chips > 0) throw new RuleError('You can buy in again once you are out of chips');
    pl.chips = this.cfg.buyIn;
    pl.bought += this.cfg.buyIn;
    this.say(`${pl.name} bought in again for ${chipWord(pl.chips)}.`);
    this.kick();
  }

  setSittingOut(pl, value) {
    if (pl.seat === null) throw new RuleError('Take a seat first');
    pl.sittingOut = value;
    pl.idle = false;
    this.arm();
    this.kick();
  }

  // -------------------------------------------------------------- dealing

  inActiveRound(id) {
    return !!this.round && this.round.phase !== 'done' && this.round.players.some((p) => p.id === id);
  }

  roundActive() {
    return !!this.round && this.round.phase !== 'done';
  }

  /** Seats (clockwise) of the players who would be dealt into a new round. */
  readySeats() {
    const seats = [];
    for (let seat = 0; seat < SEATS; seat++) {
      const pl = this.players.get(this.seats[seat]);
      if (pl && pl.chips > 0 && !pl.sittingOut && !pl.away && !pl.leaving) seats.push(seat);
    }
    return seats;
  }

  start(pl) {
    if (pl.seat === null) throw new RuleError('Take a seat first');
    if (this.running && !this.paused) throw new RuleError('The game is already running');
    if (this.readySeats().length < 2) throw new RuleError('Need at least 2 players with chips');
    this.running = true;
    this.paused = false;
    if (this.roundActive()) return this.notify();
    this.clearNext();
    this.startRound();
  }

  setPaused(pl, value) {
    if (pl.seat === null) throw new RuleError('Take a seat first');
    if (!this.running) throw new RuleError('The game has not started');
    this.paused = value;
    this.say(value ? `${pl.name} paused dealing.` : `${pl.name} resumed dealing.`);
    if (value) this.clearNext();
    this.kick();
  }

  startRound() {
    this.clearNext();
    const ready = this.readySeats();
    if (!this.running || this.paused || this.roundActive() || ready.length < 2) return this.notify();

    // First round: random leader. After that the lead passes one seat clockwise.
    let first;
    if (this.firstSeat === null) {
      first = ready[this.randInt(ready.length)];
    } else {
      first = ready.find((seat) => seat >= this.firstSeat) ?? ready[0];
    }
    const at = ready.indexOf(first);
    const order = [...ready.slice(at), ...ready.slice(0, at)];

    this.round = newRound({
      players: order.map((seat) => {
        const pl = this.players.get(this.seats[seat]);
        return { id: pl.id, chips: pl.chips };
      }),
      randInt: this.randInt,
      ante: this.cfg.ante,
    });
    this.roundNo++;
    this.roundClosed = false;
    this.roundFirstSeat = first;
    this.timerKey = null;
    for (const pl of this.players.values()) pl.usedExtra = false;
    this.afterChange();
  }

  /** Deal the next round after `delay` ms, if the game is running and enough players are ready. */
  scheduleNext(delay) {
    if (!this.running || this.paused || this.roundActive() || this.nextTimer) return;
    if (this.readySeats().length < 2) return;
    // Never cut the previous result short.
    const showFor = this.round?.result?.type === 'fold' ? this.cfg.foldMs : this.cfg.showdownMs;
    const wait = Math.max(delay, this.roundEndedAt + showFor - Date.now());
    this.nextAt = Date.now() + wait;
    this.nextTimer = this.later(() => {
      this.nextTimer = null;
      this.nextAt = null;
      this.startRound();
    }, wait);
  }

  clearNext() {
    clearTimeout(this.nextTimer);
    this.nextTimer = null;
    this.nextAt = null;
  }

  /** Something outside a round changed (seat, rebuy, connection): maybe deal, then tell everyone. */
  kick() {
    if (this.nextTimer && this.readySeats().length < 2) this.clearNext();
    this.scheduleNext(this.cfg.resumeMs);
    this.notify();
  }

  // ---------------------------------------------------------------- moves

  play(pl, action) {
    if (!this.roundActive()) throw new RuleError('No round in progress');
    act(this.round, pl.id, action);
    if (pl.idle) {
      // They are clearly back.
      pl.idle = false;
      pl.sittingOut = false;
    }
    this.afterChange();
  }

  addTime(pl) {
    if (!this.roundActive() || !pending(this.round).includes(pl.id)) throw new RuleError('It is not your turn');
    if (pl.usedExtra) throw new RuleError('You already used your extra time this round');
    if (this.deadline === null) return;
    pl.usedExtra = true;
    this.deadline += this.cfg.extraMs;
    clearTimeout(this.turnTimer);
    this.turnTimer = this.later(() => this.onTimeout(), Math.max(0, this.deadline - Date.now()));
    this.say(`${pl.name} took 15 more seconds.`);
    this.notify();
  }

  /** After every engine change: log it, sync stacks, close the round if it ended, reset the clock. */
  afterChange() {
    const round = this.round;
    this.drainEvents();
    for (const p of round.players) this.players.get(p.id).chips = p.chips;
    if (round.phase === 'done' && !this.roundClosed) this.closeRound();
    this.arm();
    this.notify();
  }

  closeRound() {
    this.roundClosed = true;
    this.roundEndedAt = Date.now();
    this.firstSeat = (this.roundFirstSeat + 1) % SEATS;
    for (const line of this.resultLines()) this.say(line);
    for (const pl of this.players.values()) {
      if (pl.leaving) this.unseat(pl);
    }
    this.scheduleNext(0);
  }

  /** (Re)start the turn clock if the player(s) we are waiting on changed. */
  arm() {
    const waiting = this.roundActive() ? pending(this.round) : [];
    if (!waiting.length) {
      clearTimeout(this.turnTimer);
      this.turnTimer = null;
      this.timerKey = null;
      this.deadline = null;
      return;
    }
    // Players who already let the clock run out this round do not hold everyone up again.
    const absent = waiting.map((id) => this.players.get(id));
    const pace = absent.every((pl) => pl.away && !pl.connected) ? 'away'
      : absent.every((pl) => pl.idle || (pl.away && !pl.connected)) ? 'idle' : 'full';
    // During the reveal everyone shares one clock; otherwise each move gets a fresh one.
    const step = this.round.phase === 'reveal' ? 'reveal' : this.round.seq;
    const key = `${this.roundNo}:${step}:${pace}`;
    if (key === this.timerKey) return;
    this.timerKey = key;
    clearTimeout(this.turnTimer);
    const ms = { away: this.cfg.awayMs, idle: this.cfg.idleMs, full: this.cfg.turnMs }[pace];
    this.deadline = Date.now() + ms;
    this.turnTimer = this.later(() => this.onTimeout(), ms);
  }

  onTimeout() {
    if (!this.roundActive()) return;
    for (const id of pending(this.round)) {
      const pl = this.players.get(id);
      const action = autoAction(this.round, id);
      if (!action) continue;
      if (!pl.connected) {
        pl.away = true;
      } else {
        pl.idle = true;
        pl.sittingOut = true; // from the next round, until they act or tap "Deal me in"
      }
      act(this.round, id, action);
      this.say(`${pl.name} ran out of time.`);
    }
    this.afterChange();
  }

  destroy() {
    this.destroyed = true;
    clearTimeout(this.turnTimer);
    clearTimeout(this.nextTimer);
    for (const pl of this.players.values()) clearTimeout(pl.goneTimer);
  }

  // ------------------------------------------------------------------ log

  say(text) {
    this.log.push(text);
    if (this.log.length > LOG_LINES) this.log.splice(0, this.log.length - LOG_LINES);
  }

  nameOf(id) {
    return this.players.get(id)?.name ?? 'Someone';
  }

  drainEvents() {
    const events = this.round.events.splice(0);
    for (const ev of events) {
      const who = ev.id ? this.nameOf(ev.id) : '';
      switch (ev.type) {
        case 'deal': this.say(`— Round ${this.roundNo}: the limit is ${ev.limit} —`); break;
        case 'reveal': this.say(`${who} showed a ${cardName(ev.value)}.`); break;
        case 'fold': this.say(`${who} folded.`); break;
        case 'check': this.say(`${who} checked.`); break;
        case 'call': this.say(`${who} called ${ev.amount}${ev.allIn ? ' (all in)' : ''}.`); break;
        case 'bet': this.say(`${who} bet ${ev.to}${ev.allIn ? ' (all in)' : ''}.`); break;
        case 'raise': this.say(`${who} raised to ${ev.to}${ev.allIn ? ' (all in)' : ''}.`); break;
        case 'refund': this.say(`${chipWord(ev.amount)} went back to ${who} (nobody could match it).`); break;
        case 'hit': this.say(`${who} hit and drew a ${cardName(ev.value)}.`); break;
        case 'stay': this.say(`${who} stayed.`); break;
        default: break;
      }
    }
  }

  /** Plain-language summary of how the round ended. */
  resultLines() {
    const result = this.round.result;
    if (!result) return [];
    if (result.type === 'fold') {
      return [`${this.nameOf(result.winner)} won ${chipWord(result.pot)} — everyone else folded.`];
    }
    return result.pots.map((pot, i) => {
      const label = result.pots.length === 1 ? 'the pot' : i === 0 ? 'the main pot' : `side pot ${i}`;
      const names = listNames(pot.winners.map((id) => this.nameOf(id)));
      const amount = chipWord(pot.amount);
      if (pot.eligible.length === 1) return `${names} took ${label} (${amount}) unopposed.`;
      if (pot.allBust) return `Everyone went over ${result.limit}: ${names} split ${label} (${amount}).`;
      const hand = result.hands[pot.winners[0]];
      if (pot.winners.length > 1) {
        return `${names} tied on ${hand.total} with ${hand.cards} cards each and split ${label} (${amount}).`;
      }
      // Say so when the card count, not the total, decided it.
      const onCards = pot.eligible.some((id) => id !== pot.winners[0] && !result.hands[id].bust
        && result.hands[id].total === hand.total);
      return `${names} won ${label} (${amount}) with ${hand.total}${onCards ? `, on more cards (${hand.cards})` : ''}.`;
    });
  }

  // ----------------------------------------------------------------- view

  /** Everything `viewerId` is allowed to know, ready to send to their browser. */
  view(viewerId) {
    const round = this.round;
    const now = Date.now();
    const inRound = new Map(round ? round.players.map((p, i) => [p.id, { p, i }]) : []);
    const showdown = round?.result?.type === 'showdown';

    const seats = this.seats.map((id, seat) => {
      if (id === null) return null;
      const pl = this.players.get(id);
      const info = {
        seat,
        id,
        name: pl.name,
        chips: pl.chips,
        connected: pl.connected,
        sittingOut: pl.sittingOut || pl.away,
        leaving: pl.leaving,
        inRound: false,
      };
      const entry = inRound.get(id);
      if (!entry) return info;
      const { p, i } = entry;
      const cards = visibleHand(round, p, viewerId);
      const known = cards.filter((c) => c.value !== null);
      Object.assign(info, {
        inRound: true,
        first: i === 0,
        folded: p.folded,
        allIn: p.allIn && !p.folded && round.phase !== 'done',
        stayed: p.stayed,
        revealed: p.revealed,
        // Which card you chose to show, while the table waits for everyone else.
        pick: id === viewerId && round.phase === 'reveal' && p.pick !== null ? p.pick : undefined,
        bet: round.phase === 'bet1' || round.phase === 'bet2' ? p.roundBet : 0,
        committed: p.committed,
        cards,
        // Sum of the cards this viewer can see; the full total when they can see all of them.
        seen: known.reduce((sum, c) => sum + c.value, 0),
        total: known.length === cards.length ? handTotal(p) : null,
      });
      if (round.result) {
        info.net = round.result.net[id];
        if (showdown && !p.folded) info.bust = round.result.hands[id].bust;
        info.winner = round.result.type === 'fold'
          ? round.result.winner === id
          : round.result.pots.some((pot) => pot.winners.includes(id));
      }
      return info;
    });

    const me = this.players.get(viewerId);
    const waiting = this.roundActive() ? pending(round) : [];
    return {
      settings: { buyIn: this.cfg.buyIn, ante: this.cfg.ante, seats: SEATS, handSize: HAND_SIZE, turnMs: this.cfg.turnMs },
      seats,
      running: this.running,
      paused: this.paused,
      ready: this.readySeats().length,
      nextIn: this.nextAt === null ? null : Math.max(0, this.nextAt - now),
      round: round && {
        no: this.roundNo,
        phase: round.phase,
        limit: round.limit,
        pot: potTotal(round),
        currentBet: round.currentBet,
        deck: round.deck.length,
        waiting,
        timeLeft: this.deadline === null ? null : Math.max(0, this.deadline - now),
        result: round.result && { type: round.result.type, lines: this.resultLines() },
      },
      you: me && {
        id: me.id,
        name: me.name,
        seat: me.seat,
        chips: me.chips,
        sittingOut: me.sittingOut,
        leaving: me.leaving,
        sitWith: Math.max(this.cfg.buyIn, me.lastStack), // chips they would sit down with
        legal: this.roundActive() ? legalActions(round, me.id) : null,
        canExtend: waiting.includes(me.id) && !me.usedExtra,
        canRebuy: me.seat !== null && me.chips === 0 && !me.leaving && !this.inActiveRound(me.id),
      },
      ledger: [...this.players.values()]
        .filter((pl) => pl.bought > 0)
        .map((pl) => ({
          id: pl.id,
          name: pl.name,
          seated: pl.seat !== null,
          bought: pl.bought,
          stack: pl.chips,
          cashedOut: pl.cashedOut,
          net: pl.chips + pl.cashedOut - pl.bought,
        })),
      log: this.log.slice(-LOG_LINES),
    };
  }
}

export function createTable(options) {
  return new Table(options);
}

export { RuleError };
