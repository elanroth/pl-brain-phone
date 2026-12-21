/* PL brain, phone copy: service worker (template; bin/phone.py fills in CONFIG).
 *
 * Keeps the page shell and the page's third-party files (KaTeX, d3, Google Fonts) in Cache "plbrain-shell-<version>",
 * so the installed app opens with no network. The data is not here: phone.js keeps it in "plbrain-data-<version>",
 * and this worker never deletes those caches. Requests to the GitHub API (or carrying an Authorization header) are
 * never touched, so the token never meets this worker's caches.
 *
 * Install: the shell files must all arrive (else this version does not install and the previous one stays in charge);
 * third-party files are best effort, and are also cached at first use. The Google Fonts stylesheet depends on the
 * browser that asks, so it is fetched here, in the phone's own browser, and every font file it names is cached too.
 * A new version takes over at once (skipWaiting) but the open page is never reloaded: it shows on the next start.
 */
const CONFIG = {
 "version": "e5e32f61a2ed",
 "shell": [
  "./",
  "index.html",
  "phone.js",
  "manifest.webmanifest",
  "icons/icon.svg",
  "icons/apple-touch-icon.png",
  "icons/icon-192.png",
  "icons/icon-512.png"
 ],
 "cdn": [
  "https://cdnjs.cloudflare.com/ajax/libs/KaTeX/0.16.11/katex.min.css",
  "https://cdnjs.cloudflare.com/ajax/libs/KaTeX/0.16.11/fonts/KaTeX_AMS-Regular.woff2",
  "https://cdnjs.cloudflare.com/ajax/libs/KaTeX/0.16.11/fonts/KaTeX_Caligraphic-Bold.woff2",
  "https://cdnjs.cloudflare.com/ajax/libs/KaTeX/0.16.11/fonts/KaTeX_Caligraphic-Regular.woff2",
  "https://cdnjs.cloudflare.com/ajax/libs/KaTeX/0.16.11/fonts/KaTeX_Fraktur-Bold.woff2",
  "https://cdnjs.cloudflare.com/ajax/libs/KaTeX/0.16.11/fonts/KaTeX_Fraktur-Regular.woff2",
  "https://cdnjs.cloudflare.com/ajax/libs/KaTeX/0.16.11/fonts/KaTeX_Main-Bold.woff2",
  "https://cdnjs.cloudflare.com/ajax/libs/KaTeX/0.16.11/fonts/KaTeX_Main-BoldItalic.woff2",
  "https://cdnjs.cloudflare.com/ajax/libs/KaTeX/0.16.11/fonts/KaTeX_Main-Italic.woff2",
  "https://cdnjs.cloudflare.com/ajax/libs/KaTeX/0.16.11/fonts/KaTeX_Main-Regular.woff2",
  "https://cdnjs.cloudflare.com/ajax/libs/KaTeX/0.16.11/fonts/KaTeX_Math-BoldItalic.woff2",
  "https://cdnjs.cloudflare.com/ajax/libs/KaTeX/0.16.11/fonts/KaTeX_Math-Italic.woff2",
  "https://cdnjs.cloudflare.com/ajax/libs/KaTeX/0.16.11/fonts/KaTeX_SansSerif-Bold.woff2",
  "https://cdnjs.cloudflare.com/ajax/libs/KaTeX/0.16.11/fonts/KaTeX_SansSerif-Italic.woff2",
  "https://cdnjs.cloudflare.com/ajax/libs/KaTeX/0.16.11/fonts/KaTeX_SansSerif-Regular.woff2",
  "https://cdnjs.cloudflare.com/ajax/libs/KaTeX/0.16.11/fonts/KaTeX_Script-Regular.woff2",
  "https://cdnjs.cloudflare.com/ajax/libs/KaTeX/0.16.11/fonts/KaTeX_Size1-Regular.woff2",
  "https://cdnjs.cloudflare.com/ajax/libs/KaTeX/0.16.11/fonts/KaTeX_Size2-Regular.woff2",
  "https://cdnjs.cloudflare.com/ajax/libs/KaTeX/0.16.11/fonts/KaTeX_Size3-Regular.woff2",
  "https://cdnjs.cloudflare.com/ajax/libs/KaTeX/0.16.11/fonts/KaTeX_Size4-Regular.woff2",
  "https://cdnjs.cloudflare.com/ajax/libs/KaTeX/0.16.11/fonts/KaTeX_Typewriter-Regular.woff2",
  "https://cdnjs.cloudflare.com/ajax/libs/KaTeX/0.16.11/katex.min.js",
  "https://cdnjs.cloudflare.com/ajax/libs/d3/7.9.0/d3.min.js"
 ],
 "fontcss": [
  "https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@400;500&family=IBM+Plex+Sans:ital,wght@0,400;0,500;0,600;1,400&family=Noto+Sans+Math&family=STIX+Two+Text:ital,wght@0,400;0,600;1,400&display=swap"
 ]
};
const PREFIX = 'plbrain-shell-';
const CACHE = PREFIX + CONFIG.version;
const SCOPE = new URL('./', self.location).pathname;
const abs = (a) => new URL(a, self.location).href;
const SHELL = CONFIG.shell.map(abs);
const CDN_HOSTS = new Set(['cdnjs.cloudflare.com', 'fonts.googleapis.com', 'fonts.gstatic.com']);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function get(url, init, tries = 3) {
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, init);
      if (res.ok) return res;
      if (res.status === 404) return null;
    } catch (e) { /* weak signal: try again */ }
    await sleep(500 * 2 ** i);
  }
  return null;
}
const cors = { mode: 'cors', credentials: 'omit', cache: 'reload' };

