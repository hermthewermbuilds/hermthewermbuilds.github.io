/* ════════════════════════════════════════════════════════════════════════
   core.js — namespace, data layer, engine, board
   No build step, no ES modules (must work from file://). Everything hangs
   off window.App.
   ════════════════════════════════════════════════════════════════════════ */
window.App = window.App || {};

App.DEFAULT_USERNAME = 'MagnusCarlsen';   // opens on Magnus by default; visitors can change it
App.USERNAME = localStorage.getItem('cc:username') || App.DEFAULT_USERNAME;

// Persist a new chess.com username and reload so every view refetches for it.
// Returns false (no-op) when the name is empty or unchanged.
App.setUsername = function (name) {
  name = (name || '').trim().replace(/^@/, '');
  if (!name || name.toLowerCase() === App.USERNAME.toLowerCase()) return false;
  localStorage.setItem('cc:username', name);
  App.USERNAME = name;
  return true;
};
App.CHESS_COM = 'https://api.chess.com/pub';
App.SF_CDN = 'https://cdn.jsdelivr.net/npm/stockfish.js@10.0.2/stockfish.js';
App.SF_SRI = 'sha384-VtbI9eXlyH0iLETxBo+yJZD0egEZcin9R4ntQlcrrKjRYSTQmdhoiY/jGV9SGw4Q';
App.MONTHS_BACK = 12;

/* ── util ──────────────────────────────────────────────────────────────── */
App.util = (function () {
  const cap = s => s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
  const pct = (n, d) => d ? Math.round((n / d) * 100) : 0;

  // normalize a chess.com result code into win/loss/draw
  const DRAW = new Set(['agreed','repetition','stalemate','insufficient','50move','timevsinsufficient']);
  function outcome(resultCode) {
    if (resultCode === 'win') return 'win';
    if (DRAW.has(resultCode)) return 'draw';
    return 'loss';
  }

  // fast SAN extraction from a chess.com PGN (no legality needed for the tree)
  function pgnToSan(pgn) {
    if (!pgn) return [];
    const movetext = pgn
      .replace(/\[[^\]]*\]/g, '')        // headers
      .replace(/\{[^}]*\}/g, '')         // { } comments (incl clocks)
      .replace(/\([^)]*\)/g, '')         // ( ) variations
      .replace(/\$\d+/g, '')             // NAGs
      .replace(/\d+\.(\.\.)?/g, '')      // move numbers
      .replace(/(1-0|0-1|1\/2-1\/2|\*)/g, '') // results
      .trim();
    return movetext ? movetext.split(/\s+/).filter(Boolean) : [];
  }

  function headerVal(pgn, key) {
    const m = pgn && pgn.match(new RegExp('\\[' + key + ' "([^"]*)"\\]'));
    return m ? m[1] : null;
  }

  // turn a chess.com ECOUrl into a readable opening name
  function openingFromUrl(url) {
    if (!url) return null;
    const slug = url.split('/openings/')[1];
    if (!slug) return null;
    // strip trailing move list like "...-2.Nf3-d6"
    let name = slug.split(/-\d+\./)[0];
    name = decodeURIComponent(name).replace(/-/g, ' ').trim();
    return name || null;
  }
  // coarse family = first chunk before a comma/variation keyword
  function openingFamily(name) {
    if (!name) return 'unknown';
    const stop = name.search(/\b(variation|gambit accepted|gambit declined|defense|defence|attack|system|opening|game)\b/i);
    // keep up to and including the first structural keyword for a sensible family
    let fam = name;
    const words = name.split(' ');
    fam = words.slice(0, Math.min(words.length, 3)).join(' ');
    return fam;
  }

  function fmtEval(cpWhite) {
    if (cpWhite === null || cpWhite === undefined) return '–';
    if (cpWhite >= 9000) return 'M';
    if (cpWhite <= -9000) return '-M';
    const v = cpWhite / 100;
    return (v >= 0 ? '+' : '') + v.toFixed(2);
  }

  return { cap, pct, outcome, pgnToSan, headerVal, openingFromUrl, openingFamily, fmtEval };
})();

/* ── data layer: fetch + cache chess.com archives ─────────────────────────
   Compact game record:
   { id, end, tc, rated, color:'w'|'b', myRating, oppRating, oppName,
     result:'win'|'loss'|'draw', resultRaw, eco, opening, family,
     san:[...], ply }
   ──────────────────────────────────────────────────────────────────────── */
