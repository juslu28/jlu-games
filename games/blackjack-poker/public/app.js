// Blackjack Poker — browser client.
//
// The server sends this player's complete view of the table after every
// change; the page simply redraws from it. Nothing here decides the rules.

(() => {
  'use strict';

  const query = new URLSearchParams(location.search);
  const CODE = (query.get('room') || '').toUpperCase().replace(/[^A-Z]/g, '');
  // "?as=bob" keeps a separate identity per tab, for trying the game alone.
  const PROFILE = (query.get('as') || '').replace(/[^a-z0-9]/gi, '').slice(0, 12);
  if (!CODE) {
    location.replace('/');
    return;
  }

  const $ = (id) => document.getElementById(id);
  const el = {
    code: $('code'), ticker: $('ticker'), center: $('center'), seats: $('seats'), actions: $('actions'),
    menu: $('menu'), drawer: $('drawer'), drawerBody: $('drawer-body'), scrim: $('scrim'),
    nameDialog: $('name-dialog'), nameForm: $('name-form'), nameInput: $('name-input'),
    banner: $('banner'), toast: $('toast'),
  };
  el.code.textContent = CODE;

  // ------------------------------------------------------------- storage

  const storeKey = (k) => `jlu.${k}${PROFILE ? `.${PROFILE}` : ''}`;
  const load = (k) => {
    try { return localStorage.getItem(storeKey(k)); } catch { return null; }
  };
  const save = (k, v) => {
    try { localStorage.setItem(storeKey(k), v); } catch { /* private mode */ }
  };
  function newToken() {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  }
  let token = load('token');
  if (!token) {
    token = newToken();
    save('token', token);
  }
  let myName = load('name') || '';

  // --------------------------------------------------------------- state

  let view = null; // latest state from the server
  let ws = null;
  let retry = 0;
  let retryTimer = null;
  let closedForGood = false;
  let busy = false; // a move is on its way; buttons are disabled until the reply
  let selected = null; // card picked to reveal
  let raiseTo = null;
  let raiseKey = ''; // which decision raiseTo belongs to
  let deadlineAt = null; // local clock time the current turn runs out
  let nextAt = null; // local clock time of the next deal
  let wasMyTurn = false;
  let drawerTab = null;
  let seenRound = 0;
  let lastMessageAt = 0; // local clock time anything last arrived from the server
  let shownActions = ''; // the action bar's current markup
  let actionsChangedAt = 0; // when a server update last changed the buttons
  const seenCards = new Set(); // cards already drawn on screen, so only new ones animate

  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const chips = (n) => `${n} chip${n === 1 ? '' : 's'}`;
  const signed = (n) => (n > 0 ? `+${n}` : n < 0 ? `−${-n}` : '0');
  const cardLabel = (v) => (v < 0 ? `−${-v}` : String(v));
  const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

  // ----------------------------------------------------------- connection

  function connect() {
    clearTimeout(retryTimer);
    retryTimer = null;
    if (closedForGood) return;
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const socket = new WebSocket(`${proto}://${location.host}/ws`);
    ws = socket;
    lastMessageAt = performance.now();
    socket.onopen = () => {
      retry = 0;
      socket.send(JSON.stringify({ t: 'join', code: CODE, token, name: myName }));
    };
    socket.onmessage = (event) => {
      if (socket !== ws) return;
      lastMessageAt = performance.now();
      let msg;
      try { msg = JSON.parse(event.data); } catch { return; }
      if (msg.t === 'state') onState(msg);
      else if (msg.t === 'joined') showBanner(null);
      else if (msg.t === 'error') onError(msg);
    };
    socket.onclose = () => {
      if (closedForGood || socket !== ws) return;
      showBanner('Reconnecting…');
      retry = Math.min(retry + 1, 6);
      retryTimer = setTimeout(connect, 400 * retry);
    };
  }

  /** Drop a socket that has gone quiet (it may never report closing) and open a new one. */
  function reconnectNow() {
    if (closedForGood) return;
    const old = ws;
    ws = null;
    if (old) {
      try { old.close(); } catch { /* already gone */ }
    }
    busy = false;
    showBanner('Reconnecting…');
    connect();
  }

  // A phone that sleeps or changes network can leave a socket that looks open but is
  // dead. Ping while the page is visible and reconnect if the server goes silent.
  const PING_EVERY = 12000;
  function checkAlive() {
    if (document.hidden || closedForGood || retryTimer || !ws) return;
    if (ws.readyState === WebSocket.OPEN) {
      if (performance.now() - lastMessageAt > PING_EVERY * 2 + 2000) return reconnectNow();
      ws.send(JSON.stringify({ t: 'ping' }));
    } else if (ws.readyState === WebSocket.CONNECTING && performance.now() - lastMessageAt > 15000) {
      reconnectNow();
    }
  }
  setInterval(checkAlive, PING_EVERY);

  function send(msg) {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      toast('Not connected — trying again…');
      return false;
    }
    ws.send(JSON.stringify(msg));
    return true;
  }

  function move(action) {
    if (busy) return;
    if (send({ t: 'act', action })) {
      busy = true;
      renderActions();
    }
  }

  function onError(msg) {
    busy = false;
    if (msg.needName) return askName();
    if (msg.fatal) {
      closedForGood = true;
      ws.close();
      showBanner(`${esc(msg.message)} <a href="/">Back to games</a>`, true);
      return;
    }
    toast(msg.message);
    if (view) renderActions();
  }

  function onState(msg) {
    view = msg;
    busy = false;
    const now = performance.now();
    const round = view.round;
    deadlineAt = round && round.timeLeft !== null ? now + round.timeLeft : null;
    nextAt = view.nextIn !== null ? now + view.nextIn : null;
    if (round && round.no !== seenRound) {
      seenRound = round.no;
      seenCards.clear();
      selected = null;
    }
    const myTurn = !!(view.you && view.you.legal);
    if (myTurn && !wasMyTurn) {
      if (navigator.vibrate) navigator.vibrate(40);
    }
    wasMyTurn = myTurn;
    document.title = myTurn ? '● Your turn — Blackjack Poker' : 'Blackjack Poker';
    render();
  }

  // ------------------------------------------------------------- drawing

  function render() {
    renderSeats();
    renderCenter();
    renderActions(true);
    renderTicker();
    if (drawerTab) renderDrawer();
    if (!el.menu.hidden) renderMenu();
    tick();
  }

  function renderTicker() {
    const last = view.log[view.log.length - 1];
    el.ticker.textContent = last || '';
  }

  function cardHtml(card, seat, index, mine, pickable) {
    const hidden = card.value === null;
    const key = `${seat.id}:${index}:${hidden ? 'x' : 'v'}`;
    const fresh = !seenCards.has(key);
    seenCards.add(key);
    const cls = ['card'];
    if (fresh) cls.push(hidden ? 'deal' : seenCards.has(`${seat.id}:${index}:x`) ? 'flip' : 'deal');
    if (hidden) return `<span class="${cls.join(' ')} back" aria-label="Face-down card"></span>`;
    if (card.value < 0) cls.push('neg');
    if (mine && !card.up) cls.push('secret');
    if (mine && seat.pick === index) cls.push('sel');
    const label = cardLabel(card.value);
    if (pickable) {
      if (selected === index) cls.push('sel');
      return `<button class="${cls.join(' ')} pick" data-pick="${index}" aria-label="Show your ${label}">${label}</button>`;
    }
    const note = mine && !card.up ? ', only you can see it' : '';
    return `<span class="${cls.join(' ')}" aria-label="${label}${note}">${label}</span>`;
  }

  function seatHtml(seat, index, pos) {
    const you = view.you;
    const round = view.round;
    if (!seat) {
      if (you && you.seat === null) {
        return `<button class="seat empty pos-${pos}" data-sit="${index}"><span class="plus">+</span><span>Sit here</span></button>`;
      }
      return `<div class="seat empty ghost pos-${pos}"><span>Open seat</span></div>`;
    }

    const mine = !!you && seat.id === you.id;
    const active = round && round.phase !== 'done';
    const waiting = active && round.waiting.includes(seat.id);
    const cls = ['seat', `pos-${pos}`];
    if (mine) cls.push('me');
    if (waiting) cls.push('turn');
    if (seat.inRound && seat.folded) cls.push('folded');
    if (seat.winner) cls.push('winner');
    if (!seat.connected) cls.push('offline');

    let hand = '';
    let tally = '';
    let tag = '';
    if (seat.inRound) {
      const pickable = mine && active && round.phase === 'reveal' && !seat.revealed && !seat.folded;
      const cards = seat.cards.map((c, i) => cardHtml(c, seat, i, mine, pickable));
      const count = cards.length;
      if (!mine && count > 6) {
        // A long hand at a small seat goes on two rows so every value stays readable.
        const half = Math.ceil(count / 2);
        hand = `<div class="hand many" style="--n:${half}">${cards.slice(0, half).join('')}</div>
          <div class="hand many second" style="--n:${count - half}">${cards.slice(half).join('')}</div>`;
      } else {
        const many = count > (mine ? 6 : 4) ? ' many' : '';
        hand = `<div class="hand${many}" style="--n:${count}">${cards.join('')}</div>`;
      }

      if (seat.total !== null) tally = `<span class="tally">${mine && active ? 'Total ' : ''}<b>${cardLabel(seat.total)}</b></span>`;
      else if (seat.cards.some((c) => c.value !== null)) tally = `<span class="tally">Shows <b>${cardLabel(seat.seen)}</b></span>`;

      if (seat.folded) tag = '<span class="tag dim">Folded</span>';
      else if (!active && seat.bust) tag = '<span class="tag bad">Bust</span>';
      else if (!active && seat.winner) tag = '<span class="tag good">Winner</span>';
      else if (active && seat.allIn) tag = '<span class="tag hot">All in</span>';
      else if (active && round.phase === 'hit' && seat.stayed) tag = '<span class="tag">Stayed</span>';
      else if (active && round.phase === 'reveal') tag = seat.revealed ? '<span class="tag">Ready</span>' : '<span class="tag dim">Choosing</span>';
    } else if (!seat.connected) {
      tag = '<span class="tag dim">Offline</span>';
    } else if (seat.sittingOut) {
      tag = '<span class="tag dim">Sitting out</span>';
    } else if (seat.chips === 0) {
      tag = '<span class="tag dim">Out of chips</span>';
    } else if (active) {
      tag = '<span class="tag dim">In next round</span>';
    }

    const wager = seat.inRound && active && seat.bet > 0 ? `<span class="wager"><i class="chip"></i>${seat.bet}</span>` : '';
    const net = seat.inRound && !active && typeof seat.net === 'number'
      ? `<span class="net ${seat.net > 0 ? 'up' : seat.net < 0 ? 'down' : ''}">${signed(seat.net)}</span>` : '';

    return `<div class="${cls.join(' ')}">
      ${hand}
      <div class="plate">
        <div class="who">
          ${seat.inRound && seat.first ? '<span class="lead" title="First to act this round">1st</span>' : ''}
          <span class="name">${esc(seat.name)}</span>
        </div>
        <div class="stack"><i class="chip"></i>${seat.chips}</div>
        ${waiting ? '<div class="clock"><i data-clock></i></div>' : ''}
      </div>
      <div class="notes">${tally}${tag}${wager}${net}</div>
    </div>`;
  }

  function renderSeats() {
    const count = view.seats.length;
    // Your own seat is always drawn at the bottom; the rest keep their order clockwise.
    const base = view.you && view.you.seat !== null ? view.you.seat : 0;
    el.seats.innerHTML = view.seats.map((seat, i) => seatHtml(seat, i, (i - base + count) % count)).join('');
  }

  const PHASES = { reveal: 'Choose a card to show', bet1: 'First bets', hit: 'Hit or stay', bet2: 'Final bets', done: 'Round over' };

  function renderCenter() {
    const round = view.round;
    if (!round) {
      el.center.innerHTML = `<div class="welcome">
        <h2>Blackjack Poker</h2>
        <p>Buy-in ${chips(view.settings.buyIn)} · ante ${view.settings.ante}</p>
        <p class="muted">Invite friends with code <b>${CODE}</b></p>
      </div>`;
      return;
    }
    const left = round.phase === 'hit' ? ` · ${round.deck} card${round.deck === 1 ? '' : 's'} left` : '';
    const result = round.result
      ? `<div class="result">${round.result.lines.map((line) => `<p>${esc(line)}</p>`).join('')}</div>` : '';
    el.center.innerHTML = `<div class="meters">
        <div class="meter limit"><small>Limit</small><b>${round.limit}</b></div>
        <div class="meter pot"><small>Pot</small><b>${round.pot}</b></div>
      </div>
      <div class="phase">Round ${round.no} · ${PHASES[round.phase]}${left}</div>
      ${result}`;
  }

  // -------------------------------------------------------------- actions

  function mySeat() {
    return view.you && view.you.seat !== null ? view.seats[view.you.seat] : null;
  }

  function nameOf(id) {
    const seat = view.seats.find((s) => s && s.id === id);
    return seat ? seat.name : 'someone';
  }

  /**
   * Redraw the action bar only when it actually changed, so a table update does not
   * interrupt a slider drag, and remember when the buttons moved under the player.
   */
  function renderActions(fromServer) {
    const html = actionsHtml();
    if (html !== shownActions) {
      shownActions = html;
      el.actions.innerHTML = html;
      if (fromServer) actionsChangedAt = performance.now();
    }
    updateRaise();
  }

  function actionsHtml() {
    if (!view) return '<p class="hint">Connecting…</p>';
    const you = view.you;
    const round = view.round;
    const active = round && round.phase !== 'done';
    const off = busy ? ' disabled' : '';
    if (!you) return '<p class="hint">Connecting…</p>';

    if (you.seat === null) {
      const open = view.seats.some((s) => !s);
      return `<p class="hint">${open
        ? `Tap an open seat to join. You start with ${chips(you.sitWith)}.`
        : 'The table is full. You are watching.'}</p>`;
    }

    const seat = mySeat();
    // Stays in place (disabled) once used, so the other buttons never shift under a finger.
    const extend = `<button class="btn ghost small" data-cmd="time"${you.canExtend && !busy ? '' : ' disabled'}>+15s</button>`;
    const clock = '<span class="secs" data-secs></span>';

    if (active && you.legal) {
      const legal = you.legal;
      if (legal.phase === 'reveal') {
        const picked = selected !== null && seat.cards[selected] ? cardLabel(seat.cards[selected].value) : null;
        return `<p class="hint">Pick one of your cards to show the table. ${clock}</p>
          <div class="row">
            <button class="btn primary wide" data-act="reveal"${picked === null || busy ? ' disabled' : ''}>${picked === null ? 'Tap a card above' : `Show the ${picked}`}</button>
            ${extend}
          </div>`;
      }
      if (legal.phase === 'hit') {
        const over = seat.total > round.limit;
        return `<p class="hint">You have <b class="${over ? 'bad' : ''}">${cardLabel(seat.total)}</b>, the limit is <b>${round.limit}</b>${over ? ' — you are over' : ''}. ${clock}</p>
          <div class="row">
            <button class="btn" data-act="stay"${off}>Stay</button>
            <button class="btn primary" data-act="hit"${legal.hit && !busy ? '' : ' disabled'}>Hit</button>
            ${extend}
          </div>`;
      }
      // Betting.
      const key = `${round.no}:${round.phase}:${round.currentBet}:${seat.bet}`;
      let raise = '';
      if (legal.raise) {
        const { min, max } = legal.raise;
        if (raiseKey !== key || raiseTo === null) {
          raiseKey = key;
          raiseTo = min;
        }
        raiseTo = clamp(raiseTo, min, max);
        raise = `<div class="raise">
            <button class="step" data-step="-1" aria-label="Less">−</button>
            <input id="raise-range" type="range" min="${min}" max="${max}" step="1" aria-label="${legal.isBet ? 'Bet' : 'Raise to'}">
            <button class="step" data-step="1" aria-label="More">+</button>
            <div class="presets">
              <button data-preset="half">½ pot</button>
              <button data-preset="pot">Pot</button>
              <button data-preset="max">Max</button>
            </div>
          </div>`;
      }
      const callAll = legal.call >= you.chips;
      const passive = legal.check
        ? `<button class="btn" data-act="check"${off}>Check</button>`
        : `<button class="btn" data-act="call"${off}>Call ${legal.call}${callAll ? ' · all in' : ''}</button>`;
      const fold = legal.check ? '' : `<button class="btn danger" data-act="fold"${off}>Fold</button>`;
      const raiseBtn = legal.raise ? `<button class="btn primary" data-act="raise" id="raise-btn"${off}></button>` : '';
      return `<p class="hint">Your turn. You have <b>${cardLabel(seat.total)}</b>, the limit is <b>${round.limit}</b>. ${clock}</p>
        ${raise}
        <div class="row">${fold}${passive}${raiseBtn}${extend}</div>`;
    }

    if (active) {
      const who = round.waiting.map(nameOf);
      const waitingFor = round.phase === 'reveal'
        ? 'Waiting for the others to choose a card…'
        : `Waiting for ${esc(who[0] || 'the next player')}…`;
      if (!seat.inRound) {
        if (you.canRebuy) {
          return `<p class="hint">You are out of chips. Buy in now to be dealt in next round.</p>
            <div class="row"><button class="btn primary wide" data-cmd="rebuy"${off}>Buy in again (${view.settings.buyIn})</button></div>`;
        }
        if (you.sittingOut) return `<p class="hint">You are sitting out.</p><div class="row"><button class="btn primary" data-cmd="back"${off}>Deal me in</button></div>`;
        return `<p class="hint">You will be dealt in next round. ${waitingFor}</p>`;
      }
      if (seat.folded) return `<p class="hint">You folded. ${waitingFor}</p>`;
      return `<p class="hint">You have <b>${cardLabel(seat.total)}</b>, the limit is <b>${round.limit}</b>. ${waitingFor}</p>`;
    }

    // Between rounds.
    if (you.leaving) return '<p class="hint">Leaving the table…</p>';
    if (you.canRebuy) {
      return `<p class="hint">You are out of chips.</p>
        <div class="row"><button class="btn primary wide" data-cmd="rebuy"${off}>Buy in again (${view.settings.buyIn})</button></div>`;
    }
    if (you.sittingOut) {
      return `<p class="hint">You are sitting out.</p><div class="row"><button class="btn primary" data-cmd="back"${off}>Deal me in</button></div>`;
    }
    if (!view.running) {
      const enough = view.ready >= 2;
      return `<p class="hint">${enough ? 'Everyone here? Start whenever you are ready.' : 'Waiting for at least one more player to sit down.'}</p>
        <div class="row"><button class="btn primary wide" data-cmd="start"${enough && !busy ? '' : ' disabled'}>Start game</button></div>`;
    }
    if (view.paused) {
      return `<p class="hint">Dealing is paused.</p><div class="row"><button class="btn primary" data-cmd="resume"${off}>Resume</button></div>`;
    }
    if (view.nextIn !== null) return '<p class="hint">Next round in <b data-next></b>…</p>';
    return '<p class="hint">Waiting for another player with chips.</p>';
  }

  /** Sync the raise slider, its fill and the button label with raiseTo. */
  function updateRaise() {
    const range = $('raise-range');
    const button = $('raise-btn');
    if (!range || !button || !view.you || !view.you.legal || !view.you.legal.raise) return;
    const legal = view.you.legal;
    const seat = mySeat();
    raiseTo = clamp(raiseTo, legal.raise.min, legal.raise.max);
    range.value = raiseTo;
    const span = legal.raise.max - legal.raise.min;
    range.style.setProperty('--fill', span ? `${((raiseTo - legal.raise.min) / span) * 100}%` : '100%');
    const allIn = raiseTo - seat.bet >= view.you.chips;
    button.textContent = allIn ? `All in · ${raiseTo}` : `${legal.isBet ? 'Bet' : 'Raise to'} ${raiseTo}`;
  }

  // ---------------------------------------------------------- menu, drawer

  function renderMenu() {
    const you = view && view.you;
    const seated = you && you.seat !== null;
    const items = [];
    if (seated && !you.leaving) {
      items.push(you.sittingOut
        ? '<button data-cmd="back">Deal me in</button>'
        : '<button data-cmd="sitout">Sit out next round</button>');
      if (view.running) {
        items.push(view.paused
          ? '<button data-cmd="resume">Resume dealing</button>'
          : '<button data-cmd="pause">Pause dealing</button>');
      }
      items.push('<button data-cmd="stand">Leave my seat</button>');
    }
    items.push('<button data-cmd="rename">Change my name</button>');
    items.push('<button data-cmd="copy">Copy invite link</button>');
    el.menu.innerHTML = items.join('');
  }

  const RULES = `
    <h3>The idea</h3>
    <p>Get your cards as close to the round's <b>limit</b> as you can without going over, and bet on it like poker.</p>
    <h3>Each round</h3>
    <ol>
      <li>Everyone puts in an ante of 1 chip.</li>
      <li>A die sets the limit: a number from 5 to 12.</li>
      <li>You get 3 cards face down and choose one to show.</li>
      <li><b>First bets.</b> Check, bet, call, raise or fold.</li>
      <li><b>Hit or stay.</b> Take extra cards one at a time, face up, or stay. A stay is final. You may keep hitting even if you are over.</li>
      <li><b>Final bets.</b></li>
      <li><b>Showdown.</b> Hands are revealed. Closest to the limit without going over wins the pot.</li>
    </ol>
    <h3>Good to know</h3>
    <ul>
      <li>The deck has 35 cards: one 7, two 6s, three 5s, four 4s, five 3s, six 2s, seven 1s and seven −1s. The −1s bring your total back down.</li>
      <li>Same total? More cards wins. Still tied? The pot is split.</li>
      <li>Over the limit loses to anyone within it. If everyone left is over, they split the pot.</li>
      <li>If everyone else folds, the last player wins without showing.</li>
      <li>Going all in for less than the bet creates a side pot: you can only win what you matched.</li>
      <li>You have 30 seconds per decision, plus one +15s per round. After that you check or fold (or stay).</li>
      <li>Out of chips? Buy in again between rounds. The ledger tracks who is up and down.</li>
    </ul>`;

  function renderDrawer() {
    for (const button of el.drawer.querySelectorAll('nav button')) {
      button.classList.toggle('on', button.dataset.open === drawerTab);
    }
    if (drawerTab === 'rules') {
      el.drawerBody.innerHTML = `<div class="rules">${RULES}</div>`;
    } else if (drawerTab === 'ledger') {
      const rows = view ? [...view.ledger].sort((a, b) => b.net - a.net) : [];
      el.drawerBody.innerHTML = rows.length
        ? `<table class="ledger">
            <thead><tr><th>Player</th><th>Bought in</th><th>Has now</th><th>Net</th></tr></thead>
            <tbody>${rows.map((row) => `<tr>
              <td>${esc(row.name)}${row.seated ? '' : ' <span class="muted">(left)</span>'}</td>
              <td>${row.bought}</td>
              <td>${row.seated ? row.stack : row.cashedOut}</td>
              <td class="${row.net > 0 ? 'up' : row.net < 0 ? 'down' : ''}">${signed(row.net)}</td>
            </tr>`).join('')}</tbody>
          </table>
          <p class="muted small">Chips sitting in the current pot are not counted until the round ends.</p>`
        : '<p class="muted">Nobody has bought in yet.</p>';
    } else {
      const stick = el.drawerBody.scrollHeight - el.drawerBody.scrollTop - el.drawerBody.clientHeight < 40;
      const wasLog = el.drawerBody.firstElementChild && el.drawerBody.firstElementChild.classList.contains('log');
      el.drawerBody.innerHTML = `<div class="log">${view && view.log.length
        ? view.log.map((line) => `<p class="${line.startsWith('—') ? 'mark' : ''}">${esc(line)}</p>`).join('')
        : '<p class="muted">Nothing has happened yet.</p>'}</div>`;
      if (stick || !wasLog) el.drawerBody.scrollTop = el.drawerBody.scrollHeight;
    }
  }

  function openDrawer(tab) {
    drawerTab = tab;
    el.drawer.hidden = false;
    el.scrim.hidden = false;
    renderDrawer();
  }

  function closeOverlays() {
    drawerTab = null;
    el.drawer.hidden = true;
    el.menu.hidden = true;
    el.scrim.hidden = true;
  }

  // --------------------------------------------------------------- extras

  let toastTimer = null;
  function toast(text) {
    el.toast.textContent = text;
    el.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el.toast.hidden = true;
    }, 2600);
  }

  function showBanner(html, sticky) {
    if (!html) {
      el.banner.hidden = true;
      return;
    }
    el.banner.innerHTML = html;
    el.banner.classList.toggle('sticky', !!sticky);
    el.banner.hidden = false;
  }

  function askName() {
    el.nameInput.value = myName;
    if (!el.nameDialog.open) el.nameDialog.showModal();
    el.nameInput.focus();
  }

  async function copyInvite() {
    const url = `${location.origin}${location.pathname}?room=${CODE}`;
    try {
      await navigator.clipboard.writeText(url);
      toast('Invite link copied');
    } catch {
      toast(`Share this code: ${CODE}`);
    }
  }

  /** Runs a few times a second to move the clocks without redrawing the table. */
  function tick() {
    const now = performance.now();
    const left = deadlineAt === null ? null : Math.max(0, deadlineAt - now);
    const full = view ? view.settings.turnMs : 30000;
    for (const bar of document.querySelectorAll('[data-clock]')) {
      const share = left === null ? 0 : Math.min(1, left / full);
      bar.style.width = `${share * 100}%`;
      bar.classList.toggle('low', left !== null && left < 8000);
    }
    for (const node of document.querySelectorAll('[data-secs]')) {
      node.textContent = left === null ? '' : `${Math.ceil(left / 1000)}s`;
      node.classList.toggle('low', left !== null && left < 8000);
    }
    for (const node of document.querySelectorAll('[data-next]')) {
      node.textContent = nextAt === null ? '' : `${Math.max(1, Math.ceil((nextAt - now) / 1000))}s`;
    }
  }
  setInterval(tick, 200);

  // --------------------------------------------------------------- events

  document.addEventListener('click', (event) => {
    const target = event.target.closest('[data-sit],[data-pick],[data-act],[data-cmd],[data-open],[data-step],[data-preset]');
    if (!target) {
      if (!el.menu.hidden && !event.target.closest('#menu')) el.menu.hidden = true;
      return;
    }
    const d = target.dataset;
    // Just after the buttons change, a second tap meant for the old button is ignored.
    if (target.closest('#actions') && (d.act || d.cmd) && performance.now() - actionsChangedAt < 450) return;

    if (d.sit !== undefined) return void send({ t: 'sit', seat: Number(d.sit) });
    if (d.pick !== undefined) {
      selected = Number(d.pick);
      renderSeats();
      renderActions();
      tick();
      return;
    }
    if (d.open) {
      el.menu.hidden = true;
      return openDrawer(d.open);
    }
    if (d.step) {
      raiseTo += Number(d.step);
      return updateRaise();
    }
    if (d.preset) {
      const { raise } = view.you.legal;
      const round = view.round;
      if (d.preset === 'max') raiseTo = raise.max;
      else if (d.preset === 'pot') raiseTo = round.currentBet + round.pot;
      else raiseTo = round.currentBet + Math.ceil(round.pot / 2);
      return updateRaise();
    }
    if (d.act) {
      if (d.act === 'reveal') {
        if (selected === null) return;
        return move({ type: 'reveal', index: selected });
      }
      if (d.act === 'raise') return move({ type: 'raise', to: raiseTo });
      return move({ type: d.act });
    }

    switch (d.cmd) {
      case 'menu':
        if (el.menu.hidden && view) {
          renderMenu();
          el.menu.hidden = false;
        } else {
          el.menu.hidden = true;
        }
        return;
      case 'close-drawer': return closeOverlays();
      case 'copy': el.menu.hidden = true; return void copyInvite();
      case 'rename': el.menu.hidden = true; return askName();
      case 'start': return void send({ t: 'start' });
      case 'rebuy': return void send({ t: 'rebuy' });
      case 'time': return void send({ t: 'time' });
      case 'back': el.menu.hidden = true; return void send({ t: 'sitout', value: false });
      case 'sitout': el.menu.hidden = true; return void send({ t: 'sitout', value: true });
      case 'pause': el.menu.hidden = true; return void send({ t: 'pause', value: true });
      case 'resume': el.menu.hidden = true; return void send({ t: 'pause', value: false });
      case 'stand': {
        el.menu.hidden = true;
        const seat = mySeat();
        const inHand = seat && seat.inRound && !seat.folded && view.round.phase !== 'done';
        const text = inHand
          ? 'Leave your seat? You will fold this round and cash out your chips.'
          : 'Leave your seat and cash out your chips?';
        if (confirm(text)) send({ t: 'stand' });
        return;
      }
      default:
    }
  });

  document.addEventListener('input', (event) => {
    if (event.target.id === 'raise-range') {
      raiseTo = Number(event.target.value);
      updateRaise();
    }
  });

  el.scrim.addEventListener('click', closeOverlays);
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') closeOverlays();
  });

  el.nameForm.addEventListener('submit', (event) => {
    event.preventDefault();
    const name = el.nameInput.value.replace(/\s+/g, ' ').trim().slice(0, 14);
    if (!name) return;
    const changed = name !== myName;
    myName = name;
    save('name', name);
    el.nameDialog.close();
    if (!ws) connect();
    else if (changed || !view) reconnectNow(); // rejoins under the new name
  });
  el.nameDialog.addEventListener('cancel', (event) => {
    if (!myName) event.preventDefault(); // a name is required to join
  });

  // Phones suspend sockets in the background; reconnect as soon as the tab is back.
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    if (retryTimer) return connect();
    // Ask the server for a sign of life; if none comes back quickly, start over.
    if (ws && ws.readyState === WebSocket.OPEN) {
      const asked = performance.now();
      ws.send(JSON.stringify({ t: 'ping' }));
      setTimeout(() => {
        if (lastMessageAt < asked && !document.hidden) reconnectNow();
      }, 4000);
    } else if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
      reconnectNow();
    }
  });

  renderActions();
  if (myName) connect();
  else askName();
})();
