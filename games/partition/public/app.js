// Partition — browser client.
//
// The server holds the game and sends the full state after every change; this
// page draws it and sends back taps. The same code serves both modes: online
// (you control one colour) and same device (this screen plays every colour).

(() => {
  'use strict';

  const query = new URLSearchParams(location.search);
  const CODE = (query.get('room') || '').toUpperCase().replace(/[^A-Z]/g, '');
  const LOCAL_HINT = query.get('local') === '1'; // same-device game: no name needed
  const PROFILE = (query.get('as') || '').replace(/[^a-z0-9]/gi, '').slice(0, 12);
  if (!CODE) {
    location.replace('/');
    return;
  }

  const $ = (id) => document.getElementById(id);
  const el = {
    code: $('code'), codeBtn: $('code-btn'), turn: $('turn'), players: $('players'), actions: $('actions'),
    cells: $('l-cells'), walls: $('l-walls'), marks: $('l-marks'), counters: $('l-counters'), hits: $('l-hits'),
    rules: $('rules-dialog'), nameDialog: $('name-dialog'), nameForm: $('name-form'), nameInput: $('name-input'),
    banner: $('banner'), toast: $('toast'),
  };
  el.code.textContent = CODE;

  const CELL = 100;
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const COLOR_LABEL = { red: 'Red', yellow: 'Yellow', blue: 'Blue' };

  // ------------------------------------------------------------- storage
  // Same keys as the other games on this site, so a player keeps one name and identity.

  const storeKey = (k) => `jlu.${k}${PROFILE ? `.${PROFILE}` : ''}`;
  const load = (k) => {
    try { return localStorage.getItem(storeKey(k)); } catch { return null; }
  };
  const save = (k, v) => {
    try { localStorage.setItem(storeKey(k), v); } catch { /* private mode */ }
  };
  let token = load('token');
  if (!token) {
    token = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
    save('token', token);
  }
  let myName = load('name') || (LOCAL_HINT ? 'Player' : '');

  // --------------------------------------------------------------- state

  let view = null;
  let ws = null;
  let retry = 0;
  let retryTimer = null;
  let closedForGood = false;
  let lastMessageAt = 0;
  let deadlineAt = null;

  // What the player has tapped so far this turn.
  let selected = null; // id of the counter chosen to move
  let breakerOn = false; // wall-breaker mode
  let pendingBreak = null; // { r, c, walls } when a destination could break either of two walls
  let kind = 'square'; // counter type chosen during 3-player setup
  let turnKey = '';
  let boardNo = 0;

  const esc = (s) => String(s).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));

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

  function reconnectNow() {
    if (closedForGood) return;
    const old = ws;
    ws = null;
    if (old) {
      try { old.close(); } catch { /* already gone */ }
    }
    showBanner('Reconnecting…');
    connect();
  }

  // A sleeping phone can leave a socket that looks open but is dead: ping while
  // the page is visible and start over if the server goes quiet.
  const PING_EVERY = 12000;
  setInterval(() => {
    if (document.hidden || closedForGood || retryTimer || !ws) return;
    if (ws.readyState === WebSocket.OPEN) {
      if (performance.now() - lastMessageAt > PING_EVERY * 2 + 2000) return reconnectNow();
      ws.send(JSON.stringify({ t: 'ping' }));
    } else if (ws.readyState === WebSocket.CONNECTING && performance.now() - lastMessageAt > 15000) {
      reconnectNow();
    }
  }, PING_EVERY);

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    if (retryTimer) return connect();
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

  function send(msg) {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      toast('Not connected — trying again…');
      return false;
    }
    ws.send(JSON.stringify(msg));
    return true;
  }
  const play = (action) => send({ t: 'act', action });

  function onError(msg) {
    if (msg.needName) return askName();
    if (msg.fatal) {
      closedForGood = true;
      ws.close();
      showBanner(`${esc(msg.message)} <a href="/">Back to games</a>`, true);
      return;
    }
    toast(msg.message);
  }

  function onState(msg) {
    view = msg;
    const board = view.board;
    deadlineAt = board && board.timeLeft !== null ? performance.now() + board.timeLeft : null;
    // A new turn or phase clears whatever was half-selected.
    const key = board ? `${board.no}:${board.turn}:${board.phase}` : '';
    if (key !== turnKey) {
      turnKey = key;
      selected = null;
      breakerOn = false;
      pendingBreak = null;
    }
    if (board && board.phase === 'setup' && board.legal.kinds.length === 1) kind = board.legal.kinds[0];
    render();
  }

  // ------------------------------------------------------------ geometry

  const wallSide = (r, c, dir) => {
    if (dir === 'N') return r > 0 ? `h${r - 1}${c}` : null;
    if (dir === 'S') return r < 6 ? `h${r}${c}` : null;
    if (dir === 'W') return c > 0 ? `v${r}${c - 1}` : null;
    return c < 6 ? `v${r}${c}` : null;
  };

  /** End points of a wall segment, slightly inset so walls meet neatly at corners. */
  function wallLine(id) {
    const r = Number(id[1]);
    const c = Number(id[2]);
    const inset = 9;
    if (id[0] === 'h') return { x1: c * CELL + inset, y1: (r + 1) * CELL, x2: (c + 1) * CELL - inset, y2: (r + 1) * CELL };
    return { x1: (c + 1) * CELL, y1: r * CELL + inset, x2: (c + 1) * CELL, y2: (r + 1) * CELL - inset };
  }

  const lineAttrs = (id) => {
    const p = wallLine(id);
    return `x1="${p.x1}" y1="${p.y1}" x2="${p.x2}" y2="${p.y2}"`;
  };

  // ------------------------------------------------------------- drawing

  function render() {
    el.codeBtn.hidden = !view || view.mode !== 'online';
    renderTurn();
    renderBoard();
    renderPlayers();
    renderActions();
    tick();
  }

  const colorOf = (player) => view.players[player].color;
  const nameOf = (player) => view.players[player].name;

  /** The big banner: whose turn it is, in their colour, and what they must do. */
  function renderTurn() {
    const board = view.board;
    if (!board) {
      const here = view.players.filter((p) => p.joined).length;
      el.turn.className = 'turn idle';
      el.turn.innerHTML = `<div class="turn-main"><b>Waiting for players</b><span>${here} of ${view.playerCount} here</span></div>`;
      return;
    }
    if (board.phase === 'done') {
      const winner = board.result.winners.length === 1 ? colorOf(board.result.winners[0]) : 'idle';
      el.turn.className = `turn ${winner}`;
      el.turn.innerHTML = `<div class="turn-main"><b>Game over</b><span>${esc(board.result.line)}</span></div>`;
      return;
    }
    const p = board.turn;
    const mine = view.mode === 'online' && view.you.seat === p;
    let who;
    if (view.mode === 'local') who = `${COLOR_LABEL[colorOf(p)]}'s turn`;
    else who = mine ? 'Your turn' : `${esc(nameOf(p))}'s turn`;
    let what;
    if (board.phase === 'setup') {
      const kinds = board.legal.kinds;
      what = `Place a ${kinds.length === 1 ? kinds[0] : 'square or round'} counter`;
    } else if (board.phase === 'move') what = 'Move a counter';
    else what = 'Build a wall';
    el.turn.className = `turn ${colorOf(p)}`;
    el.turn.innerHTML = `<div class="turn-main"><b>${who}</b><span>${what}</span></div>
      <div class="turn-clock" data-clock></div>
      <i class="turn-bar" data-bar></i>`;
  }

  function renderBoard() {
    const board = view.board;
    const n = 7;
    let cells = '<rect class="frame" x="-9" y="-9" width="718" height="718" rx="22"/>';
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) {
        const owner = board ? board.land[r * n + c] : -1;
        const tint = owner >= 0 ? ` land ${colorOf(owner)}` : '';
        cells += `<rect class="cell${(r + c) % 2 ? ' alt' : ''}${tint}" x="${c * CELL + 2}" y="${r * CELL + 2}" width="${CELL - 4}" height="${CELL - 4}" rx="9"/>`;
      }
    }
    el.cells.innerHTML = cells;

    if (!board) {
      el.walls.innerHTML = '';
      el.marks.innerHTML = '';
      el.hits.innerHTML = '';
      el.counters.innerHTML = '';
      return;
    }

    el.walls.innerHTML = board.walls.map((w) => {
      const fresh = board.last.wall === w.id ? ' fresh' : '';
      return `<line class="wall-edge" ${lineAttrs(w.id)}/><line class="wall ${colorOf(w.owner)}${fresh}" ${lineAttrs(w.id)}/>`;
    }).join('');

    syncCounters(board);
    renderMarks(board);
  }

  /** Counters are kept as elements and only moved, so they slide instead of jumping. */
  function syncCounters(board) {
    if (board.no !== boardNo) {
      boardNo = board.no;
      el.counters.innerHTML = '';
    }
    const have = new Map([...el.counters.children].map((node) => [node.dataset.id, node]));
    for (const k of board.counters) {
      let node = have.get(k.id);
      if (!node) {
        node = document.createElementNS(SVG_NS, 'g');
        node.dataset.id = k.id;
        node.setAttribute('class', `counter ${colorOf(k.owner)} ${k.kind}`);
        node.innerHTML = k.kind === 'square'
          ? '<g class="body"><rect class="shadow" x="-30" y="-26" width="60" height="60" rx="13"/><rect class="base" x="-30" y="-30" width="60" height="60" rx="13"/><rect class="top" x="-17" y="-17" width="34" height="34" rx="7"/></g>'
          : '<g class="body"><circle class="shadow" cy="4" r="32"/><circle class="base" r="32"/><circle class="top" r="17"/></g>';
        el.counters.appendChild(node);
      }
      have.delete(k.id);
      node.style.transform = `translate(${k.c * CELL + CELL / 2}px, ${k.r * CELL + CELL / 2}px)`;
      node.classList.toggle('picked', k.id === selected);
      node.classList.toggle('moved', board.phase === 'wall' && board.legal.counter === k.id);
    }
    for (const node of have.values()) node.remove();
  }

  /** Highlights and tap targets for whatever the current player can do next. */
  function renderMarks(board) {
    let marks = '';
    let hits = '';
    const legal = board.legal;
    const can = view.you.canAct;
    const color = board.phase === 'done' ? '' : colorOf(board.turn);
    const cx = (c) => c * CELL + CELL / 2;
    const cellHit = (r, c) => `<rect class="hit" data-cell="${r},${c}" x="${c * CELL}" y="${r * CELL}" width="${CELL}" height="${CELL}"/>`;
    const at = (r, c) => board.counters.find((k) => k.r === r && k.c === c);

    if (board.last.move && board.last.move.from && board.phase !== 'done') {
      const f = board.last.move.from;
      marks += `<rect class="trail" x="${f.c * CELL + 12}" y="${f.r * CELL + 12}" width="${CELL - 24}" height="${CELL - 24}" rx="12"/>`;
    }

    if (can && legal && legal.phase === 'setup') {
      for (let r = 0; r < 7; r++) {
        for (let c = 0; c < 7; c++) {
          if (at(r, c)) continue;
          marks += `<circle class="spot ${color}" cx="${cx(c)}" cy="${cx(r)}" r="7"/>`;
          hits += cellHit(r, c);
        }
      }
    } else if (can && legal && legal.phase === 'move') {
      // Counters that can move get a ring; the picked one shows where it can go.
      for (const k of board.counters) {
        if (k.owner !== board.turn) continue;
        if (legal.moves[k.id].length && k.id !== selected) {
          marks += `<circle class="ring ${color}" cx="${cx(k.c)}" cy="${cx(k.r)}" r="43"/>`;
        }
        hits += cellHit(k.r, k.c);
      }
      const options = selected ? legal.moves[selected] : [];
      const shown = options.filter((m) => (breakerOn ? m.breaks !== null : m.breaks === null));
      const seen = new Set();
      for (const m of shown) {
        const key = `${m.r},${m.c}`;
        if (seen.has(key)) continue;
        seen.add(key);
        marks += `<circle class="dest ${color}${breakerOn ? ' smash' : ''}" cx="${cx(m.c)}" cy="${cx(m.r)}" r="19"/>`;
        hits += cellHit(m.r, m.c);
      }
      if (breakerOn) {
        // Show which walls the breaker could remove; make them tappable when a choice is needed.
        const walls = pendingBreak ? pendingBreak.walls : [...new Set(shown.map((m) => m.breaks))];
        for (const id of walls) {
          marks += `<line class="crack${pendingBreak ? ' choose' : ''}" ${lineAttrs(id)}/>`;
          if (pendingBreak) hits += wallHit(id);
        }
        if (pendingBreak) marks += `<circle class="dest ${color} smash chosen" cx="${cx(pendingBreak.c)}" cy="${cx(pendingBreak.r)}" r="19"/>`;
      }
    } else if (can && legal && legal.phase === 'wall') {
      const k = board.counters.find((x) => x.id === legal.counter);
      for (const dir of ['N', 'E', 'S', 'W']) {
        const id = wallSide(k.r, k.c, dir);
        if (!id || !legal.walls.includes(id)) continue;
        marks += `<line class="wall-option ${color}" ${lineAttrs(id)}/>`;
        hits += sideHit(k.r, k.c, dir, id);
      }
    }
    el.marks.innerHTML = marks;
    el.hits.innerHTML = hits;
  }

  /** A generous tap target for one side of the counter's square: the edge plus part of both squares. */
  function sideHit(r, c, dir, id) {
    const out = 58;
    const into = 26;
    let x = c * CELL;
    let y = r * CELL;
    let w = CELL;
    let h = CELL;
    if (dir === 'N') { y -= out; h = out + into; }
    if (dir === 'S') { y += CELL - into; h = out + into; }
    if (dir === 'W') { x -= out; w = out + into; }
    if (dir === 'E') { x += CELL - into; w = out + into; }
    return `<rect class="hit" data-wall="${id}" x="${x}" y="${y}" width="${w}" height="${h}"/>`;
  }

  function wallHit(id) {
    const p = wallLine(id);
    const pad = 34;
    const x = Math.min(p.x1, p.x2) - pad;
    const y = Math.min(p.y1, p.y2) - pad;
    return `<rect class="hit" data-wall="${id}" x="${x}" y="${y}" width="${Math.abs(p.x2 - p.x1) + pad * 2}" height="${Math.abs(p.y2 - p.y1) + pad * 2}"/>`;
  }

  function renderPlayers() {
    const board = view.board;
    el.players.innerHTML = view.players.map((p, i) => {
      const active = board && board.phase !== 'done' && board.turn === i;
      const mine = view.mode === 'online' && view.you.seat === i;
      const winner = board && board.result && board.result.winners.includes(i);
      let detail;
      if (!p.joined) detail = '<span class="muted">Waiting…</span>';
      else if (board) detail = `<b>${board.totals[i]}</b> <span class="muted">square${board.totals[i] === 1 ? '' : 's'}</span>`;
      else detail = '<span class="muted">Ready</span>';
      const breaker = board && board.breakers
        ? `<span class="breaker${board.breakers[i] ? '' : ' used'}" title="${board.breakers[i] ? 'Wall breaker ready' : 'Wall breaker used'}">Breaker</span>` : '';
      const offline = view.mode === 'online' && p.joined && !p.connected ? '<span class="muted"> · offline</span>' : '';
      return `<div class="player ${p.color}${active ? ' active' : ''}${winner ? ' winner' : ''}">
        <i class="swatch"></i>
        <div class="who"><span class="name">${p.joined ? esc(p.name) : COLOR_LABEL[p.color]}${mine ? ' <span class="muted">(you)</span>' : ''}${offline}</span>
          <span class="detail">${detail}</span>${breaker}</div>
      </div>`;
    }).join('');
  }

  function renderActions() {
    el.actions.innerHTML = actionsHtml();
  }

  function actionsHtml() {
    const board = view.board;
    const you = view.you;
    if (!board) {
      return `<p class="hint">Share this code with your friends: <b class="big-code">${CODE}</b></p>
        <div class="row"><button class="btn primary" data-cmd="copy">Copy invite link</button></div>`;
    }
    if (board.phase === 'done') {
      const places = ['1st', '2nd', '3rd'];
      const rows = [...board.result.scores].sort((a, b) => a.rank - b.rank || a.player - b.player).map((s) => `
        <div class="score ${colorOf(s.player)}"><span class="place">${places[s.rank - 1]}</span><i class="swatch"></i>
          <span class="name">${esc(nameOf(s.player))}</span><b>${s.total}</b><span class="muted">largest area ${s.largest}</span></div>`).join('');
      const again = you.canRematch ? '<button class="btn primary" data-cmd="rematch">Play again</button>' : '';
      return `<div class="scores">${rows}</div><div class="row">${again}<a class="btn" href="/">All games</a></div>`;
    }
    if (!you.canAct) {
      const watching = view.mode === 'online' && you.seat === null ? 'You are watching. ' : '';
      return `<p class="hint">${watching}Waiting for ${esc(nameOf(board.turn))}…</p>`;
    }
    const legal = board.legal;
    if (legal.phase === 'setup') {
      if (legal.kinds.length === 1) return '<p class="hint">Tap any empty square.</p>';
      return `<p class="hint">Choose a counter, then tap any empty square.</p>
        <div class="row seg">
          <button class="btn${kind === 'square' ? ' on' : ''}" data-kind="square"><i class="shape square"></i>Square</button>
          <button class="btn${kind === 'round' ? ' on' : ''}" data-kind="round"><i class="shape round"></i>Round</button>
        </div>`;
    }
    if (legal.phase === 'wall') return '<p class="hint">Tap a glowing side to build your wall there.</p>';

    // Moving.
    let hint = selected ? 'Tap a highlighted square to move there.' : 'Tap one of your counters.';
    let breaker = '';
    if (board.breakers) {
      const has = board.breakers[board.turn];
      if (breakerOn) {
        const any = selected && legal.moves[selected].some((m) => m.breaks !== null);
        if (pendingBreak) hint = 'Two walls are in reach. Tap the wall to break.';
        else if (!selected) hint = 'Wall breaker on. Tap one of your counters.';
        else hint = any ? 'Tap a marked square to break through the wall in the way.' : 'This counter has no wall to break.';
      }
      breaker = `<div class="row"><button class="btn${breakerOn ? ' on' : ''}" data-cmd="breaker"${has ? '' : ' disabled'}>${has ? (breakerOn ? 'Wall breaker: on' : 'Use wall breaker') : 'Wall breaker used'}</button></div>`;
    }
    return `<p class="hint">${hint}</p>${breaker}`;
  }

  // --------------------------------------------------------------- input

  function tapCell(r, c) {
    const board = view && view.board;
    if (!board || !view.you.canAct) return;
    const legal = board.legal;
    if (legal.phase === 'setup') return void play({ type: 'place', r, c, kind });
    if (legal.phase !== 'move') return;

    const here = board.counters.find((k) => k.r === r && k.c === c);
    if (here && here.owner === board.turn) {
      if (!legal.moves[here.id].length) return toast('That counter cannot move.');
      selected = selected === here.id ? null : here.id;
      pendingBreak = null;
      if (selected) {
        // Show whichever kind of move this counter actually has, so a tap never highlights nothing.
        const moves = legal.moves[selected];
        if (!moves.some((m) => (breakerOn ? m.breaks !== null : m.breaks === null))) breakerOn = !breakerOn;
      }
      return render();
    }
    if (!selected) return;
    const options = legal.moves[selected].filter((m) => m.r === r && m.c === c);
    if (!breakerOn) {
      if (options.some((m) => m.breaks === null)) play({ type: 'move', id: selected, r, c });
      return;
    }
    const walls = options.filter((m) => m.breaks !== null).map((m) => m.breaks);
    if (walls.length === 1) return void play({ type: 'move', id: selected, r, c, breaks: walls[0] });
    if (walls.length > 1) {
      pendingBreak = { r, c, walls };
      render();
    }
  }

  function tapWall(id) {
    const board = view && view.board;
    if (!board || !view.you.canAct) return;
    if (board.legal.phase === 'wall') return void play({ type: 'wall', id });
    if (pendingBreak && pendingBreak.walls.includes(id)) {
      play({ type: 'move', id: selected, r: pendingBreak.r, c: pendingBreak.c, breaks: id });
    }
  }

  document.addEventListener('click', (event) => {
    const target = event.target.closest('[data-cell],[data-wall],[data-cmd],[data-kind]');
    if (!target) return;
    const d = target.dataset;
    if (d.wall) return tapWall(d.wall);
    if (d.cell) {
      const [r, c] = d.cell.split(',').map(Number);
      return tapCell(r, c);
    }
    if (d.kind) {
      kind = d.kind;
      return renderActions();
    }
    switch (d.cmd) {
      case 'rules':
        el.rules.showModal();
        el.rules.scrollTop = 0;
        return;
      case 'copy': return void copyInvite();
      case 'rematch': return void send({ t: 'rematch' });
      case 'breaker':
        breakerOn = !breakerOn;
        pendingBreak = null;
        return render();
      default:
    }
  });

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

  /** Moves the clock a few times a second without redrawing the board. */
  function tick() {
    const left = deadlineAt === null ? null : Math.max(0, deadlineAt - performance.now());
    const full = view ? view.turnMs : 90000;
    for (const node of document.querySelectorAll('[data-clock]')) {
      if (left === null) {
        node.textContent = '';
      } else {
        const secs = Math.ceil(left / 1000);
        node.textContent = `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`;
      }
      node.classList.toggle('low', left !== null && left < 15000);
    }
    for (const node of document.querySelectorAll('[data-bar]')) {
      node.style.width = `${left === null ? 0 : Math.min(100, (left / full) * 100)}%`;
    }
  }
  setInterval(tick, 250);

  el.nameForm.addEventListener('submit', (event) => {
    event.preventDefault();
    const name = el.nameInput.value.replace(/\s+/g, ' ').trim().slice(0, 14);
    if (!name) return;
    myName = name;
    save('name', name);
    el.nameDialog.close();
    if (!ws) connect();
    else reconnectNow();
  });
  el.nameDialog.addEventListener('cancel', (event) => {
    if (!myName) event.preventDefault();
  });

  if (myName) connect();
  else askName();
})();