App.data = (function () {
  const U = App.util;
  let _games = null;          // flat array, newest first
  let _loading = null;        // in-flight promise

  function cacheKey(monthUrl) { return 'cc2:' + App.USERNAME + ':' + monthUrl.split('/games/')[1]; }

  function parseMonth(json) {
    const me = App.USERNAME.toLowerCase();
    return (json.games || []).map(g => {
      const white = g.white || {}, black = g.black || {};
      const isWhite = (white.username || '').toLowerCase() === me;
      const my = isWhite ? white : black;
      const opp = isWhite ? black : white;
      const opening = U.openingFromUrl(U.headerVal(g.pgn, 'ECOUrl'));
      const san = U.pgnToSan(g.pgn);
      return {
        id: g.url,
        end: g.end_time || 0,
        tc: g.time_class || 'unknown',
        timeControl: g.time_control || '',
        rated: !!g.rated,
        color: isWhite ? 'w' : 'b',
        myRating: my.rating || null,
        oppRating: opp.rating || null,
        oppName: opp.username || '?',
        result: U.outcome(my.result),
        resultRaw: my.result || '',
        oppResultRaw: opp.result || '',
        eco: U.headerVal(g.pgn, 'ECO'),
        opening: opening,
        family: U.openingFamily(opening),
        san: san,
        ply: san.length
      };
    });
  }

  async function fetchJSON(url) {
    const r = await fetch(url, { headers: { Accept: 'application/json' } });
    if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + url);
    return r.json();
  }

  async function loadAll(onProgress) {
    if (_games) return _games;
    if (_loading) return _loading;
    _loading = (async () => {
      const arch = await fetchJSON(`${App.CHESS_COM}/player/${App.USERNAME}/games/archives`);
      const months = (arch.archives || []).slice(-App.MONTHS_BACK);
      const nowKey = new Date().toISOString().slice(0, 7).replace('-', '/'); // YYYY/MM
      const all = [];
      let done = 0;
      for (const monthUrl of months) {
        const isCurrent = monthUrl.endsWith(nowKey);
        const key = cacheKey(monthUrl);
        let recs = null;
        if (!isCurrent) {
          try { const c = localStorage.getItem(key); if (c) recs = JSON.parse(c); } catch (e) {}
        }
        if (!recs) {
          try {
            const json = await fetchJSON(monthUrl);
            recs = parseMonth(json);
            if (!isCurrent) { try { localStorage.setItem(key, JSON.stringify(recs)); } catch (e) {} }
          } catch (e) { recs = []; }
        }
        all.push(...recs);
        done++;
        onProgress && onProgress(done, months.length, all.length);
      }
      all.sort((a, b) => b.end - a.end);
      _games = all;
      return all;
    })();
    return _loading;
  }

  function clearCache() {
    Object.keys(localStorage).filter(k => /^cc2?:/.test(k) && k.includes(App.USERNAME)).forEach(k => localStorage.removeItem(k));
    _games = null; _loading = null;
  }

  async function profile() {
    const [p, s] = await Promise.all([
      fetchJSON(`${App.CHESS_COM}/player/${App.USERNAME}`),
      fetchJSON(`${App.CHESS_COM}/player/${App.USERNAME}/stats`)
    ]);
    return { profile: p, stats: s };
  }

  return { loadAll, clearCache, profile, fetchJSON, get games() { return _games; } };
})();