async function cacheFonts(cache, cssUrl, res) {
  const css = await res.text();
  const urls = [...new Set([...css.matchAll(/url\(\s*['"]?(https:\/\/[^'")\s]+)['"]?\s*\)/g)].map((m) => m[1]))];
  await pool(urls, async (u) => { if (await cache.match(u, { ignoreVary: true })) return; const r = await get(u, cors); if (r) await cache.put(u, r); });
  return css;
}
async function pool(items, fn, n = 6) {
  const q = items.slice();
  await Promise.all(Array.from({ length: n }, async () => { for (let x; (x = q.shift()) !== undefined;) { try { await fn(x); } catch (e) { /* best effort */ } } }));
}

self.addEventListener('install', (e) => {
  e.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    const missing = [];
    await pool(SHELL, async (u) => {
      if (await cache.match(u)) return; // a retried install keeps what arrived the first time
      const r = await get(u, { cache: 'reload' });
      if (r) await cache.put(u, r); else missing.push(u);
    });
    if (missing.length) throw new Error('PL brain: not installed, missing ' + missing.join(', '));
    // best effort: the libraries, KaTeX's fonts, the Google Fonts stylesheet and the font files it names
    await pool(CONFIG.cdn, async (u) => { if (await cache.match(u, { ignoreVary: true })) return; const r = await get(u, cors); if (r) await cache.put(u, r); });
    for (const u of CONFIG.fontcss) {
      try {
        const r = await get(u, cors);
        if (!r) continue;
        await cache.put(u, r.clone());
        await cacheFonts(cache, u, r);
      } catch (err) { /* best effort */ }
    }
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k.startsWith(PREFIX) && k !== CACHE) await caches.delete(k); // never plbrain-data-*
    await self.clients.claim();
  })());
});

// Any shell cache that has it: this version's first, then an older one (offline right after a new version installed).
async function fromCache(key, opts) {
  const own = await (await caches.open(CACHE)).match(key, opts);
  if (own) return own;
  for (const k of await caches.keys()) {
    if (!k.startsWith(PREFIX) || k === CACHE) continue;
    const hit = await (await caches.open(k)).match(key, opts);
    if (hit) return hit;
  }
  return null;
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  if (req.headers.has('authorization')) return; // GitHub API calls carry the token: straight to the network
  const u = new URL(req.url);
  if (u.hostname === 'api.github.com') return;

  if (u.origin === self.location.origin) {
    if (!u.pathname.startsWith(SCOPE)) return;               // not ours (the test API, other apps on the same origin)
    if (u.pathname.slice(SCOPE.length).startsWith('data/')) return; // phone.js answers these from the saved copy
    if (req.mode === 'navigate') {
      e.respondWith((async () => {
        const hit = (await fromCache(abs('index.html'), { ignoreSearch: true, ignoreVary: true })) ||
          (await fromCache(abs('./'), { ignoreSearch: true, ignoreVary: true }));
        if (hit) return hit;
        return fetch(req);
      })());
      return;
    }
    e.respondWith((async () => {
      const hit = await fromCache(req, { ignoreSearch: true, ignoreVary: true });
      if (hit) return hit;
      const res = await fetch(req);
      if (res.ok && SHELL.includes(u.origin + u.pathname)) (await caches.open(CACHE)).put(u.origin + u.pathname, res.clone()).catch(() => {});
      return res;
    })());
    return;
  }

  if (CDN_HOSTS.has(u.hostname)) {
    // cache first, then the network, then keep it (as a CORS response: an opaque one costs megabytes of quota)
    e.respondWith((async () => {
      const hit = await fromCache(req.url, { ignoreVary: true });
      if (hit) return hit;
      let res;
      try { res = await fetch(req.url, { mode: 'cors', credentials: 'omit' }); } catch (err) { res = null; }
      if (!res || !res.ok) return fetch(req);
      const cache = await caches.open(CACHE);
      await cache.put(req.url, res.clone()).catch(() => {});
      if (CONFIG.fontcss.includes(req.url)) e.waitUntil(cacheFonts(cache, req.url, res.clone()).catch(() => {}));
      return res;
    })());
  }
});
