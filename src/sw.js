const CACHE = 'cadence-v2';

// The score synth's samples (services/soundSamples.ts): the page fills and
// reads it itself. Named here only so that `activate` leaves it alone.
const SOUND_CACHE = 'cadence-sounds';

// The SPA shell. Resolved against the SW scope, so it is the same URL the
// manifest's start_url ("./") points at. Deliberately NOT a list of bundle
// filenames: those are contenthashed at build time and unknowable here — the
// cache-first branch below picks them up on first request instead.
const SHELL = new URL('./', self.location).href;

// What is deployed right now, read by the app's update check
// (services/updateService.ts). Never cached, never answered from a cache: a
// stale copy would say "you are up to date" forever.
const VERSION_FILE = new URL('./version.json', self.location).href;

// How long a page is waited for before the copy of it kept here is shown: one
// bar of signal in a pub left the screen white until the browser gave up, with
// the whole app on the device.
const SLOW_MS = 3000;

self.addEventListener('install', e => {
  // Precache the shell and the assets it boots from, rather than waiting for a
  // later navigation to warm them. This is what makes the *first* visit enough:
  // a worker only starts controlling the page after it activates, so the very
  // first load's bundle/CSS requests bypass the fetch handler below entirely and
  // would otherwise never be cached. `cache: 'reload'` bypasses the HTTP cache
  // so we store the freshly deployed document, not a stale one.
  e.waitUntil((async () => {
    try {
      const cache = await caches.open(CACHE);
      const res = await fetch(new Request(SHELL, { cache: 'reload' }));
      if (res.ok) {
        await cache.put(SHELL, res.clone());
        // The bundle and stylesheet are contenthashed at build time, so read
        // their names out of the markup we just fetched instead of hardcoding
        // a list that would go stale on every deploy. Lazily-loaded chunks and
        // the wasm blobs are deliberately left out — they are large and only
        // some users ever reach them; the cache-first branch below picks up
        // whichever ones actually get requested.
        const html = await res.text();
        const assets = [...html.matchAll(/(?:src|href)="([^"]+\.(?:js|css)|manifest\.json)"/g)]
          .map(m => new URL(m[1], SHELL).href)
          .filter(u => u.startsWith(self.location.origin));
        await cache.addAll(assets);
        await Promise.all(assets.filter(u => u.endsWith('.css')).map(async href => {
          // Font files are only requested once a glyph in their unicode-range
          // is actually painted, so a face the user never happened to see
          // while online (the monospace one, typically) would be missing
          // offline. Precache the latin subsets from the stylesheet — the ones
          // essentially every user needs — and leave the cyrillic/greek/
          // vietnamese ones, plus the legacy .woff fallbacks, to be fetched on
          // demand. Any browser with a service worker supports woff2.
          const css = await (await cache.match(href)).text();
          const fonts = [...css.matchAll(/url\(([^)]+\.woff2)\)/g)]
            .map(m => new URL(m[1].replace(/["']/g, ''), href).href)
            .filter(u => /latin/.test(u));
          await cache.addAll([...new Set(fonts)]);
        }));
      }
    } catch { /* installed while offline — the fetch handler warms it later */ }
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', e => {
  e.waitUntil(Promise.all([
    caches.keys().then(keys =>
      Promise.all(keys.filter(k => k !== CACHE && k !== SOUND_CACHE).map(k => caches.delete(k)))
    ),
    // The worker before this one knew nothing of version.json and filed it
    // under cache-first. Nothing here reads that copy, but it is a lie to
    // leave lying around.
    caches.open(CACHE).then(cache => cache.delete(VERSION_FILE, { ignoreSearch: true })),
  ]));
  self.clients.claim();
});

self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET') return;

  const url = new URL(e.request.url);

  // Never intercept cross-origin requests (API calls to TheSession, YouTube oEmbed, etc.)
  if (url.origin !== self.location.origin) return;

  // Straight to the network, as if there were no worker.
  if (url.href.split('?')[0] === VERSION_FILE) return;
  // TheSession-data's copy (2026-12-18): ~25 MB the device turns into its own
  // indexes (theSessionIndex.ts, tuneNameIndexService.ts) and never reads
  // again as it is — not to be kept a second time in this cache.
  if (url.pathname.includes('/data/thesession/')) return;

  // The app's own page, read by the app: the update check, which puts it here
  // itself when the update is applied (services/updateService.ts).
  if (url.href === SHELL && e.request.mode !== 'navigate') return;

  if (e.request.mode === 'navigate') {
    e.respondWith(openPage(e.request));
    return;
  }

  // Network-first for HTML and the manifest so updates are picked up immediately,
  // but keep a copy so there is something to boot from when the network is gone.
  // data/ too (2026-10-26): the popularity history is rebuilt every week under
  // the same name, and cache-first would serve the first copy for ever.
  if (url.pathname.endsWith('/') || url.pathname.endsWith('.html') || url.pathname.endsWith('manifest.json')
      || url.pathname.includes('/data/')) {
    e.respondWith(
      fetch(e.request)
        .then(response => {
          if (response.ok) {
            const clone = response.clone();
            caches.open(CACHE).then(cache => cache.put(e.request, clone));
          }
          return response;
        })
        .catch(async () => (await caches.match(e.request, { ignoreVary: true })) ?? Response.error())
    );
    return;
  }

  // Cache-first for JS, CSS, fonts, icons
  e.respondWith(
    caches.match(e.request).then(cached => {
      if (cached) return cached;
      return fetch(e.request).then(response => {
        if (response.ok) {
          const clone = response.clone();
          caches.open(CACHE).then(cache => cache.put(e.request, clone));
        }
        return response;
      }).catch(() => Response.error());
    })
  );
});

/** A page: from the network, so that a new version is picked up at once; the
 *  copy kept here when the network fails, is too slow, or when the host answers
 *  with an error page of its own. */
async function openPage(request) {
  // Its own copy, whatever follows the "?" (?mode=recovery, a shared trending
  // link): the router lives in the client. Never the app's shell in place of
  // another page (privacy.html, TuneAnalyser/): its scripts are named from the
  // app's folder and would not be found from another one — a blank page.
  const kept = await caches.match(request, { ignoreVary: true })
    ?? await caches.match(request, { ignoreSearch: true, ignoreVary: true });
  const network = fetch(request).catch(() => null);
  let timer;
  const slow = new Promise(resolve => { timer = setTimeout(() => resolve(null), SLOW_MS); });
  // Nothing kept: the network is waited for, however slow.
  const response = await (kept ? Promise.race([network, slow]) : network);
  clearTimeout(timer);
  // An answer that comes too late is dropped, not stored: a new page whose
  // files are not here would be a white screen at the next offline launch.
  if (!response) return kept ?? Response.error();
  if (kept && (response.status >= 500 || response.status === 404)) return kept;
  if (response.ok) {
    const clone = response.clone();
    caches.open(CACHE).then(cache => cache.put(request, clone));
  }
  return response;
}
