/* ════════════════════════════════════════════════════════════════════════
   views.js — home / analysis / openings / stats + hash router
   ════════════════════════════════════════════════════════════════════════ */
(function () {
  const U = App.util;
  const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
  const appEl = () => document.getElementById('app');
  let analysisAbort = { aborted: false };   // cancels an in-flight review sweep

  /* ── shared render helpers ───────────────────────────────────────────── */
  function scorePct(w, l, d) { const t = w + l + d; return t ? Math.round(((w + d / 2) / t) * 100) : 0; }

  function wldBar(w, l, d) {
    const t = w + l + d || 1;
    return `<div class="wld-bar" title="${w}W ${l}L ${d}D">
      <span class="w" style="width:${(w / t) * 100}%"></span>
      <span class="l" style="width:${(l / t) * 100}%"></span>
      <span class="d" style="width:${(d / t) * 100}%"></span>
    </div>`;
  }
  function wldText(w, l, d) {
    const p = scorePct(w, l, d);
    const cls = p >= 50 ? 'good' : 'bad';
    return `<span class="wld-text"><span class="pct ${cls}">${p}%</span> · ${w}/${l}/${d}</span>`;
  }
  function dateStr(end) { return end ? new Date(end * 1000).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) : ''; }

  function aggregate(games) {
    let w = 0, l = 0, d = 0;
    for (const g of games) { if (g.result === 'win') w++; else if (g.result === 'loss') l++; else d++; }
    return { w, l, d, n: games.length };
  }

  /* ════════════════════════════ HOME ═══════════════════════════════════ */
  const PUZZLE_CATS = [
    ['opening', 'opening'], ['middlegame', 'middlegame'], ['endgame', 'endgame'],
    ['mate', 'checkmate'], ['fork', 'forks'], ['pin', 'pins'],
    ['sacrifice', 'sacrifices'], ['rookEndgame', 'rook endgames'], ['pawnEndgame', 'pawn endgames'],
    [null, 'all puzzles']
  ];
  function puzzleLink([theme, label]) {
    const url = 'https://lichess.org/training' + (theme ? '/' + theme : '');
    return `<a class="puzzle-cat" href="${url}" target="_blank" rel="noopener noreferrer">${label} <span class="pz-arrow">↗</span></a>`;
  }

  async function viewHome() {
    appEl().innerHTML = `
      <div class="board-bg" aria-hidden="true"></div>
      <div class="col-narrow home-content">
        <div class="home-hero">
          <h1 class="home-name">
            <input id="usernameInput" class="username-input"
                   placeholder="username" spellcheck="false" autocomplete="off"
                   autocapitalize="off" aria-label="chess.com username" />
          </h1>
          <p class="tagline">chess.com username · <span class="username-hint">edit and press ↵ to load</span></p>
          <div class="home-ratings" id="homeRatings"><span class="loading"><span class="spinner"></span>loading…</span></div>
        </div>
        <div class="nav-cards">
          ${navCard('analysis', 'step through your games with live stockfish')}
          ${navCard('openings', 'explore your repertoire tree and opening results')}
          ${navCard('stats', 'win rates by side, opening, time of day, phase')}
          ${navCard('puzzles', 'train tactics by theme on lichess')}
        </div>
        <p class="note" style="margin-top:48px">data: chess.com · engine: stockfish (wasm)</p>
      </div>`;
    wireUsernameInput();
    if (!App.USERNAME) {
      document.getElementById('homeRatings').innerHTML =
        '<span class="home-rating">enter your chess.com username above to begin</span>';
      const input = document.getElementById('usernameInput');
      if (input) input.focus();
      return;
    }
    try {
      const { profile, stats } = await App.data.profile();
      const order = [['chess_rapid', 'rapid'], ['chess_blitz', 'blitz'], ['chess_bullet', 'bullet'], ['chess_daily', 'daily']];
      const parts = [];
      for (const [k, label] of order) {
        const s = stats[k];
        if (s && s.last) parts.push(`<span class="home-rating"><strong>${s.last.rating}</strong> ${label}</span>`);
      }
      document.getElementById('homeRatings').innerHTML = parts.join('') || '<span class="home-rating">no rated games</span>';
    } catch (e) {
      const notFound = /HTTP 404/.test(e && e.message || '');
      document.getElementById('homeRatings').innerHTML = notFound
        ? '<span class="home-rating bad-user">that’s not your username dumbass</span>'
        : '<span class="home-rating">couldn’t load profile</span>';
      const input = document.getElementById('usernameInput');
      if (notFound && input) { input.classList.add('invalid'); input.focus(); input.select(); }
    }
  }
  function wireUsernameInput() {
    const input = document.getElementById('usernameInput');
    if (!input) return;
    input.value = App.USERNAME;
    const submit = () => {
      const next = input.value.trim();
      if (!next || next.toLowerCase() === App.USERNAME.toLowerCase()) { input.value = App.USERNAME; return; }
      if (App.setUsername(next)) location.reload();
    };
    input.addEventListener('keydown', e => {
      if (e.key === 'Enter') { e.preventDefault(); input.blur(); }
      else if (e.key === 'Escape') { input.value = App.USERNAME; input.blur(); }
    });
    input.addEventListener('blur', submit);
  }

  function navCard(route, desc) {
    return `<a class="nav-card" href="#/${route}">
      <span class="nc-title">${route}</span>
      <span class="nc-desc">${desc}</span>
      <span class="nc-arrow">→</span>
    </a>`;
  }

  function viewPuzzles() {
    appEl().innerHTML = `
      <h1 class="page-title">puzzles</h1>
      <p class="page-sub">train tactics by theme · opens on lichess.org</p>
      <div class="puzzle-grid">${PUZZLE_CATS.map(puzzleLink).join('')}</div>`;
  }

  /* ════════════════════════ MOVE REVIEW (engine sweep) ═════════════════ */
  const REVIEW_MOVETIME = 110;   // ms per position — predictable total time

  const CLASS_META = {
    brilliant:  { sym: '!!', color: '#1ba39c', label: 'brilliant' },
    great:      { sym: '!',  color: '#2f6fb3', label: 'great' },
    best:       { sym: '★',  color: '#2f9e44', label: 'best' },
    excellent:  { sym: '✓',  color: '#41a85f', label: 'excellent' },
    good:       { sym: '·',  color: '#7a9a5b', label: 'good' },
    book:       { sym: '◆',  color: '#9a7b4f', label: 'book' },
    inaccuracy: { sym: '?!', color: '#e0a83a', label: 'inaccuracy' },
    mistake:    { sym: '?',  color: '#e07b39', label: 'mistake' },
    blunder:    { sym: '??', color: '#d64545', label: 'blunder' }
  };
  const CLASS_ORDER = ['brilliant','great','best','excellent','good','book','inaccuracy','mistake','blunder'];

  // compact opening book — while a game follows any line, the move is "book"
  const BOOK = [
    'e4 e5 Nf3 Nc6 Bb5 a6 Ba4 Nf6 O-O', 'e4 e5 Nf3 Nc6 Bb5 Nf6',
    'e4 e5 Nf3 Nc6 Bc4 Bc5 c3 Nf6', 'e4 e5 Nf3 Nc6 Bc4 Nf6 Ng5 d5',
    'e4 e5 Nf3 Nc6 d4 exd4 Nxd4 Nf6', 'e4 e5 Nf3 Nf6 Nxe5 d6 Nf3 Nxe4',
    'e4 e5 Nc3 Nf6', 'e4 e5 Bc4 Nf6', 'e4 e5 f4 exf4', 'e4 e5 Nf3 d6',
    'e4 c5 Nf3 d6 d4 cxd4 Nxd4 Nf6 Nc3', 'e4 c5 Nf3 Nc6 d4 cxd4 Nxd4',
    'e4 c5 Nf3 e6 d4 cxd4 Nxd4', 'e4 c5 Nc3 Nc6', 'e4 c5 Nf3 Nc6 Bb5',
    'e4 e6 d4 d5 Nc3 Nf6', 'e4 e6 d4 d5 Nd2 Nf6', 'e4 e6 d4 d5 e5 c5',
    'e4 c6 d4 d5 Nc3 dxe4 Nxe4', 'e4 c6 d4 d5 e5 Bf5', 'e4 c6 d4 d5 exd5 cxd5',
    'e4 d5 exd5 Qxd5 Nc3 Qa5', 'e4 d5 exd5 Nf6', 'e4 g6 d4 Bg7 Nc3 d6',
    'e4 d6 d4 Nf6 Nc3 g6', 'e4 Nf6 e5 Nd5',
    'd4 d5 c4 e6 Nc3 Nf6', 'd4 d5 c4 dxc4 Nf3 Nf6', 'd4 d5 c4 c6 Nf3 Nf6',
    'd4 Nf6 c4 e6 Nc3 Bb4', 'd4 Nf6 c4 e6 Nf3 b6', 'd4 Nf6 c4 g6 Nc3 d5',
    'd4 Nf6 c4 g6 Nc3 Bg7 e4 d6', 'd4 Nf6 c4 c5 d5 e6', 'd4 Nf6 Nf3 g6',
    'd4 f5 g3 Nf6', 'd4 d5 Nf3 Nf6 c4 e6',
    'c4 e5 Nc3 Nf6', 'c4 Nf6 Nc3 e6', 'c4 c5 Nc3 Nc6',
    'Nf3 d5 d4 Nf6 c4 e6', 'Nf3 Nf6 c4 e6 Nc3 d5', 'g3 d5 Bg2 Nf6'
  ].map(s => s.split(' '));

  function inBook(sanArr, ply) {
    return BOOK.some(line => ply < line.length && line.slice(0, ply + 1).every((m, i) => stripSan(m) === stripSan(sanArr[i])));
  }
  function stripSan(s) { return s ? s.replace(/[+#!?]/g, '') : s; }

  function material(fen) {
    const val = { p: 1, n: 3, b: 3, r: 5, q: 9 };
    let w = 0, b = 0;
    for (const ch of fen.split(' ')[0]) {
      const lo = ch.toLowerCase();
      if (val[lo]) { if (ch === ch.toUpperCase()) w += val[lo]; else b += val[lo]; }
    }
    return { w, b };
  }
  // white win expectancy 0..100 from white-POV centipawns
  function winPct(cpWhite) {
    const cp = Math.max(-2000, Math.min(2000, cpWhite));
    return 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * cp)) - 1);
  }
  function toWhiteCp(line, stm) {
    if (!line) return null;
    let v = line.mate != null ? (line.mate > 0 ? 100000 : -100000) : (line.cp || 0);
    return stm === 'w' ? v : -v;
  }

  // Sweep every position, classify every move. Cached per game in localStorage.
  async function reviewSweep(rec, onProgress, signal) {
    const key = 'rev3:' + rec.id;   // bump invalidates reviews cached under the old classifier
    try { const c = localStorage.getItem(key); if (c) { onProgress && onProgress(1, 1); return JSON.parse(c); } } catch (e) {}

    const game = new Chess();
    const fens = [START_FEN], uci = [];
    for (const san of rec.san) { const mv = game.move(san, { sloppy: true }); if (!mv) break; uci.push(mv.from + mv.to + (mv.promotion || '')); fens.push(game.fen()); }
    const N = uci.length;
    const evalW = new Array(fens.length).fill(null), bestU = new Array(fens.length).fill(null), secondW = new Array(fens.length).fill(null);

    // evaluate all positions in parallel across the worker pool
    const raw = await App.engine.poolEvalAll(fens, { movetime: REVIEW_MOVETIME }, (done, t) => onProgress && onProgress(done, t), signal);
    if (!raw) return null;   // aborted
    for (let p = 0; p < fens.length; p++) {
      const stm = fens[p].split(' ')[1], d = raw[p];
      if (d) { evalW[p] = toWhiteCp(d[1], stm); bestU[p] = d[1] ? d[1].move : null; secondW[p] = d[2] ? toWhiteCp(d[2], stm) : null; }
    }

    const perPly = [];
    const acc = { wSum: 0, wN: 0, bSum: 0, bN: 0 };
    const summary = { w: {}, b: {} };
    for (let i = 0; i < N; i++) {
      const moverWhite = (i % 2 === 0);
      const before = evalW[i], after = evalW[i + 1];
      let cls = 'good', cpLoss = 0, delta = 0;
      if (before != null && after != null) {
        const bWin = moverWhite ? winPct(before) : 100 - winPct(before);
        const aWin = moverWhite ? winPct(after) : 100 - winPct(after);
        delta = Math.max(0, bWin - aWin);
        cpLoss = Math.max(0, moverWhite ? before - after : after - before);
        const isBest = uci[i] === bestU[i];
        const forced = secondW[i] == null;
        const secWin = forced ? null : (moverWhite ? winPct(secondW[i]) : 100 - winPct(secondW[i]));
        const gap = forced ? Infinity : (bWin - secWin);
        if (inBook(rec.san, i)) cls = 'book';
        else {
          // base ladder — mistakes & blunders are deliberately hard to earn
          if (delta < 2) cls = isBest ? 'best' : 'excellent';
          else if (delta < 8) cls = 'good';
          else if (delta < 18) cls = 'inaccuracy';
          else if (delta < 30) cls = 'mistake';
          else cls = 'blunder';

          // rare top-tier upgrades — only genuinely strong moves qualify
          if (delta < 3 && (isBest || delta < 1)) {
            const L = fens.length - 1;
            const diffAt = f => { const m = material(f); return moverWhite ? m.w - m.b : m.b - m.w; };
            const dBefore = diffAt(fens[i]);
            const sacAmt = dBefore - diffAt(fens[Math.min(i + 2, L)]);   // net material given up
            const mateForMover = Math.abs(after) >= 90000 && (moverWhite ? after > 0 : after < 0);
            let regains = false;                                        // sac is paid back, with interest
            for (let j = i + 3; j <= Math.min(i + 7, L); j++) { if (diffAt(fens[j]) >= dBefore + 1) { regains = true; break; } }
            // brilliant: a real sacrifice, from roughly level material, that forces
            // mate or wins material — and not just converting an already-won game
            if (sacAmt >= 2 && dBefore <= 1 && aWin >= 60 && (mateForMover || regains)) cls = 'brilliant';
            else if (isBest && !forced && gap >= 22) cls = 'great';     // clear only-move
          }
        }
        const accMove = Math.max(0, Math.min(100, 103.1668 * Math.exp(-0.04354 * delta) - 3.1669));
        if (moverWhite) { acc.wSum += accMove; acc.wN++; } else { acc.bSum += accMove; acc.bN++; }
      }
      perPly.push({ cls, cpLoss: Math.round(cpLoss), delta: Math.round(delta * 10) / 10 });
      const side = moverWhite ? 'w' : 'b';
      summary[side][cls] = (summary[side][cls] || 0) + 1;
    }
    const result = { perPly, acc: { w: acc.wN ? Math.round(acc.wSum / acc.wN) : null, b: acc.bN ? Math.round(acc.bSum / acc.bN) : null }, summary, evalW };
    try { localStorage.setItem(key, JSON.stringify(result)); } catch (e) {}
    return result;
  }

  /* ════════════════════════════ ANALYSIS ═══════════════════════════════ */
  function viewAnalysis() {
    appEl().innerHTML = `
      <div class="game-index" id="gameIndex">
        <h1 class="page-title">analysis</h1>
        <p class="page-sub">pick a game to review move-by-move with stockfish</p>
        <div class="toggle-row" id="aiTc"></div>
        <div id="gameIndexList" class="row-list"><span class="loading"><span class="spinner"></span>loading games…</span></div>
      </div>

      <div class="analysis-loader hidden" id="analysisLoader">
        <div class="loader-inner">
          <div class="loader-title">analyzing game</div>
          <div class="loader-bar-track"><div class="loader-bar-val" id="alBar"></div></div>
          <div class="loader-status" id="alStatus">loading engine…</div>
          <div class="note" style="margin-top:14px">the board appears once the full game review is finished.</div>
        </div>
      </div>

      <div class="analysis-wrap hidden" id="analysisWrap">
        <div class="board-side">
          <a href="#/analysis" class="back-home" id="backGames" style="margin-bottom:4px">← all games</a>
          <div class="board-and-eval">
            <div class="eval-bar-v" id="evalBarV">
              <div class="eval-fill-v" id="evalFill"></div>
              <div class="eval-num-v" id="evalNum">–</div>
            </div>
            <div id="board"></div>
          </div>
          <div class="board-controls">
            <button class="btn" id="bStart" title="start">⏮</button>
            <button class="btn" id="bPrev" title="previous (←)">◀</button>
            <button class="btn" id="bNext" title="next (→)">▶</button>
            <button class="btn" id="bEnd" title="end">⏭</button>
            <button class="btn ghost" id="bFlip" title="flip board">flip</button>
          </div>
          <p class="note">click a piece then a square to play your own moves from any position.</p>
        </div>
        <div class="analysis-main">
          <div id="gameHeader" class="page-sub" style="margin-bottom:14px"></div>
          <div id="reviewSummary"></div>
          <div id="evalGraph" class="eval-graph"></div>
          <div class="engine-meta" id="engineMeta">stockfish idle</div>
          <div id="engineLines"></div>
          <div class="moves"><div class="moves-grid" id="movesGrid"></div></div>
        </div>
      </div>`;

    const A = {
      nodes: [], idx: -1, boardApi: null, myColor: 'w', record: null,
      classes: null, review: null, reviewing: false
    };

    A.boardApi = App.board.create(document.getElementById('board'), {
      orientation: 'white',
      onMove: (from, to) => tryUserMove(A, from, to)
    });

    function fenAt(i) { return i < 0 ? START_FEN : A.nodes[i].fen; }

    function loadRecord(rec) {
      A.record = rec;
      A.myColor = rec.color;
      A.classes = null; A.review = null; A.branched = false;
      A.boardApi.setOrientation(rec.color === 'w' ? 'white' : 'black');
      // build nodes via chess.js
      const c = new Chess();
      const nodes = [];
      for (const san of rec.san) {
        const mv = c.move(san, { sloppy: true });
        if (!mv) break;
        nodes.push({ san: mv.san, from: mv.from, to: mv.to, uci: mv.from + mv.to + (mv.promotion || ''), fen: c.fen() });
      }
      A.nodes = nodes; A.idx = -1;
      document.getElementById('gameHeader').textContent =
        `vs ${rec.oppName} (${rec.oppRating || '?'}) · ${rec.tc} · ${rec.result} · ${rec.opening || 'unknown opening'}`;
      document.getElementById('reviewSummary').innerHTML = '';
      document.getElementById('evalGraph').innerHTML = '';
      A.boardApi.setPosition(START_FEN, []);
      renderMoves();   // static, no engine yet
    }

    function renderReviewSummary(rec, review) {
      const el = document.getElementById('reviewSummary');
      if (!el) return;
      if (!review) { el.innerHTML = ''; return; }
      const mine = rec.color, theirs = rec.color === 'w' ? 'b' : 'w';
      const myAcc = review.acc[mine], oppAcc = review.acc[theirs];
      const counts = review.summary[mine] || {};
      const chips = CLASS_ORDER.filter(c => counts[c]).map(c => {
        const m = CLASS_META[c];
        return `<span class="cl-chip" style="color:${m.color}"><b>${m.sym}</b> ${counts[c]} ${m.label}</span>`;
      }).join('');
      el.innerHTML = `
        <div class="review-acc">
          <span class="acc-big">${myAcc != null ? myAcc + '%' : '–'}</span>
          <span class="acc-lbl">your accuracy${oppAcc != null ? ` · opponent ${oppAcc}%` : ''}</span>
        </div>
        <div class="cl-chips">${chips}</div>`;
    }

    // ── eval graph over the game (player's side always on top) ──
    const GW = 600, GH = 120;
    function renderEvalGraph() {
      const host = document.getElementById('evalGraph');
      if (!host) return;
      const ev = A.review && A.review.evalW;
      if (!ev || ev.length < 2) { host.innerHTML = ''; return; }
      const n = ev.length - 1;
      const sign = A.myColor === 'w' ? 1 : -1;                 // flip so my advantage is +
      const clamp = v => Math.max(-2000, Math.min(2000, v));
      const my = ev.map(v => clamp((v == null ? 0 : v) * sign));
      const x = i => (i / n) * GW;
      const y = e => GH / 2 - (e / 2000) * (GH / 2);           // +2000 → top, −2000 → bottom
      const pts = my.map((e, i) => [x(i).toFixed(1), y(e).toFixed(1)]);
      const curve = pts.map(p => p[0] + ',' + p[1]).join(' L');
      const area = `M0,0 L${curve} L${GW},0 Z`;               // my-advantage region (top)
      host.innerHTML = `
        <svg viewBox="0 0 ${GW} ${GH}" preserveAspectRatio="none" class="eval-graph-svg">
          <rect x="0" y="0" width="${GW}" height="${GH}" fill="var(--sq-dark)"/>
          <path d="${area}" fill="var(--bg)"/>
          <line x1="0" y1="${GH / 2}" x2="${GW}" y2="${GH / 2}" stroke="var(--muted)" stroke-width="0.6" stroke-dasharray="4 3"/>
          <path d="M${curve}" fill="none" stroke="var(--text)" stroke-width="1.3"/>
          <line id="evalGraphCursor" x1="0" y1="0" x2="0" y2="${GH}" stroke="var(--accent)" stroke-width="1.4"/>
        </svg>
        <span class="eg-lbl eg-top">you +20</span>
        <span class="eg-lbl eg-bot">${A.record ? A.record.oppName : 'opponent'} +20</span>`;
      host.onclick = (e) => {
        const r = host.querySelector('svg').getBoundingClientRect();
        const ply = Math.round(((e.clientX - r.left) / r.width) * n) - 1;
        gotoIdx(Math.max(-1, Math.min(ply, A.nodes.length - 1)));
      };
      updateGraphCursor();
    }
    function updateGraphCursor() {
      const c = document.getElementById('evalGraphCursor');
      const ev = A.review && A.review.evalW;
      if (!c || !ev) return;
      const cx = ((A.idx + 1) / (ev.length - 1)) * GW;
      c.setAttribute('x1', cx); c.setAttribute('x2', cx);
    }

    function gotoIdx(i) {
      A.idx = Math.max(-1, Math.min(i, A.nodes.length - 1));
      const node = A.idx >= 0 ? A.nodes[A.idx] : null;
      A.boardApi.setPosition(fenAt(A.idx), node ? [node.from, node.to] : []);
      renderMoves();
      updateGraphCursor();
      analyzeCurrent();
    }

    function moveCell(i) {
      if (i >= A.nodes.length) return '<span class="mv empty-mv"></span>';
      const cls = A.classes && A.classes[i] ? A.classes[i].cls : null;
      const meta = cls ? CLASS_META[cls] : null;
      const tag = meta ? `<span class="mv-tag" style="color:${meta.color}" title="${meta.label}">${meta.sym}</span>` : '';
      return `<span class="mv${i === A.idx ? ' current' : ''}" data-i="${i}">${A.nodes[i].san}${tag}</span>`;
    }
    function renderMoves() {
      const grid = document.getElementById('movesGrid');
      if (!grid) return;
      let html = '';
      for (let i = 0; i < A.nodes.length; i += 2) {
        html += `<div class="mv-row">
          <span class="mv-num">${i / 2 + 1}.</span>
          ${moveCell(i)}
          ${moveCell(i + 1)}
        </div>`;
      }
      grid.innerHTML = html || '<span class="empty">no moves</span>';
      grid.querySelectorAll('.mv[data-i]').forEach(el => el.addEventListener('click', () => gotoIdx(+el.dataset.i)));
      const cur = grid.querySelector('.mv.current');
      if (cur) cur.scrollIntoView({ block: 'nearest' });
    }

    function tryUserMove(A, from, to) {
      const c = new Chess(fenAt(A.idx));
      const mv = c.move({ from, to, promotion: 'q' });
      if (!mv) { A.boardApi.setPosition(fenAt(A.idx), []); return; }
      const node = { san: mv.san, from: mv.from, to: mv.to, fen: c.fen() };
      A.nodes = A.nodes.slice(0, A.idx + 1).concat(node);
      A.branched = true;   // left the reviewed game — cached evals/tags no longer apply
      gotoIdx(A.idx + 1);
    }

    let engineLines = {};
    function analyzeCurrent() {
      const fen = fenAt(A.idx);
      engineLines = {};
      A.boardApi.setArrows([]);   // clear arrows from the previous position
      const meta = document.getElementById('engineMeta');
      const linesEl = document.getElementById('engineLines');
      // terminal position?
      const probe = new Chess(fen);
      if (probe.game_over()) {
        let label = 'game over';
        if (probe.in_checkmate()) label = (probe.turn() === 'w' ? 'black' : 'white') + ' wins by checkmate';
        else if (probe.in_stalemate()) label = 'stalemate';
        else if (probe.in_draw()) label = 'draw';
        meta.textContent = label;
        linesEl.innerHTML = '';
        setEvalBar(probe.in_checkmate() ? (probe.turn() === 'w' ? -9999 : 9999) : 0);
        return;
      }
      if (A.reviewing) { meta.textContent = 'reviewing game…'; return; }
      // instant eval from the cached review while the live engine spins up
      if (!A.branched && A.review && A.review.evalW && A.review.evalW[A.idx + 1] != null) setEvalBar(A.review.evalW[A.idx + 1]);
      if (!App.engine.isReady()) { meta.textContent = 'engine loading…'; return; }
      meta.textContent = 'stockfish · analyzing…';
      App.engine.analyze(fen, { depth: 24, multiPv: 3 }, (p) => {
        engineLines[p.mpv] = p;
        renderEngine(fen, p.nps);
      });
    }

    function renderEngine(fen, nps) {
      const turn = fen.split(' ')[1] || 'w';
      const meta = document.getElementById('engineMeta');
      const linesEl = document.getElementById('engineLines');
      if (!meta || !linesEl) return;
      const maxDepth = Math.max(...Object.values(engineLines).map(p => p.depth), 0);
      meta.textContent = `stockfish · depth ${maxDepth}` + (nps ? ` · ${(nps / 1e6).toFixed(1)}M n/s` : '');
      let html = '';
      let topWhite = 0;
      Object.keys(engineLines).map(Number).sort((a, b) => a - b).forEach(mpv => {
        const p = engineLines[mpv];
        let cpWhite, scoreText;
        if (p.mate !== null) {
          cpWhite = p.mate > 0 ? 9999 : -9999;
          if (turn === 'b') cpWhite = -cpWhite;
          const m = turn === 'w' ? p.mate : -p.mate;
          scoreText = (m > 0 ? 'M' : '-M') + Math.abs(p.mate);
        } else {
          cpWhite = (turn === 'w' ? p.cp : -p.cp);
          scoreText = (cpWhite >= 0 ? '+' : '') + (cpWhite / 100).toFixed(2);
        }
        if (mpv === 1) topWhite = cpWhite;
        const sanLine = uciToSan(fen, p.pv, 10);
        html += `<div class="engine-line"><span class="score">${scoreText}</span><span class="pv">${sanLine}</span></div>`;
      });
      linesEl.innerHTML = html;
      setEvalBar(topWhite);

      // arrows for the first move of each engine line (best = boldest)
      const arrows = Object.keys(engineLines).map(Number).sort((a, b) => a - b).map(mpv => {
        const first = (engineLines[mpv].pv || '').split(' ')[0];
        if (!first || first.length < 4) return null;
        return {
          from: first.slice(0, 2), to: first.slice(2, 4),
          opacity: mpv === 1 ? 0.85 : mpv === 2 ? 0.42 : 0.26,
          w: mpv === 1 ? 0.19 : 0.13
        };
      }).filter(Boolean);
      A.boardApi.setArrows(arrows);
    }

    function setEvalBar(cpWhite) {
      const fill = document.getElementById('evalFill');
      const num = document.getElementById('evalNum');
      const bar = document.getElementById('evalBarV');
      if (!fill || !num) return;
      const pct = 100 / (1 + Math.exp(-cpWhite / 100 * 0.4));   // white's share of the bar
      fill.style.height = pct + '%';
      if (bar) bar.classList.toggle('flip', A.boardApi && A.boardApi.orientation() === 'black');
      num.textContent = Math.abs(cpWhite) >= 9000 ? (cpWhite > 0 ? 'M' : '-M') : U.fmtEval(cpWhite);
    }

    function uciToSan(fen, pv, max) {
      const c = new Chess(fen);
      const out = [];
      for (const uci of pv.split(' ')) {
        if (out.length >= max) break;
        const mv = c.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] || 'q' });
        if (!mv) break;
        out.push(mv.san);
      }
      return out.join(' ');
    }

    // controls
    document.getElementById('bStart').onclick = () => gotoIdx(-1);
    document.getElementById('bPrev').onclick = () => gotoIdx(A.idx - 1);
    document.getElementById('bNext').onclick = () => gotoIdx(A.idx + 1);
    document.getElementById('bEnd').onclick = () => gotoIdx(A.nodes.length - 1);
    document.getElementById('bFlip').onclick = () => {
      A.boardApi.flip();
      const bar = document.getElementById('evalBarV');
      if (bar) bar.classList.toggle('flip', A.boardApi.orientation() === 'black');
    };
    keyHandler = (e) => {
      if (e.key === 'ArrowLeft') { e.preventDefault(); gotoIdx(A.idx - 1); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); gotoIdx(A.idx + 1); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); gotoIdx(-1); }
      else if (e.key === 'ArrowDown') { e.preventDefault(); gotoIdx(A.nodes.length - 1); }
    };
    document.addEventListener('keydown', keyHandler);

    // ── show one of the three panels ──
    function show(which) {
      for (const id of ['gameIndex', 'analysisLoader', 'analysisWrap']) {
        const el = document.getElementById(id);
        if (el) el.classList.toggle('hidden', id !== which);
      }
    }
    function showIndex() {
      analysisAbort.aborted = true;   // cancel any running review
      App.engine.stop();
      renderIndex();                  // refresh the "reviewed" markers
      show('gameIndex');
    }
    document.getElementById('backGames').onclick = (e) => { e.preventDefault(); showIndex(); };

    // ── game index (list of every game) ──
    let allGames = [];
    function renderIndex() {
      const tc = document.querySelector('#aiTc .toggle.active')?.dataset.tc || 'all';
      const list = (tc === 'all' ? allGames : allGames.filter(g => g.tc === tc));
      const el = document.getElementById('gameIndexList');
      if (!el) return;
      el.innerHTML = list.map((g, i) => {
        const badge = g.result === 'win' ? 'w' : g.result === 'loss' ? 'l' : 'd';
        const cls = g.result === 'win' ? 'good' : g.result === 'loss' ? 'bad' : '';
        const done = !!localStorage.getItem('rev3:' + g.id);
        return `<div class="row" data-id="${i}" style="grid-template-columns:18px 1fr auto auto auto;gap:10px">
          <span class="pct ${cls}">${badge}</span>
          <span class="r-name">${g.oppName} <span class="r-sub">${g.color === 'w' ? '○' : '●'} · ${g.opening || 'unknown'}</span></span>
          <span class="r-sub">${dateStr(g.end)} · ${g.tc}</span>
          <span class="r-num">${g.oppRating || ''}</span>
          <span class="r-sub" style="width:58px;text-align:right">${done ? 'reviewed' : ''}</span>
        </div>`;
      }).join('') || '<span class="empty">no games</span>';
      el.querySelectorAll('.row').forEach(row => row.addEventListener('click', () => openGameGated(list[+row.dataset.id])));
    }

    // ── open a game: gated loader → full review → reveal board ──
    async function openGameGated(rec) {
      show('analysisLoader');
      window.scrollTo({ top: 0, behavior: 'auto' });
      let fEngine = 0, fImg = 0, fReview = 0;
      const bar = document.getElementById('alBar');
      const status = document.getElementById('alStatus');
      const upd = (txt) => {
        if (bar) bar.style.width = ((fEngine * 0.3 + fImg * 0.15 + fReview * 0.55) * 100).toFixed(0) + '%';
        if (txt && status) status.textContent = txt;
      };
      upd('loading engine…');

      const engineP = App.engine.init().then(ok => { fEngine = 1; upd(); return ok; });
      const imgP = App.board.preloadPieces((d, t) => { fImg = d / t; upd('loading pieces… ' + d + '/' + t); });
      const [engineOk] = await Promise.all([engineP, imgP]);
      fEngine = 1; fImg = 1;
      if (engineOk) App.engine.warmPool();

      analysisAbort.aborted = true; analysisAbort = { aborted: false };
      const signal = analysisAbort;
      loadRecord(rec);

      if (!engineOk) {                     // engine unavailable — show board without review
        show('analysisWrap'); gotoIdx(-1); return;
      }
      A.reviewing = true;
      upd('reviewing game…');
      const review = await reviewSweep(rec, (p, t) => { fReview = p / t; upd('reviewing game · move ' + p + ' / ' + t); }, signal);
      A.reviewing = false;
      if (signal.aborted) return;          // user backed out mid-review
      A.classes = review ? review.perPly : null;
      A.review = review;
      renderReviewSummary(rec, review);
      renderEvalGraph();
      fReview = 1; upd('done');
      show('analysisWrap');
      gotoIdx(-1);
    }

    // ── boot the index: warm engine/pieces in background, load + render games ──
    show('gameIndex');
    App.engine.init().then(ok => { if (ok) App.engine.warmPool(); });
    App.board.preloadPieces();
    App.data.loadAll().then(games => {
      allGames = games;
      const classes = ['all', ...Array.from(new Set(games.map(g => g.tc)))];
      document.getElementById('aiTc').innerHTML = classes.map(c =>
        `<button class="toggle${c === 'all' ? ' active' : ''}" data-tc="${c}">${c}</button>`).join('');
      document.querySelectorAll('#aiTc .toggle').forEach(b => b.addEventListener('click', () => {
        document.querySelectorAll('#aiTc .toggle').forEach(x => x.classList.remove('active'));
        b.classList.add('active'); renderIndex();
      }));
      renderIndex();
    }).catch(() => {
      const el = document.getElementById('gameIndexList');
      if (el) el.innerHTML = '<span class="empty">couldn’t load games</span>';
    });
  }

  /* ════════════════════════════ OPENINGS ═══════════════════════════════ */
  async function viewOpenings() {
    appEl().innerHTML = `
      <h1 class="page-title">openings</h1>
      <p class="page-sub">your repertoire from the last ${App.MONTHS_BACK} months</p>
      <div class="toggle-row" id="ocColor">
        <button class="toggle active" data-c="w">as white ○</button>
        <button class="toggle" data-c="b">as black ●</button>
      </div>
      <div id="ocBody"><span class="loading"><span class="spinner"></span>loading games…</span></div>`;

    const O = { color: 'w', family: null, path: [], games: [] };
    document.querySelectorAll('#ocColor .toggle').forEach(b => b.addEventListener('click', () => {
      document.querySelectorAll('#ocColor .toggle').forEach(x => x.classList.remove('active'));
      b.classList.add('active');
      O.color = b.dataset.c; O.family = null; O.path = []; renderBody(O);
    }));

    try {
      O.games = await App.data.loadAll();
      renderBody(O);
    } catch (e) {
      document.getElementById('ocBody').innerHTML = '<span class="empty">couldn’t load games</span>';
    }
  }

  function renderBody(O) {
    const body = document.getElementById('ocBody');
    const mine = O.games.filter(g => g.color === O.color && g.san.length);
    // ── named openings ──
    const fam = {};
    for (const g of mine) {
      const f = g.family || 'unknown';
      (fam[f] = fam[f] || { w: 0, l: 0, d: 0, n: 0, name: f });
      fam[f].n++; fam[f][g.result === 'win' ? 'w' : g.result === 'loss' ? 'l' : 'd']++;
    }
    const total = mine.length || 1;
    // rank by win rate, but only among openings with a meaningful sample so
    // 1-game flukes don't dominate; fall back to all if data is sparse
    const qualified = Object.values(fam).filter(f => f.n >= 3);
    const minApplied = qualified.length >= 5;
    const famList = (minApplied ? qualified : Object.values(fam))
      .sort((a, b) => (scorePct(b.w, b.l, b.d) - scorePct(a.w, a.l, a.d)) || (b.n - a.n))
      .slice(0, 12);
    const ocCols = 'grid-template-columns:1fr 64px 88px auto';
    const namedHead = `<div class="row static" style="${ocCols};cursor:default;border-top:none">
        <span class="r-sub">opening${minApplied ? ' (3+ games)' : ''}</span><span class="r-sub" style="text-align:right">share</span><span></span><span class="r-sub">win rate</span></div>`;
    const namedHtml = famList.length ? namedHead + famList.map(f => {
      const vol = Math.round(f.n / total * 100);
      return `<div class="row" data-fam="${encodeURIComponent(f.name)}" style="${ocCols}">
        <span class="r-name">${f.name}${O.family === f.name ? ' ◂' : ''}</span>
        <span class="r-sub" style="text-align:right" title="${f.n} of ${total} games">${vol}%</span>
        ${wldBar(f.w, f.l, f.d)}
        ${wldText(f.w, f.l, f.d)}
      </div>`;
    }).join('') : '';

    // ── interactive tree ──
    const treeGames = O.family ? mine.filter(g => (g.family || 'unknown') === O.family) : mine;
    const matching = treeGames.filter(g => O.path.every((mv, i) => g.san[i] === mv));
    const agg = aggregate(matching);
    // candidate next moves
    const next = {};
    for (const g of matching) {
      const mv = g.san[O.path.length];
      if (!mv) continue;
      (next[mv] = next[mv] || { w: 0, l: 0, d: 0, n: 0 });
      next[mv].n++; next[mv][g.result === 'win' ? 'w' : g.result === 'loss' ? 'l' : 'd']++;
    }
    const nextList = Object.entries(next).sort((a, b) => b[1].n - a[1].n);
    const crumbs = ['<span class="mv" data-p="0" style="cursor:pointer">start</span>']
      .concat(O.path.map((mv, i) => `<span class="mv" data-p="${i + 1}" style="cursor:pointer">${mv}</span>`))
      .join('<span style="color:var(--faint)"> › </span>');

    const treeHtml = nextList.length ? nextList.map(([mv, s]) => `
      <div class="row" data-mv="${mv}" style="grid-template-columns:60px 1fr 90px auto">
        <span class="r-name" style="font-family:monospace">${mv}</span>
        <span class="r-sub">${s.n} game${s.n > 1 ? 's' : ''} · ${U.pct(s.n, matching.length)}%</span>
        ${wldBar(s.w, s.l, s.d)}
        ${wldText(s.w, s.l, s.d)}
      </div>`).join('') : '<span class="empty">no further moves recorded on this line</span>';

    body.innerHTML = `
      <h2 class="section-label">openings · by win rate${O.family ? ` · filtered: ${O.family} <span class="mv" id="clrFam" style="cursor:pointer;color:var(--muted)">✕ clear</span>` : ''}</h2>
      <div class="row-list">${namedHtml || '<span class="empty">no games</span>'}</div>

      <h2 class="section-label" style="margin-top:36px">repertoire tree</h2>
      <div class="page-sub" style="margin-bottom:10px">${crumbs}</div>
      <div class="row" style="grid-template-columns:1fr 90px auto;cursor:default;border-top:1px solid var(--border)">
        <span class="r-sub">this line · ${agg.n} games</span>
        ${wldBar(agg.w, agg.l, agg.d)}
        ${wldText(agg.w, agg.l, agg.d)}
      </div>
      <div class="row-list">${treeHtml}</div>`;

    // wire named openings
    body.querySelectorAll('[data-fam]').forEach(r => r.addEventListener('click', () => {
      const f = decodeURIComponent(r.dataset.fam);
      O.family = O.family === f ? null : f; O.path = []; renderBody(O);
    }));
    const clr = document.getElementById('clrFam');
    if (clr) clr.addEventListener('click', (e) => { e.stopPropagation(); O.family = null; O.path = []; renderBody(O); });
    // wire tree moves
    body.querySelectorAll('[data-mv]').forEach(r => r.addEventListener('click', () => {
      O.path = O.path.concat(r.dataset.mv); renderBody(O);
    }));
    // wire breadcrumbs
    body.querySelectorAll('[data-p]').forEach(c => c.addEventListener('click', () => {
      O.path = O.path.slice(0, +c.dataset.p); renderBody(O);
    }));
  }

  /* ════════════════════════════ STATS ══════════════════════════════════ */
  async function viewStats() {
    appEl().innerHTML = `
      <h1 class="page-title">stats</h1>
      <p class="page-sub">performance breakdown · chess.com</p>
      <div class="toggle-row" id="stRange">
        <button class="toggle" data-r="7">week</button>
        <button class="toggle" data-r="30">month</button>
        <button class="toggle" data-r="60">2 months</button>
        <button class="toggle" data-r="90">3 months</button>
        <button class="toggle active" data-r="365">12 months</button>
      </div>
      <div class="toggle-row" id="stTc"></div>
      <div id="stBody"><span class="loading"><span class="spinner"></span>loading games…</span></div>`;

    const S = { range: 365, tc: 'all', games: [] };
    document.querySelectorAll('#stRange .toggle').forEach(b => b.addEventListener('click', () => {
      document.querySelectorAll('#stRange .toggle').forEach(x => x.classList.remove('active'));
      b.classList.add('active'); S.range = +b.dataset.r; renderStats(S);
    }));

    try {
      S.games = await App.data.loadAll();
      // build tc toggles from present classes
      const classes = ['all', ...Array.from(new Set(S.games.map(g => g.tc)))];
      document.getElementById('stTc').innerHTML = classes.map((c, i) =>
        `<button class="toggle${c === 'all' ? ' active' : ''}" data-tc="${c}">${c}</button>`).join('');
      document.querySelectorAll('#stTc .toggle').forEach(b => b.addEventListener('click', () => {
        document.querySelectorAll('#stTc .toggle').forEach(x => x.classList.remove('active'));
        b.classList.add('active'); S.tc = b.dataset.tc; renderStats(S);
      }));
      renderStats(S);
    } catch (e) {
      document.getElementById('stBody').innerHTML = '<span class="empty">couldn’t load games</span>';
    }
  }

  function filterGames(S) {
    const cutoff = Date.now() / 1000 - S.range * 86400;
    return S.games.filter(g => g.end >= cutoff && (S.tc === 'all' || g.tc === S.tc));
  }

  // ── stat helpers ──
  function mk() { return { w: 0, l: 0, d: 0, n: 0 }; }
  function tally(o, r) { o.n++; o[r === 'win' ? 'w' : r === 'loss' ? 'l' : 'd']++; }
  function groupBy(games, keyFn) { const m = {}; for (const x of games) { const k = keyFn(x); if (k == null) continue; (m[k] = m[k] || mk()); tally(m[k], x.result); } return m; }
  function std(a) { if (a.length < 2) return 0; const m = a.reduce((x, y) => x + y, 0) / a.length; return Math.round(Math.sqrt(a.reduce((x, y) => x + (y - m) ** 2, 0) / a.length)); }
  function mean(a) { return a.length ? Math.round(a.reduce((x, y) => x + y, 0) / a.length) : 0; }
  function normTerm(raw) {
    return ({ checkmated: 'checkmate', resigned: 'resignation', timeout: 'on time', abandoned: 'abandonment', win: 'win',
      agreed: 'agreement', repetition: 'repetition', stalemate: 'stalemate', insufficient: 'insufficient material',
      '50move': '50-move rule', timevsinsufficient: 'timeout vs insuff.' })[raw] || raw || 'other';
  }
  function metric(label, value) { return `<div class="metric"><span class="ml">${label}</span><span class="mv">${value}</span></div>`; }
  function signed(n) { return (n > 0 ? '+' : '') + n; }
  function termRows(map) {
    const ent = Object.entries(map).sort((a, b) => b[1] - a[1]);
    const tot = ent.reduce((s, e) => s + e[1], 0) || 1;
    return ent.map(([k, v]) => barRow(k, Math.round(v / tot * 100), v)).join('') || '<span class="empty">none</span>';
  }
  function openingRows(list) {
    return `<div class="row-list" style="border-top:none">${list.map(o => `
      <div class="row static" style="grid-template-columns:1fr 80px auto;padding:8px 0">
        <span class="r-name">${o.name}</span>${wldBar(o.w, o.l, o.d)}${wldText(o.w, o.l, o.d)}</div>`).join('')}</div>`;
  }

  function renderStats(S) {
    const g = filterGames(S);
    const body = document.getElementById('stBody');
    if (!g.length) { body.innerHTML = '<span class="empty">no games in this range</span>'; return; }
    const asc = g.slice().sort((a, b) => a.end - b.end);

    const all = aggregate(g), white = aggregate(g.filter(x => x.color === 'w')), black = aggregate(g.filter(x => x.color === 'b'));
    const rated = g.filter(x => x.oppRating);
    const avgOpp = mean(rated.map(x => x.oppRating));
    const avgLen = g.length ? Math.round(g.reduce((s, x) => s + Math.ceil(x.ply / 2), 0) / g.length) : 0;
    const decisivePct = U.pct(all.w + all.l, all.n), drawPct = U.pct(all.d, all.n);

    // streaks
    let lW = 0, lL = 0, lU = 0, rW = 0, rL = 0, rU = 0;
    for (const x of asc) {
      if (x.result === 'win') { rW++; rU++; rL = 0; } else if (x.result === 'loss') { rL++; rW = 0; rU = 0; } else { rU++; rW = 0; rL = 0; }
      lW = Math.max(lW, rW); lL = Math.max(lL, rL); lU = Math.max(lU, rU);
    }
    let curT = g[0].result, curN = 0; for (const x of g) { if (x.result === curT) curN++; else break; }
    const curStreak = (curT === 'win' ? 'W' : curT === 'loss' ? 'L' : 'D') + curN;

    // how games end
    const winBy = {}, loseBy = {};
    for (const x of g) {
      if (x.result === 'win') { const t = normTerm(x.oppResultRaw); winBy[t] = (winBy[t] || 0) + 1; }
      else if (x.result === 'loss') { const t = normTerm(x.resultRaw); loseBy[t] = (loseBy[t] || 0) + 1; }
    }

    // opponent strength
    const strength = { 'stronger (+50)': mk(), 'even (±50)': mk(), 'weaker (−50)': mk() };
    for (const x of rated) { if (!x.myRating) continue; const d = x.oppRating - x.myRating; tally(strength[d > 50 ? 'stronger (+50)' : d < -50 ? 'weaker (−50)' : 'even (±50)'], x.result); }
    const wins = rated.filter(x => x.result === 'win'), losses = rated.filter(x => x.result === 'loss');
    const bestWin = wins.length ? wins.reduce((a, b) => b.oppRating > a.oppRating ? b : a) : null;
    const worstLoss = losses.length ? losses.reduce((a, b) => b.oppRating < a.oppRating ? b : a) : null;

    // openings
    const opMap = groupByNamed(g, x => x.family || 'unknown');
    const ops = Object.values(opMap).sort((a, b) => b.n - a.n);
    const qualified = ops.filter(o => o.n >= 3);
    const bestOp = qualified.slice().sort((a, b) => scorePct(b.w, b.l, b.d) - scorePct(a.w, a.l, a.d))[0];
    const worstOp = qualified.slice().sort((a, b) => scorePct(a.w, a.l, a.d) - scorePct(b.w, b.l, b.d))[0];
    const firstW = groupByNamed(g.filter(x => x.color === 'w' && x.san[0]), x => stripSan(x.san[0]));
    const respB = groupByNamed(g.filter(x => x.color === 'b' && x.san[1]), x => stripSan(x.san[1]));
    const firstWList = Object.values(firstW).sort((a, b) => b.n - a.n).slice(0, 5);
    const respBList = Object.values(respB).sort((a, b) => b.n - a.n).slice(0, 5);

    // timing
    const tcMap = groupBy(g, x => x.tc);
    const tod = ['night 0–6', 'morning 6–12', 'afternoon 12–18', 'evening 18–24'].map(lab => ({ lab, ...mk() }));
    for (const x of g) tally(tod[Math.floor(new Date(x.end * 1000).getHours() / 6)], x.result);
    const dow = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'].map(lab => ({ lab, ...mk() }));
    for (const x of g) tally(dow[new Date(x.end * 1000).getDay()], x.result);
    const len = [{ lab: 'short <15', ...mk() }, { lab: 'medium 15–30', ...mk() }, { lab: 'long 30+', ...mk() }];
    for (const x of g) { const mv = Math.ceil(x.ply / 2); tally(len[mv < 15 ? 0 : mv <= 30 ? 1 : 2], x.result); }
    const longest = g.reduce((a, b) => b.ply > a.ply ? b : a), shortest = g.reduce((a, b) => b.ply < a.ply ? b : a);

    // progress
    const monthMap = groupByNamed(g, x => new Date(x.end * 1000).toISOString().slice(0, 7));
    const months = Object.keys(monthMap).sort();
    const ratingTc = S.tc === 'all' ? 'rapid' : S.tc;
    const ratingGames = asc.filter(x => x.tc === ratingTc && x.myRating);
    const ratingPts = ratingGames.map(x => x.myRating);
    const curR = ratingPts[ratingPts.length - 1], peakR = ratingPts.length ? Math.max(...ratingPts) : 0, lowR = ratingPts.length ? Math.min(...ratingPts) : 0;
    const netR = ratingPts.length ? curR - ratingPts[0] : 0;

    // opponents
    const oppMap = groupByNamed(g, x => x.oppName);
    const topOpps = Object.values(oppMap).filter(o => o.n >= 2).sort((a, b) => b.n - a.n).slice(0, 6);

    const section = t => `<h2 class="section-label" style="margin-top:10px">${t}</h2>`;

    body.innerHTML = `
      ${section('overview')}
      <div class="stat-grid">
        <div class="card">
          <h3>overall</h3>
          <div style="font-size:2rem;font-weight:600">${scorePct(all.w, all.l, all.d)}%</div>
          <div style="margin:10px 0">${wldBar(all.w, all.l, all.d)}</div>
          <div class="wld-text">${all.n} games · ${all.w}W / ${all.l}L / ${all.d}D</div>
        </div>
        <div class="card"><h3>key numbers</h3>
          ${metric('games played', all.n)}
          ${metric('decisive / draw', decisivePct + '% / ' + drawPct + '%')}
          ${metric('avg game length', avgLen + ' moves')}
          ${metric('avg opponent', avgOpp || '–')}
          ${metric(ratingTc + ' rating', curR || '–')}
          ${metric('net change', signed(netR))}
        </div>
        <div class="card"><h3>streaks</h3>
          ${metric('current streak', curStreak)}
          ${metric('longest win streak', lW)}
          ${metric('longest loss streak', lL)}
          ${metric('longest unbeaten', lU)}
        </div>
        <div class="card"><h3>by side</h3>${sideRow('white ○', white)}${sideRow('black ●', black)}</div>
      </div>

      ${section('how games end')}
      <div class="stat-grid">
        <div class="card"><h3>how you win</h3><div class="bars">${termRows(winBy)}</div></div>
        <div class="card"><h3>how you lose</h3><div class="bars">${termRows(loseBy)}</div></div>
        <div class="card"><h3>by opponent strength</h3>
          <div class="bars">${Object.entries(strength).map(([k, v]) => barRow(k, scorePct(v.w, v.l, v.d), v.n)).join('')}</div>
        </div>
        <div class="card"><h3>highlights</h3>
          ${metric('best win', bestWin ? `${bestWin.oppName} (${bestWin.oppRating})` : '–')}
          ${metric('worst loss', worstLoss ? `${worstLoss.oppName} (${worstLoss.oppRating})` : '–')}
          ${metric('avg opp · wins', mean(wins.map(x => x.oppRating)) || '–')}
          ${metric('avg opp · losses', mean(losses.map(x => x.oppRating)) || '–')}
        </div>
      </div>

      ${section('openings')}
      <div class="stat-grid">
        <div class="card"><h3>most played</h3>${openingRows(ops.slice(0, 6))}</div>
        <div class="card"><h3>best &amp; worst (≥3 games)</h3>
          ${bestOp ? metric('best · ' + scorePct(bestOp.w, bestOp.l, bestOp.d) + '%', bestOp.name) : ''}
          ${worstOp ? metric('worst · ' + scorePct(worstOp.w, worstOp.l, worstOp.d) + '%', worstOp.name) : ''}
          ${!bestOp ? '<span class="empty">need ≥3 games per opening</span>' : ''}
        </div>
        <div class="card"><h3>first move as white</h3><div class="bars">${firstWList.map(o => barRow(o.name, scorePct(o.w, o.l, o.d), o.n)).join('') || '<span class="empty">no games</span>'}</div></div>
        <div class="card"><h3>response as black</h3><div class="bars">${respBList.map(o => barRow(o.name, scorePct(o.w, o.l, o.d), o.n)).join('') || '<span class="empty">no games</span>'}</div></div>
      </div>

      ${section('timing &amp; activity')}
      <div class="stat-grid">
        <div class="card"><h3>by time control</h3><div class="bars">${barsFromMap(tcMap)}</div></div>
        <div class="card"><h3>by time of day</h3><div class="bars">${tod.map(b => barRow(b.lab, scorePct(b.w, b.l, b.d), b.n)).join('')}</div></div>
        <div class="card"><h3>by day of week</h3><div class="bars">${dow.map(b => barRow(b.lab, scorePct(b.w, b.l, b.d), b.n)).join('')}</div></div>
        <div class="card"><h3>by game length</h3>
          <div class="bars">${len.map(b => barRow(b.lab, scorePct(b.w, b.l, b.d), b.n)).join('')}</div>
          <div style="margin-top:10px">${metric('longest', Math.ceil(longest.ply / 2) + ' moves vs ' + longest.oppName)}${metric('shortest', Math.ceil(shortest.ply / 2) + ' moves vs ' + shortest.oppName)}</div>
        </div>
      </div>

      ${section('progress')}
      <div class="stat-grid">
        <div class="card"><h3>${ratingTc} rating over time</h3>
          <div class="chart">${lineChart(ratingPts)}</div>
          <div style="margin-top:8px">${metric('peak / low', (peakR || '–') + ' / ' + (lowR || '–'))}${metric('net / volatility', signed(netR) + ' / ±' + std(ratingPts))}</div>
        </div>
        <div class="card"><h3>score % by month</h3><div class="bars">${months.map(m => barRow(m.slice(2), scorePct(monthMap[m].w, monthMap[m].l, monthMap[m].d), monthMap[m].n)).join('')}</div></div>
        <div class="card"><h3>games per month</h3><div class="bars">${(() => { const mx = Math.max(...months.map(m => monthMap[m].n), 1); return months.map(m => countBarRow(m.slice(2), monthMap[m].n, mx)).join(''); })()}</div>
          <p class="note" style="margin-top:6px">${all.n} games over ${months.length} month${months.length > 1 ? 's' : ''}</p></div>
        <div class="card"><h3>frequent opponents</h3>${topOpps.length ? `<div class="row-list" style="border-top:none">${topOpps.map(o => `<div class="row static" style="grid-template-columns:1fr 70px auto;padding:8px 0"><span class="r-name">${o.name}</span>${wldBar(o.w, o.l, o.d)}${wldText(o.w, o.l, o.d)}</div>`).join('')}</div>` : '<span class="empty">no repeat opponents</span>'}</div>
      </div>

      ${section('engine')}
      <div class="card" style="margin-top:4px">
        <h3>accuracy by phase · stockfish</h3>
        <p class="note" style="margin-top:0">analyzes your moves to measure average centipawn loss in the opening, middlegame, and endgame. heavy — runs in the background and caches results.</p>
        <div id="phaseBody"></div>
        <button class="btn" id="phaseRun" style="margin-top:12px">analyze ${Math.min(15, g.length)} recent games</button>
      </div>`;

    document.getElementById('phaseRun').addEventListener('click', () => runPhaseQuality(g));
    renderPhaseCached(g);
  }

  // like groupBy but keeps a .name on each bucket
  function groupByNamed(games, keyFn) {
    const m = {};
    for (const x of games) { const k = keyFn(x); if (k == null) continue; (m[k] = m[k] || Object.assign(mk(), { name: k })); tally(m[k], x.result); }
    return m;
  }

  function sideRow(label, a) {
    return `<div style="margin-bottom:12px">
      <div style="display:flex;justify-content:space-between;font-size:0.85rem;margin-bottom:5px">
        <span class="r-sub">${label}</span>${wldText(a.w, a.l, a.d)}</div>
      ${wldBar(a.w, a.l, a.d)}</div>`;
  }
  function barsFromMap(map) {
    return Object.entries(map).sort((a, b) => b[1].n - a[1].n)
      .map(([k, v]) => barRow(k, scorePct(v.w, v.l, v.d), v.n)).join('');
  }
  function barRow(label, pct, n) {
    return `<div class="bar-row"><span class="bl">${label}</span>
      <div class="bar-track"><div class="bar-val" style="width:${pct}%"></div></div>
      <span class="bn">${pct}% · ${n}</span></div>`;
  }
  function countBarRow(label, n, max) {
    return `<div class="bar-row"><span class="bl">${label}</span>
      <div class="bar-track"><div class="bar-val" style="width:${Math.round(n / max * 100)}%"></div></div>
      <span class="bn">${n}</span></div>`;
  }
  function lineChart(vals) {
    if (vals.length < 2) return '<span class="empty">not enough data</span>';
    const w = 300, h = 90, pad = 6;
    const min = Math.min(...vals), max = Math.max(...vals);
    const range = (max - min) || 1;
    const pts = vals.map((v, i) => {
      const x = pad + (i / (vals.length - 1)) * (w - 2 * pad);
      const y = pad + (1 - (v - min) / range) * (h - 2 * pad);
      return [x, y];
    });
    const d = pts.map((p, i) => (i ? 'L' : 'M') + p[0].toFixed(1) + ' ' + p[1].toFixed(1)).join(' ');
    return `<svg viewBox="0 0 ${w} ${h}" preserveAspectRatio="none">
      <path class="line" d="${d}"/>
      <text class="lbl" x="${pad}" y="11">${max}</text>
      <text class="lbl" x="${pad}" y="${h - 1}">${min}</text>
    </svg>`;
  }

  /* ── phase quality (opt-in engine job) ──────────────────────────────── */
  function phaseKey(id) { return 'ph:' + id; }
  function getCachedPhase(id) { try { const v = localStorage.getItem(phaseKey(id)); return v ? JSON.parse(v) : null; } catch (e) { return null; } }

  function renderPhaseCached(games) {
    const el = document.getElementById('phaseBody');
    if (!el) return;
    const cached = games.map(g => getCachedPhase(g.id)).filter(Boolean);
    if (!cached.length) { el.innerHTML = '<span class="note">not analyzed yet.</span>'; return; }
    const sum = { o: [0, 0], m: [0, 0], e: [0, 0] };
    for (const c of cached) {
      sum.o[0] += c.o[0]; sum.o[1] += c.o[1];
      sum.m[0] += c.m[0]; sum.m[1] += c.m[1];
      sum.e[0] += c.e[0]; sum.e[1] += c.e[1];
    }
    const avg = p => p[1] ? Math.round(p[0] / p[1]) : 0;
    const acc = cpl => Math.max(0, Math.min(100, Math.round(100 * Math.exp(-cpl / 300))));
    const phRow = (label, p) => {
      const a = avg(p);
      return `<div class="bar-row" style="grid-template-columns:90px 1fr 90px">
        <span class="bl">${label}</span>
        <div class="bar-track"><div class="bar-val" style="width:${acc(a)}%"></div></div>
        <span class="bn">${a} cpl · ${acc(a)}%</span></div>`;
    };
    el.innerHTML = `<div class="note" style="margin-bottom:8px">${cached.length} games analyzed · lower centipawn loss (cpl) = better</div>
      <div class="bars">${phRow('opening', sum.o)}${phRow('middlegame', sum.m)}${phRow('endgame', sum.e)}</div>`;
  }

  async function runPhaseQuality(games) {
    const btn = document.getElementById('phaseRun');
    const el = document.getElementById('phaseBody');
    if (!App.engine.isReady()) { el.innerHTML = '<span class="note">engine still loading — try again in a moment.</span>'; return; }
    phaseJob = { abort: false };
    const job = phaseJob;
    btn.disabled = true;
    // pick newest games not yet cached, up to 15
    const todo = games.filter(g => !getCachedPhase(g.id) && g.san.length >= 6).slice(0, 15);
    if (!todo.length) { btn.disabled = false; renderPhaseCached(games); return; }
    const prog = document.createElement('div');
    prog.className = 'progress';
    prog.innerHTML = `<span class="spinner"></span><span id="phTxt">analyzing…</span><div class="progress-track"><div class="progress-val" id="phBar"></div></div>`;
    el.innerHTML = ''; el.appendChild(prog);

    const DEPTH = 12;
    for (let gi = 0; gi < todo.length; gi++) {
      if (job.abort) break;
      const rec = todo[gi];
      const phase = await analyzeGamePhases(rec, DEPTH, job, (ply, total) => {
        document.getElementById('phTxt') && (document.getElementById('phTxt').textContent = `game ${gi + 1}/${todo.length} · move ${ply}/${total}`);
        document.getElementById('phBar') && (document.getElementById('phBar').style.width = ((gi + ply / total) / todo.length * 100) + '%');
      });
      if (phase && !job.abort) { try { localStorage.setItem(phaseKey(rec.id), JSON.stringify(phase)); } catch (e) {} }
    }
    if (job.abort) return;
    btn.disabled = false;
    renderPhaseCached(games);
  }

  // returns {o:[lossSum,count], m:[...], e:[...]} for the player's own moves
  async function analyzeGamePhases(rec, depth, job, onProg) {
    const c = new Chess();
    const fens = [START_FEN];
    for (const san of rec.san) { const mv = c.move(san, { sloppy: true }); if (!mv) break; fens.push(c.fen()); }
    // eval each position (white POV)
    const evalsWhite = new Array(fens.length).fill(null);
    for (let i = 0; i < fens.length; i++) {
      if (job.abort) return null;
      const stm = fens[i].split(' ')[1];
      const cp = await App.engine.evalSingle(fens[i], depth);
      evalsWhite[i] = cp === null ? 0 : (stm === 'w' ? cp : -cp);
      onProg && onProg(i, fens.length);
    }
    const myWhite = rec.color === 'w';
    const out = { o: [0, 0], m: [0, 0], e: [0, 0] };
    for (let ply = 0; ply < fens.length - 1; ply++) {
      const moverWhite = (ply % 2 === 0);
      if (moverWhite !== myWhite) continue;          // only my moves
      const before = evalsWhite[ply], after = evalsWhite[ply + 1];
      let loss = moverWhite ? (before - after) : (after - before);
      loss = Math.max(0, Math.min(1000, loss));      // clamp
      const moveNo = Math.floor(ply / 2) + 1;
      const bucket = moveNo <= 10 ? out.o : moveNo <= 25 ? out.m : out.e;
      bucket[0] += loss; bucket[1]++;
    }
    return out;
  }

  /* ════════════════════════════ ROUTER ═════════════════════════════════ */
  let keyHandler = null;
  let phaseJob = { abort: false };
  const routes = { '': viewHome, '/': viewHome, '/analysis': viewAnalysis, '/openings': viewOpenings, '/stats': viewStats, '/puzzles': viewPuzzles };

  function router() {
    // cleanup from previous view
    phaseJob.abort = true;     // cancel any running phase-quality job
    analysisAbort.aborted = true;   // cancel any running game-review sweep
    App.engine.stop();
    if (keyHandler) { document.removeEventListener('keydown', keyHandler); keyHandler = null; }

    const hash = location.hash.replace(/^#/, '') || '/';
    const view = routes[hash] || viewHome;
    const onHome = hash === '/' || hash === '';
    const back = document.getElementById('backHome');
    if (back) back.style.display = onHome ? 'none' : '';
    appEl().innerHTML = '';
    view();
  }

  window.addEventListener('hashchange', router);

  // ── boot ──
  document.title = App.USERNAME ? App.USERNAME + ' · chess' : 'chess dashboard';
  App.engine.init();   // start engine loading in the background immediately
  router();
})();