/* ── engine: single Stockfish worker, instant multi-line analysis ─────────── */
App.engine = (function () {
  let live = null, ready = false, src = null;
  let infoCb = null;          // live streaming callback
  let curToken = 0;
  let evalJob = null;         // one-shot eval job: { onInfo(p), onDone() }

  function setStatus(txt, cls) {
    const el = document.getElementById('engineStatus');
    if (el) { el.textContent = 'engine: ' + txt; el.className = 'engine-status ' + (cls || ''); }
  }

  function parseInfo(line) {
    const depth = +(line.match(/\bdepth (\d+)/)?.[1] ?? 0);
    const mpv = +(line.match(/\bmultipv (\d+)/)?.[1] ?? 1);
    const cpM = line.match(/\bscore cp (-?\d+)/);
    const mateM = line.match(/\bscore mate (-?\d+)/);
    const pvM = line.match(/ pv (.+?)\s*$/);
    const nps = +(line.match(/\bnps (\d+)/)?.[1] ?? 0);
    const pv = pvM ? pvM[1].trim() : '';
    if (!pv || pv === '(none)') return null;
    return {
      depth, mpv,
      cp: cpM ? +cpM[1] : null,
      mate: mateM ? +mateM[1] : null,
      pv, nps
    };
  }

  async function boot() {
    setStatus('loading…', 'loading');
    // Subresource integrity: reject the download if the CDN ever serves bytes
    // that don't match the pinned hash of stockfish.js@10.0.2.
    src = await fetch(App.SF_CDN, { integrity: App.SF_SRI }).then(r => r.text());
    const w = new Worker(URL.createObjectURL(new Blob([src], { type: 'application/javascript' })));
    w.onerror = e => console.error('SF error', e.message);
    await new Promise((res, rej) => {
      let phase = 'uci';
      w.onmessage = e => {
        if (typeof e.data !== 'string') return;
        const m = e.data.trim();
        if (phase === 'uci' && m === 'uciok') { phase = 'ready'; w.postMessage('setoption name Hash value 64'); w.postMessage('isready'); }
        else if (phase === 'ready' && m === 'readyok') res();
      };
      w.postMessage('uci');
      setTimeout(() => rej(new Error('engine timeout')), 20000);
    });
    w.onmessage = e => {
      const msg = e.data;
      if (typeof msg !== 'string') return;
      if (msg.startsWith('info')) {
        const p = parseInfo(msg);
        if (!p) return;
        if (evalJob) evalJob.onInfo(p);
        else if (infoCb) infoCb(p);
      } else if (msg.startsWith('bestmove')) {
        if (evalJob) { const j = evalJob; evalJob = null; j.onDone(); }
      }
    };
    live = w; ready = true;
    setStatus('ready', 'ready');
  }

  let initPromise = null;
  function init() {
    if (ready) return Promise.resolve(true);
    if (initPromise) return initPromise;
    initPromise = boot().then(() => true).catch(e => {
      console.error('engine init failed', e); setStatus('failed', 'failed'); return false;
    });
    return initPromise;
  }

  // Analyze one FEN. onInfo(parsed, token) streams updates. Returns token.
  function analyze(fen, { depth = 22, multiPv = 3 } = {}, onInfo) {
    if (!ready || !live) return -1;
    const token = ++curToken;
    live.postMessage('stop');
    infoCb = (p) => { if (token === curToken) onInfo && onInfo(p, token); };
    live.postMessage('setoption name MultiPV value ' + multiPv);
    live.postMessage('position fen ' + fen);
    live.postMessage('go depth ' + depth);
    return token;
  }

  function stop() { if (live) { curToken++; live.postMessage('stop'); infoCb = null; } }
  function isReady() { return ready; }

  // Single-line eval to a fixed depth. Resolves cp from side-to-move POV.
  function evalSingle(fen, depth) {
    return new Promise(resolve => {
      if (!ready || !live) return resolve(null);
      curToken++; infoCb = null; live.postMessage('stop');
      let cp = null;
      evalJob = {
        onInfo(p) { if (p.mpv !== 1) return; if (p.mate !== null) cp = p.mate > 0 ? 999900 : -999900; else if (p.cp !== null) cp = p.cp; },
        onDone() { resolve(cp); }
      };
      live.postMessage('setoption name MultiPV value 1');
      live.postMessage('position fen ' + fen);
      live.postMessage('go depth ' + depth);
    });
  }

  // Two-line eval. opts = { depth } or { movetime } (ms). Resolves
  // { 1:{cp,mate,move}, 2:{...}|null } from side-to-move POV.
  function evalDetailed(fen, opts) {
    const go = opts && opts.movetime ? 'go movetime ' + opts.movetime : 'go depth ' + ((opts && opts.depth) || 13);
    return new Promise(resolve => {
      if (!ready || !live) return resolve(null);
      curToken++; infoCb = null; live.postMessage('stop');
      const mv = { 1: null, 2: null };
      evalJob = {
        onInfo(p) { if (p.mpv === 1 || p.mpv === 2) mv[p.mpv] = { cp: p.cp, mate: p.mate, move: (p.pv || '').split(' ')[0] }; },
        onDone() { resolve(mv); }
      };
      live.postMessage('setoption name MultiPV value 2');
      live.postMessage('position fen ' + fen);
      live.postMessage(go);
    });
  }

  /* ── parallel review pool: extra workers that evaluate positions in
     parallel, so a full-game review uses every available core ─────────────── */
  let pool = [], poolPromise = null;

  function spawnReviewWorker() {
    return new Promise((resolve, reject) => {
      if (!src) return reject(new Error('engine src not loaded'));
      const w = new Worker(URL.createObjectURL(new Blob([src], { type: 'application/javascript' })));
      let phase = 'uci';
      w.onmessage = e => {
        const m = ('' + e.data).trim();
        if (phase === 'uci' && m === 'uciok') { phase = 'ready'; w.postMessage('setoption name Hash value 16'); w.postMessage('setoption name MultiPV value 2'); w.postMessage('ucinewgame'); w.postMessage('isready'); }
        // warm up with a throwaway search — the first `go` otherwise returns empty
        else if (phase === 'ready' && m === 'readyok') { phase = 'warm'; w.postMessage('position startpos'); w.postMessage('go movetime 40'); }
        else if (phase === 'warm' && m.startsWith('bestmove')) { phase = 'done'; resolve(makeReviewHandle(w)); }
      };
      w.postMessage('uci');
      setTimeout(() => reject(new Error('worker timeout')), 20000);
    });
  }

  function makeReviewHandle(w) {
    let resolveJob = null, lines = null;
    w.onmessage = e => {
      const m = e.data; if (typeof m !== 'string') return;
      if (m.startsWith('info')) { const p = parseInfo(m); if (p && lines && (p.mpv === 1 || p.mpv === 2)) lines[p.mpv] = { cp: p.cp, mate: p.mate, move: (p.pv || '').split(' ')[0] }; }
      else if (m.startsWith('bestmove')) { if (resolveJob) { const r = resolveJob; resolveJob = null; r(lines); } }
    };
    return {
      eval(fen, opts) {
        return new Promise(res => {
          lines = { 1: null, 2: null }; resolveJob = res;
          w.postMessage('position fen ' + fen);
          w.postMessage(opts.movetime ? 'go movetime ' + opts.movetime : 'go depth ' + (opts.depth || 13));
        });
      },
      terminate() { try { w.terminate(); } catch (e) {} }
    };
  }

  // pre-create the pool (idempotent). Sized to leave the live worker + UI a core.
  function warmPool() {
    if (poolPromise) return poolPromise;
    const n = Math.max(1, Math.min((navigator.hardwareConcurrency || 4) - 1, 4));
    poolPromise = Promise.all(Array.from({ length: n }, () => spawnReviewWorker().catch(() => null)))
      .then(ws => { pool = ws.filter(Boolean); });
    return poolPromise;
  }

  // Evaluate every fen, distributing work across the pool. Falls back to the
  // live worker if the pool can't be created. Resolves array of {1,2} lines.
  async function poolEvalAll(fens, opts, onProgress, signal) {
    await warmPool();
    const results = new Array(fens.length).fill(null);
    let nextIdx = 0, done = 0;
    if (!pool.length) {
      for (let i = 0; i < fens.length; i++) {
        if (signal && signal.aborted) return null;
        results[i] = await evalDetailed(fens[i], opts);
        done++; onProgress && onProgress(done, fens.length);
      }
      return signal && signal.aborted ? null : results;
    }
    async function run(h) {
      while (true) {
        if (signal && signal.aborted) return;
        const i = nextIdx++; if (i >= fens.length) return;
        results[i] = await h.eval(fens[i], opts);
        done++; onProgress && onProgress(done, fens.length);
      }
    }
    await Promise.all(pool.map(run));
    return signal && signal.aborted ? null : results;
  }

  function poolSize() { return pool.length; }

  return { init, analyze, evalSingle, evalDetailed, warmPool, poolEvalAll, poolSize, stop, isReady, setStatus };
})();

