/* PL brain, phone copy: keeps the page's data on the phone so the page opens with no network.
 *
 * Loaded as a plain script before the page's own scripts (bin/phone.py puts it in the head). It wraps window.fetch:
 * a same-origin GET for data/<name>.json next to the page is answered from the saved copy (Cache Storage
 * "plbrain-data-<version>"); every other fetch passes through untouched. Until a copy is saved those fetches wait,
 * while a first-run screen connects to the private repository and saves it, so the page itself needs no change.
 *
 * Source: localStorage "plbrain.source", else Shelf's "shelf.source" (same origin), else a form. The data is the folder
 * brain/ of that GitHub repository: brain/index.json lists every file with its size and sha256 (bin/phone.py data).
 * The token goes only into the Authorization header of requests to the GitHub API host; never into a URL, the
 * service worker, the cache or the console.
 * Remembered: "plbrain.data" = {version, built, files, cache, saved}. "plbrain.skipShelf" = 1 after Disconnect, so
 * Shelf's connection is not picked up again by itself (the form offers it instead).
 * If localStorage or Cache Storage does not work (private browsing), the data is loaded into memory for this visit.
 */
(function () {
  'use strict';
  if (window.__plbrainPhone) return;
  const K = { source: 'plbrain.source', data: 'plbrain.data', skip: 'plbrain.skipShelf', shelf: 'shelf.source' };
  const PREFIX = 'plbrain-data-';
  const FOLDER = 'brain/';
  const DEFAULTS = { owner: 'elanroth', repo: 'pdf-shelf-store', branch: 'main' };
  const WORKERS = 3, TRIES = 3, BACKOFF = [700, 2000, 5000], HEAD_MS = 20000, STALL_MS = 15000;

  const origFetch = window.fetch.bind(window);
  const base = new URL('./', location.href);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // ---------------------------------------------------------------- storage that may throw
  let lsOK = true;
  try { const t = '__plbrain_probe'; localStorage.setItem(t, '1'); localStorage.removeItem(t); } catch (e) { lsOK = false; }
  const load = (k) => { try { const v = localStorage.getItem(k); return v == null ? null : JSON.parse(v); } catch (e) { return null; } };
  const save = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch (e) { return false; } };
  const drop = (k) => { try { localStorage.removeItem(k); } catch (e) { /* ignore */ } };
  let memSource = null;                       // the source, when localStorage cannot keep it
  let memory = null;                          // name -> ArrayBuffer, when nothing can be saved
  async function cachesOK() {
    try {
      if (typeof caches === 'undefined') return false;
      const c = await caches.open(PREFIX + 'probe');
      await c.put(new Request(new URL('__probe', base).href), new Response('1'));
      await caches.delete(PREFIX + 'probe');
      return true;
    } catch (e) { return false; }
  }

  function getSource() {
    const own = load(K.source) || memSource;
    if (own && own.token) return own;
    if (!load(K.skip)) { const s = load(K.shelf); if (s && s.kind === 'github' && s.token) return s; }
    return null;
  }
  const shelfSource = () => { const s = load(K.shelf); return s && s.kind === 'github' && s.token ? s : null; };

  // ---------------------------------------------------------------- talking to GitHub
  class Fail extends Error { constructor(msg, kind, extra) { super(msg); this.kind = kind; Object.assign(this, extra || {}); } }
  const onlineNow = () => navigator.onLine !== false;
  const offlineFail = () => new Fail('This phone is offline. Connect once so the brain can be saved on it.', 'offline');
  const encPath = (p) => p.split('/').map(encodeURIComponent).join('/');

  // One request, no retries. Returns an ok Response or throws a Fail. Same call as Shelf's store.js.
  async function request(src, path, signal) {
    const api = /^https?:\/\//.test(src.api || '') ? src.api.replace(/\/+$/, '') : 'https://api.github.com'; // api: tests only
    const url = `${api}/repos/${encodeURIComponent(src.owner)}/${encodeURIComponent(src.repo)}` +
      `/contents/${encPath(FOLDER + path)}?ref=${encodeURIComponent(src.branch || 'main')}`;
    let res;
    try {
      res = await origFetch(url, {
        headers: { Authorization: `Bearer ${src.token}`, Accept: 'application/vnd.github.raw+json', 'X-GitHub-Api-Version': '2022-11-28' },
        cache: 'no-store', referrerPolicy: 'no-referrer', credentials: 'omit', signal,
      });
    } catch (e) {
      if (signal && signal.aborted && !signal.stalled) throw e;
      throw onlineNow() ? new Fail('The connection kept failing. Try again in a moment.', 'network') : offlineFail();
    }
    if (res.ok) return res;
    const st = res.status, h = (k) => res.headers.get(k);
    if (st === 401) throw new Fail('GitHub did not accept the token. It may have expired or been mistyped. Paste it again.', 'auth', { status: st });
    if (st === 403 || st === 429) {
      let body = ''; try { body = await res.text(); } catch (e) { /* ignore */ }
      const after = Number(h('retry-after')), reset = Number(h('x-ratelimit-reset'));
      if (h('x-ratelimit-remaining') === '0' || after > 0 || st === 429 || /rate limit/i.test(body)) {
        const until = after > 0 ? Date.now() + after * 1000 : reset > 0 ? reset * 1000 : Date.now() + 60000;
        const min = Math.max(1, Math.ceil((until - Date.now()) / 60000));
        throw new Fail(`GitHub is limiting requests for now. Try again in ${min === 1 ? 'a minute' : `about ${min} minutes`}.`, 'rate', { status: st });
      }
      throw new Fail('The token is not allowed to read that repository. Check the token and the repository.', 'auth', { status: st });
    }
    if (st === 404) {
      throw path === 'index.json'
        ? new Fail('The brain was not found there. Check owner, repository and branch, and that the token covers that repository.', 'auth', { status: st })
        : new Fail(`A file of the brain is missing from the repository (${path}). Try again in a few minutes.`, 'missing', { status: st });
    }
    if (st >= 500 || st === 408) throw new Fail('GitHub is not answering properly just now. Try again in a moment.', 'network', { status: st });
    throw new Fail(`GitHub answered with an unexpected error (${st}). Try again later.`, 'other', { status: st });
  }

  // The bytes of one file, with a timer that is reset by every chunk (a slow download is never cut off, a dead one is).
  async function fetchBytes(src, path) {
    const ctrl = new AbortController();
    let timer = null;
    const arm = (ms) => { clearTimeout(timer); timer = setTimeout(() => { ctrl.signal.stalled = true; ctrl.abort(); }, ms); };
    try {
      arm(HEAD_MS);
      const res = await request(src, path, ctrl.signal);
      arm(STALL_MS);
      if (!res.body || !res.body.getReader) return new Uint8Array(await res.arrayBuffer());
      const reader = res.body.getReader(), parts = [];
      let n = 0;
      for (;;) {
        let r;
        try { r = await reader.read(); } catch (e) {
          throw onlineNow() ? new Fail('The connection kept failing. Try again in a moment.', 'network') : offlineFail();
        }
        if (r.done) break;
        parts.push(r.value); n += r.value.length; arm(STALL_MS);
      }
      const out = new Uint8Array(n);
      let at = 0; for (const p of parts) { out.set(p, at); at += p.length; }
      return out;
    } finally { clearTimeout(timer); }
  }

  async function sha256(bytes) {
    const d = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    return Array.from(d, (b) => b.toString(16).padStart(2, '0')).join('');
  }

  // One file, checked. Network failures are retried TRIES times in a row; a wrong size or sha256 is fetched again,
  // and after TRIES wrong copies it fails. Auth, rate and missing fail at once.
  async function getFile(src, f) {
    let bad = 0, net = 0;
    for (;;) {
      let bytes;
      try { bytes = await fetchBytes(src, f.path); } catch (e) {
        if (e.kind === 'network' && ++net < TRIES) { await sleep(BACKOFF[net - 1]); continue; }
        throw e;
      }
      net = 0;
      if (bytes.length === f.size && (await sha256(bytes)) === f.sha256) return bytes;
      if (++bad >= TRIES) throw new Fail(`A file did not arrive intact ${TRIES} times (${f.path}). Try again later.`, 'checksum');
      await sleep(BACKOFF[bad - 1]);
    }
  }

  async function getIndex(src) {
    let net = 0;
    for (;;) {
      try {
        const bytes = await fetchBytes(src, 'index.json');
        const ix = JSON.parse(new TextDecoder().decode(bytes));
        if (!ix || !ix.version || !Array.isArray(ix.files) || !ix.files.length) throw new Fail('The list of files in the repository is damaged.', 'other');
        for (const f of ix.files) if (!/^data\/[\w.-]+\.json$/.test(f.path)) throw new Fail('The list of files in the repository is damaged.', 'other');
        return ix;
      } catch (e) {
        if (e instanceof SyntaxError) throw new Fail('The list of files in the repository is damaged.', 'other');
        if (e.kind === 'network' && ++net < TRIES) { await sleep(BACKOFF[net - 1]); continue; }
        throw e;
      }
    }
  }

  // Download every file of ix (WORKERS at a time). put(f, bytes) stores one. reuse(f) may return checked bytes already
  // on the phone (unchanged files in an update). onStep(done, total) after each file.
  async function downloadAll(src, ix, put, reuse, onStep) {
    const queue = ix.files.slice();
    let done = 0, failed = null;
    const worker = async () => {
      for (let f; !failed && (f = queue.shift());) {
        try {
          const bytes = (reuse && (await reuse(f))) || (await getFile(src, f));
          await put(f, bytes);
          onStep && onStep(++done, ix.files.length);
        } catch (e) { failed = failed || e; }
      }
    };
    await Promise.all(Array.from({ length: WORKERS }, worker));
    if (failed) throw failed;
  }

  const keyOf = (path) => new URL(path, base).href;
  const asResponse = (bytes) => new Response(bytes, { status: 200, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': String(bytes.length) } });

  async function saveSet(src, ix, onStep, old) {
    const name = PREFIX + ix.version;
    const cache = await caches.open(name);
    const oldCache = old && (await caches.has(old.cache)) ? await caches.open(old.cache) : null;
    const oldBy = {}; if (old) for (const f of old.files) oldBy[f.path] = f;
    const reuse = oldCache ? async (f) => {
      const o = oldBy[f.path];
      if (!o || o.sha256 !== f.sha256) return null;
      const r = await oldCache.match(keyOf(f.path));
      if (!r) return null;
      const b = new Uint8Array(await r.arrayBuffer());
      return b.length === f.size && (await sha256(b)) === f.sha256 ? b : null;
    } : null;
    try {
      await downloadAll(src, ix, (f, bytes) => cache.put(keyOf(f.path), asResponse(bytes)), reuse, onStep);
    } catch (e) {
      if (!old || old.cache !== name) await caches.delete(name).catch(() => {});
      throw e;
    }
    const rec = { version: ix.version, built: ix.built || '', files: ix.files, cache: name, saved: new Date().toISOString() };
    if (!save(K.data, rec)) { await caches.delete(name).catch(() => {}); throw new Fail('This browser cannot save the brain.', 'storage'); }
    return rec;
  }

  async function complete(rec) {
    try {
      if (!rec || !rec.cache || !Array.isArray(rec.files) || !(await caches.has(rec.cache))) return false;
      const have = new Set((await (await caches.open(rec.cache)).keys()).map((r) => r.url));
      return rec.files.every((f) => have.has(keyOf(f.path)));
    } catch (e) { return false; }
  }

  // ---------------------------------------------------------------- the fetch wrapper
  let current = null;                         // the plbrain.data record being served
  let resolveReady;
  const ready = new Promise((r) => { resolveReady = r; });

  function dataPath(input, init) {
    try {
      const req = typeof Request !== 'undefined' && input instanceof Request ? input : null;
      const method = String((init && init.method) || (req && req.method) || 'GET').toUpperCase();
      if (method !== 'GET') return null;
      const u = new URL(req ? req.url : String(input), document.baseURI);
      if (u.origin !== location.origin || !u.pathname.startsWith(base.pathname)) return null;
      const rest = decodeURIComponent(u.pathname.slice(base.pathname.length));
      return /^data\/[\w.-]+\.json$/.test(rest) ? rest : null;
    } catch (e) { return null; }
  }
  const notFound = () => new Response('{"message":"not in the saved copy"}', { status: 404, headers: { 'Content-Type': 'application/json' } });

  window.fetch = function (input, init) {
    const path = dataPath(input, init);
    if (!path) return origFetch(input, init);
    return ready.then(async () => {
      if (memory) return memory[path] ? asResponse(memory[path]) : notFound();
      try {
        const hit = await (await caches.open(current.cache)).match(keyOf(path));
        if (hit) return hit;
      } catch (e) { /* fall through */ }
      return notFound();
    });
  };

  // ---------------------------------------------------------------- screens
  const CSS = `
#pb-screen{position:fixed;inset:0;z-index:2147483000;background:var(--paper,#eef1f5);color:var(--ink,#17202c);overflow-y:auto;
  font:15px/1.55 var(--sans,system-ui,sans-serif);padding:calc(24px + env(safe-area-inset-top)) calc(18px + env(safe-area-inset-right)) calc(24px + env(safe-area-inset-bottom)) calc(18px + env(safe-area-inset-left))}
#pb-screen .pb-card{max-width:420px;margin:6vh auto 0;background:var(--card,#f7f9fb);border:1px solid var(--line,#cfd6df);border-radius:10px;padding:20px 18px}
#pb-screen h1{font-size:20px;margin:0 0 4px;font-weight:600}
#pb-screen .pb-sub{color:var(--ink-3,#5a6577);margin:0 0 14px;font-size:14px}
#pb-screen p{margin:0 0 12px;overflow-wrap:break-word}
#pb-screen .pb-msg{border-left:3px solid var(--t-no,#a2330d);background:var(--t-no-bg,#f7e2da);color:var(--ink,#17202c);padding:8px 10px;border-radius:0 6px 6px 0}
#pb-screen .pb-note{border-left-color:var(--accent,#2453c2);background:var(--accent-soft,rgba(36,83,194,.11))}
#pb-screen label{display:block;font-size:13px;color:var(--ink-2,#435063);margin:0 0 10px}
#pb-screen input{display:block;width:100%;margin-top:3px;padding:9px 10px;border:1px solid var(--line,#cfd6df);border-radius:7px;background:var(--paper,#eef1f5);
  color:var(--ink,#17202c);font:16px var(--sans,system-ui,sans-serif);min-width:0}
#pb-screen .pb-tok{display:flex;gap:6px;align-items:stretch;margin-top:3px}
#pb-screen .pb-tok input{margin:0;flex:1}
#pb-screen .pb-hint{font-size:13px;color:var(--ink-3,#5a6577);margin:2px 0 14px}
#pb-screen .pb-row{display:flex;gap:8px;flex-wrap:wrap;margin-top:6px}
#pb-screen button{font:inherit;font-size:15px;border-radius:7px;padding:9px 14px;cursor:pointer;border:1px solid var(--line,#cfd6df);background:var(--card,#f7f9fb);color:var(--ink,#17202c);min-height:44px}
#pb-screen button.pb-main{background:var(--accent,#2453c2);border-color:var(--accent,#2453c2);color:var(--accent-ink,#fff);font-weight:600}
#pb-screen .pb-tok button{min-width:64px;padding:0 10px}
#pb-screen .pb-bar{height:6px;border-radius:3px;background:var(--line-2,#dfe4ea);overflow:hidden;margin:10px 0 8px}
#pb-screen .pb-bar i{display:block;height:100%;width:0;background:var(--accent,#2453c2);transition:width .2s}
#pb-status{flex:none;font-size:12px;line-height:1.5;color:var(--ink-3,#5a6577);padding:7px 16px;border-top:1px solid var(--line,#cfd6df);overflow-wrap:anywhere}
#pb-status button{border:0;background:none;padding:0;margin:0;font:inherit;color:var(--accent,#2453c2);cursor:pointer;text-decoration:underline;text-underline-offset:2px}
#pb-status .pb-sep{margin:0 5px}
#pb-update{position:fixed;z-index:2147482000;left:50%;transform:translateX(-50%);bottom:calc(16px + env(safe-area-inset-bottom));width:max-content;max-width:calc(100vw - 24px);
  display:flex;align-items:center;gap:2px;background:var(--card,#f7f9fb);color:var(--ink,#17202c);border:1px solid var(--accent,#2453c2);border-radius:20px;
  box-shadow:0 2px 10px rgba(0,0,0,.18);font:13px/1.3 var(--sans,system-ui,sans-serif)}
#pb-update button{border:0;background:none;color:inherit;font:inherit;cursor:pointer;padding:9px 6px 9px 14px;min-height:36px;text-align:left}
#pb-update button.pb-x{padding:9px 12px 9px 6px;color:var(--ink-3,#5a6577)}
@media (max-width:760px){#pb-update{bottom:calc(54px + env(safe-area-inset-bottom))}}
/* iOS zooms into any field whose text is under 16px when it is tapped, and does not zoom back */
@media (pointer: coarse){#q,.filters select{font-size:16px}}
@media (display-mode: standalone){
  #top{padding-top:calc(8px + env(safe-area-inset-top));padding-left:calc(16px + env(safe-area-inset-left));padding-right:calc(16px + env(safe-area-inset-right))}
  #pb-status{padding-left:calc(16px + env(safe-area-inset-left));padding-right:calc(16px + env(safe-area-inset-right))}
}`;
  function addStyle() {
    if (document.getElementById('pb-style')) return;
    const s = document.createElement('style'); s.id = 'pb-style'; s.textContent = CSS;
    (document.head || document.documentElement).appendChild(s);
  }
  const domReady = () => new Promise((r) => (document.body ? r() : document.addEventListener('DOMContentLoaded', () => r(), { once: true })));
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

  let screen = null;
  let prefill = null;                         // owner, repo, branch of a connection that was refused
  async function showScreen(html) {
    await domReady(); addStyle();
    if (!screen) {
      screen = document.createElement('div'); screen.id = 'pb-screen';
      screen.setAttribute('role', 'dialog'); screen.setAttribute('aria-modal', 'true'); screen.setAttribute('aria-label', 'Save the brain on this phone');
      document.body.appendChild(screen);
    }
    screen.innerHTML = `<div class="pb-card"><h1>PL brain</h1><p class="pb-sub">Type theory, programming languages, databases</p>${html}</div>`;
    return screen;
  }
  function hideScreen() { if (screen) { screen.remove(); screen = null; } }

  function progress(done, total) {
    if (!screen) return;
    const t = screen.querySelector('.pb-prog'), b = screen.querySelector('.pb-bar i');
    if (t) t.textContent = `Saving the brain on this phone: ${done} of ${total}`;
    if (b) b.style.width = Math.round((100 * done) / total) + '%';
  }

  // The connect form. Resolves with the source once the person saves it.
  function askSource(message) {
    return new Promise((resolve) => {
      const prev = load(K.source) || memSource || prefill || {};
      const v = { ...DEFAULTS, ...prev };
      const shelf = shelfSource();
      showScreen(`
        ${message ? `<p class="pb-msg" role="alert">${esc(message)}</p>` : '<p>Connect to the private repository once. The brain is then saved on this phone and opens without a network.</p>'}
        <form class="pb-form" autocomplete="off">
          <label>Owner<input name="owner" value="${esc(v.owner)}" autocapitalize="off" autocorrect="off" spellcheck="false" required></label>
          <label>Repository<input name="repo" value="${esc(v.repo)}" autocapitalize="off" autocorrect="off" spellcheck="false" required></label>
          <label>Branch<input name="branch" value="${esc(v.branch || 'main')}" autocapitalize="off" autocorrect="off" spellcheck="false" required></label>
          <label for="pb-token">Token</label>
          <div class="pb-tok"><input id="pb-token" name="token" type="password" autocapitalize="off" autocorrect="off" spellcheck="false" autocomplete="off" required>
            <button type="button" class="pb-show" aria-pressed="false">Show</button></div>
          <p class="pb-hint">It is the same token Shelf uses. In Shelf, open Settings to copy it.</p>
          <div class="pb-row"><button type="submit" class="pb-main">Save on this phone</button>
          ${shelf ? '<button type="button" class="pb-shelf">Use Shelf\'s connection</button>' : ''}</div>
        </form>`).then((el) => {
        const form = el.querySelector('form'), tok = form.elements.token, show = el.querySelector('.pb-show');
        show.onclick = () => { const on = tok.type === 'password'; tok.type = on ? 'text' : 'password'; show.textContent = on ? 'Hide' : 'Show'; show.setAttribute('aria-pressed', String(on)); };
        const sh = el.querySelector('.pb-shelf');
        if (sh) sh.onclick = () => { drop(K.skip); drop(K.source); memSource = null; resolve(shelfSource()); };
        form.onsubmit = (e) => {
          e.preventDefault();
          const f = form.elements;
          const src = { kind: 'github', owner: f.owner.value.trim(), repo: f.repo.value.trim(), branch: f.branch.value.trim() || 'main', token: f.token.value.trim() };
          if (prev.api) src.api = prev.api; // tests only
          if (!src.owner || !src.repo || !src.token) return;
          if (!save(K.source, src)) memSource = src;
          resolve(src);
        };
      });
    });
  }

  function waitRetry(message, { form } = {}) {
    return new Promise((resolve) => {
      showScreen(`<p class="pb-msg" role="alert">${esc(message)}</p>
        <div class="pb-row"><button type="button" class="pb-main pb-retry">Try again</button>
        ${form ? '<button type="button" class="pb-change">Change the connection</button>' : ''}</div>`).then((el) => {
        el.querySelector('.pb-retry').onclick = () => resolve('retry');
        const c = el.querySelector('.pb-change'); if (c) c.onclick = () => resolve('form');
      });
    });
  }

  // ---------------------------------------------------------------- first run
  async function firstRun(canSave) {
    let message = null, wantForm = false;
    for (;;) {
      let src = wantForm ? null : getSource();
      if (!src) { src = await askSource(message); message = null; wantForm = false; }
      if (!onlineNow()) {
        const a = await waitRetry('This phone is offline. Connect once so the brain can be saved on it.', { form: true });
        wantForm = a === 'form'; continue;
      }
      await showScreen(`${canSave ? '' : '<p class="pb-msg pb-note">This browser cannot save the brain (private browsing does this). It is loaded from GitHub for this visit only.</p>'}
        <p class="pb-prog" aria-live="polite">${canSave ? 'Connecting…' : 'Loading…'}</p><div class="pb-bar"><i></i></div>`);
      try {
        const ix = await getIndex(src);
        progress(0, ix.files.length);
        if (canSave) {
          try {
            current = await saveSet(src, ix, progress, null);
            try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {}); } catch (e) { /* ignore */ }
            await removeOtherCaches(current.cache);
            hideScreen();
            return;
          } catch (e) { if (e.kind !== 'storage') throw e; canSave = false; }
        }
        const mem = {};
        await downloadAll(src, ix, (f, bytes) => { mem[f.path] = bytes; }, null, (d, t) => {
          const el = screen && screen.querySelector('.pb-prog'); if (el) el.textContent = `Loading the brain for this visit: ${d} of ${t}`;
          const b = screen && screen.querySelector('.pb-bar i'); if (b) b.style.width = Math.round((100 * d) / t) + '%';
        });
        memory = mem; current = { version: ix.version, built: ix.built || '', files: ix.files, memory: true };
        hideScreen();
        showBar('This browser cannot save the brain (private browsing does this). It is loaded for this visit only.');
        return;
      } catch (e) {
        const msg = e instanceof Fail ? e.message : 'Something went wrong while saving the brain. Try again.';
        if (e.kind === 'auth') {
          // forget the token (Shelf's too, for this app: the form offers it again), keep the rest for the form
          prefill = { ...src, token: '' }; drop(K.source); memSource = null; save(K.skip, 1);
          message = msg; wantForm = true; continue;
        }
        const a = await waitRetry(e.kind === 'offline' || !onlineNow() ? 'This phone is offline. Connect once so the brain can be saved on it.' : msg, { form: true });
        wantForm = a === 'form';
      }
    }
  }

  async function removeOtherCaches(keep) {
    try { for (const k of await caches.keys()) if (k.startsWith(PREFIX) && k !== keep) await caches.delete(k); } catch (e) { /* ignore */ }
  }

  // ---------------------------------------------------------------- later runs: look for a newer copy
  let checking = null;
  function checkForUpdate(manual) {
    if (checking) return checking;
    checking = (async () => {
      const src = getSource();
      if (!src || !current || current.memory) return 'none';
      if (!onlineNow()) return 'offline';
      const ix = await getIndex(src);
      if (ix.version === current.version) return 'same';
      const old = current;
      const rec = await saveSet(src, ix, null, old);
      current = rec;
      await removeOtherCaches(rec.cache);
      showUpdateBar();
      return 'new';
    })().then((r) => { checking = null; return r; }, (e) => { checking = null; if (manual) throw e; return 'failed'; });
    return checking;
  }

  // A small bar at the bottom; tap does onTap (if any), the cross dismisses it.
  function showBar(text, onTap) {
    domReady().then(() => {
      addStyle();
      const old = document.getElementById('pb-update'); if (old) old.remove();
      const bar = document.createElement('div'); bar.id = 'pb-update'; bar.setAttribute('role', 'status');
      bar.innerHTML = `<button type="button" class="pb-go">${esc(text)}</button><button type="button" class="pb-x" aria-label="Dismiss">✕</button>`;
      bar.querySelector('.pb-go').onclick = onTap || (() => bar.remove());
      bar.querySelector('.pb-x').onclick = () => bar.remove();
      document.body.appendChild(bar);
      renderStatus();
    });
  }
  const showUpdateBar = () => showBar('A newer copy is saved. Tap to reload.', () => location.reload());

  // ---------------------------------------------------------------- status line (bottom of the Find column)
  let statusNote = '';
  function fmtDate(iso) {
    const d = new Date(iso);
    if (!iso || isNaN(d)) return 'unknown date';
    return d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
  }
  function renderStatus() {
    if (!current) return;
    let el = document.getElementById('pb-status');
    if (!el) {
      const host = document.getElementById('find') || document.body;
      el = document.createElement('div'); el.id = 'pb-status'; el.setAttribute('aria-live', 'polite');
      host.appendChild(el);
    }
    const sep = '<span class="pb-sep" aria-hidden="true">·</span>';
    el.innerHTML = current.memory
      ? `Loaded for this visit only (this browser cannot save it) ${sep} built ${esc(fmtDate(current.built))}`
      : `Saved on this phone ${sep} built ${esc(fmtDate(current.built))} ${sep} <button type="button" class="pb-check">Check for a newer copy</button> ${sep} <button type="button" class="pb-disc">Disconnect</button>` +
        (statusNote ? ` <span class="pb-note">${esc(statusNote)}</span>` : '');
    const c = el.querySelector('.pb-check'), d = el.querySelector('.pb-disc');
    if (c) c.onclick = () => {
      statusNote = 'Checking…'; renderStatus();
      checkForUpdate(true).then((r) => {
        statusNote = r === 'same' ? 'This is the newest copy.' : r === 'new' ? '' : r === 'offline' ? 'This phone is offline.' : '';
        renderStatus();
      }, (e) => { statusNote = 'Could not check: ' + (e instanceof Fail ? e.message : 'something went wrong.'); renderStatus(); });
    };
    if (d) d.onclick = async () => {
      if (!confirm('Remove the saved brain and the connection from this phone? You will need the token again to save it.')) return;
      drop(K.source); drop(K.data); save(K.skip, 1); memSource = null;
      try { for (const k of await caches.keys()) if (k.startsWith(PREFIX)) await caches.delete(k); } catch (e) { /* ignore */ }
      location.reload();
    };
  }

  // ---------------------------------------------------------------- theme colour of the browser chrome
  function syncThemeColor() {
    try {
      const c = getComputedStyle(document.documentElement).getPropertyValue('--panel').trim();
      if (!c) return;
      for (const m of document.querySelectorAll('meta[name="theme-color"]')) m.setAttribute('content', c);
    } catch (e) { /* ignore */ }
  }

  // ---------------------------------------------------------------- start
  async function start() {
    const canSave = lsOK && (await cachesOK());
    const rec = canSave ? load(K.data) : null;
    if (rec && (await complete(rec))) {
      current = rec;
      resolveReady();
      // look for a newer copy once the page has drawn; a failure here is never shown
      setTimeout(() => { checkForUpdate(false); }, 1500);
    } else {
      if (rec) drop(K.data); // the saved copy was evicted or is incomplete
      await firstRun(canSave);
      resolveReady();
    }
    await domReady();
    renderStatus();
  }

  window.__plbrainPhone = { get current() { return current; }, checkForUpdate: () => checkForUpdate(true), ready };
  start().catch(() => { /* every failure is shown on the screen by firstRun */ });

  domReady().then(() => {
    addStyle(); syncThemeColor();
    new MutationObserver(syncThemeColor).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    try { matchMedia('(prefers-color-scheme: dark)').addEventListener('change', syncThemeColor); } catch (e) { /* old Safari */ }
  });

  if ('serviceWorker' in navigator && window.isSecureContext) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).catch(() => { /* the page still works online */ });
    });
  }
})();