/* ── board: custom renderer — solid silhouette pieces, drag, engine arrows ── */
App.board = (function () {
  const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
  const FILES = ['a','b','c','d','e','f','g','h'];
  const SVGNS = 'http://www.w3.org/2000/svg';
  // fallback solid figurine glyphs (used only if neo images fail to load)
  const GLYPH = { K:'♚︎', Q:'♛︎', R:'♜︎', B:'♝︎', N:'♞︎', P:'♟︎' };

  // chess.com "neo" piece set. The preview sandbox CSP blocks external <img>,
  // so we fetch the bytes and hand the board blob: URLs instead.
  const NEO_BASE = 'https://images.chesscomfiles.com/chess-themes/pieces/neo/150/';
  const PIECES = ['wK','wQ','wR','wB','wN','wP','bK','bQ','bR','bB','bN','bP'];
  const pieceSrc = {};     // 'wK' -> blob URL
  let piecesLoaded = false;
  const ccCode = p => p[0] + p[1].toLowerCase();   // 'wK' -> 'wk'

  async function preloadPieces(onProgress) {
    if (piecesLoaded) { onProgress && onProgress(PIECES.length, PIECES.length); return true; }
    let done = 0, ok = true;
    await Promise.all(PIECES.map(async p => {
      try {
        const r = await fetch(NEO_BASE + ccCode(p) + '.png');
        if (r.ok) pieceSrc[p] = URL.createObjectURL(await r.blob());
        else ok = false;
      } catch (e) { ok = false; }
      done++; onProgress && onProgress(done, PIECES.length);
    }));
    piecesLoaded = ok;
    return ok;
  }

  function pieceHTML(piece, cls) {
    const src = pieceSrc[piece];
    return src
      ? `<img class="pc${cls ? ' ' + cls : ''}" src="${src}" draggable="false" alt="">`
      : `<span class="pc ${piece[0]}${cls ? ' ' + cls : ''}">${GLYPH[piece[1]]}</span>`;
  }

  function create(el, opts = {}) {
    el.classList.add('board-wrap');
    const grid = document.createElement('div');
    grid.className = 'board';
    const svg = document.createElementNS(SVGNS, 'svg');
    svg.setAttribute('class', 'arrows');
    svg.setAttribute('viewBox', '0 0 8 8');
    svg.setAttribute('preserveAspectRatio', 'none');
    svg.innerHTML =
      '<defs><marker id="ah" markerWidth="3.2" markerHeight="3.2" refX="2" refY="1.6" orient="auto">' +
      '<path d="M0,0 L3.2,1.6 L0,3.2 z" fill="currentColor"/></marker></defs><g class="arrowlayer"></g>';
    el.appendChild(grid);
    el.appendChild(svg);

    const state = {
      grid, svg,
      orientation: opts.orientation || 'white',
      fen: START,
      onMove: opts.onMove || null,
      selectable: !!opts.onMove,
      sel: null, highlight: [], arrows: []
    };
    render(state);
    if (state.selectable) attachInput(state);

    return {
      setPosition(fen, highlight) { state.fen = fen; state.highlight = highlight || []; state.sel = null; render(state); drawArrows(state); },
      setArrows(arr) { state.arrows = arr || []; drawArrows(state); },
      flip() { state.orientation = state.orientation === 'white' ? 'black' : 'white'; render(state); drawArrows(state); },
      orientation() { return state.orientation; },
      setOrientation(o) { state.orientation = o; render(state); drawArrows(state); }
    };
  }

  function parseFen(fen) {
    const rows = fen.split(' ')[0].split('/');
    const map = {};
    for (let r = 0; r < 8; r++) {
      let file = 0;
      for (const ch of rows[r]) {
        if (/\d/.test(ch)) file += +ch;
        else { map[FILES[file] + (8 - r)] = (ch === ch.toUpperCase() ? 'w' : 'b') + ch.toUpperCase(); file++; }
      }
    }
    return map;
  }

  function render(state) {
    const placement = parseFen(state.fen);
    const ranks = state.orientation === 'white' ? [8,7,6,5,4,3,2,1] : [1,2,3,4,5,6,7,8];
    const files = state.orientation === 'white' ? FILES : FILES.slice().reverse();
    const hl = new Set(state.highlight);
    let html = '';
    for (const rank of ranks) {
      for (const f of files) {
        const sq = f + rank;
        const dark = (FILES.indexOf(f) + rank) % 2 === 0;
        const piece = placement[sq];
        const classes = ['sq', dark ? 'dark' : 'light'];
        if (hl.has(sq)) classes.push('hl');
        if (state.sel === sq) classes.push('sel');
        html += `<div class="${classes.join(' ')}" data-square="${sq}">`;
        if (piece) html += pieceHTML(piece);
        if (rank === (state.orientation === 'white' ? 1 : 8)) html += `<span class="coord file">${f}</span>`;
        if (f === (state.orientation === 'white' ? 'a' : 'h')) html += `<span class="coord rank">${rank}</span>`;
        html += `</div>`;
      }
    }
    state.grid.innerHTML = html;
  }

  // square center in 0..8 board units, accounting for orientation
  function squareXY(state, sq) {
    const f = FILES.indexOf(sq[0]), r = +sq[1];
    const col = state.orientation === 'white' ? f : 7 - f;
    const row = state.orientation === 'white' ? 8 - r : r - 1;
    return [col + 0.5, row + 0.5];
  }

  function drawArrows(state) {
    const layer = state.svg.querySelector('.arrowlayer');
    if (!layer) return;
    layer.innerHTML = (state.arrows || []).map(a => {
      const [x1, y1] = squareXY(state, a.from);
      const [x2, y2] = squareXY(state, a.to);
      const dx = x2 - x1, dy = y2 - y1, len = Math.hypot(dx, dy) || 1;
      const ux = dx / len, uy = dy / len;
      const sx = x1 + ux * 0.12, sy = y1 + uy * 0.12;       // start just off source center
      const ex = x2 - ux * 0.42, ey = y2 - uy * 0.42;       // stop short for the arrowhead
      return `<line x1="${sx.toFixed(2)}" y1="${sy.toFixed(2)}" x2="${ex.toFixed(2)}" y2="${ey.toFixed(2)}" ` +
        `stroke="currentColor" stroke-width="${a.w || 0.15}" stroke-linecap="round" ` +
        `marker-end="url(#ah)" opacity="${a.opacity != null ? a.opacity : 0.8}"/>`;
    }).join('');
  }

  function attachInput(state) {
    const grid = state.grid;
    let down = null, dragging = false, ghost = null;

    grid.addEventListener('pointerdown', e => {
      const sqEl = e.target.closest('.sq');
      if (!sqEl) return;
      const sq = sqEl.dataset.square;
      const placement = parseFen(state.fen);
      down = { sq, x: e.clientX, y: e.clientY, piece: placement[sq] };
      dragging = false;
      try { grid.setPointerCapture(e.pointerId); } catch (err) {}
    });

    grid.addEventListener('pointermove', e => {
      if (!down) return;
      if (!dragging && down.piece && Math.hypot(e.clientX - down.x, e.clientY - down.y) > 6) {
        dragging = true;
        const size = grid.querySelector('.sq').clientWidth;
        ghost = document.createElement('div');
        ghost.className = 'drag-piece';
        ghost.innerHTML = pieceHTML(down.piece);
        ghost.style.width = ghost.style.height = size + 'px';
        ghost.style.fontSize = (size * 0.82) + 'px';
        document.body.appendChild(ghost);
        const src = grid.querySelector(`.sq[data-square="${down.sq}"] .pc`);
        if (src) src.style.opacity = '0';
      }
      if (dragging && ghost) { ghost.style.left = e.clientX + 'px'; ghost.style.top = e.clientY + 'px'; }
    });

    grid.addEventListener('pointerup', e => {
      if (!down) return;
      const start = down; down = null;
      if (dragging) {
        dragging = false;
        if (ghost) { ghost.remove(); ghost = null; }
        const tEl = document.elementFromPoint(e.clientX, e.clientY);
        const tSq = tEl && tEl.closest('.sq');
        if (tSq && tSq.dataset.square !== start.sq) { state.sel = null; state.onMove && state.onMove(start.sq, tSq.dataset.square); }
        else render(state);   // snap back
      } else {
        const sq = start.sq;
        if (state.sel && state.sel !== sq) { const from = state.sel; state.sel = null; state.onMove && state.onMove(from, sq); }
        else if (state.sel === sq) { state.sel = null; render(state); }
        else { const p = parseFen(state.fen); if (p[sq]) { state.sel = sq; render(state); } }
      }
    });

    grid.addEventListener('pointercancel', () => {
      if (ghost) { ghost.remove(); ghost = null; }
      down = null; dragging = false; render(state);
    });
  }

  return { create, parseFen, preloadPieces };
})();
