import { signal } from '@preact/signals';
import { isNative } from '../native/platform';
import { DRIVE_FORMAT, LS_MIN_DRIVE_FORMAT } from './driveFormat';
import { requireForDeployed, updateNotYetOut } from './updateRequired';

/** Who this running bundle is. See buildInfo() in webpack.config.js. */
export interface BuildInfo { version: string; commit: string; dirty: boolean; build: string }

export const APP_BUILD: BuildInfo = __APP_VERSION__;

/** "2026.09.29 · a698284" — the date people can say out loud, the commit
 *  support can look up. `-dev` marks a local build with uncommitted changes,
 *  whose commit id does not describe the code that is running. */
export function versionLabel(b: BuildInfo = APP_BUILD): string {
  return `${b.version} · ${b.commit}${b.dirty ? '-dev' : ''}`;
}

export function commitUrl(b: BuildInfo = APP_BUILD): string | null {
  return b.commit === 'unknown' ? null : `https://github.com/Batpapa/Cadence/commit/${b.commit}`;
}

/** The deployed build, once it differs from this one AND its boot files are
 *  on this device. Null otherwise — including while they are still coming
 *  down, so nothing ever offers a reload that could land on half an app. */
export const updateReady = signal<BuildInfo | null>(null);

/** The Android app itself is behind the Play Store's (native/otaUpdate.ts):
 *  the store's update is offered — what no update of the web code inside it
 *  can bring. */
export const storeUpdateAvailable = signal(false);

/** Why nothing else did the job (2026-09-30, a tablet that never got a
 *  release): the app had no update path at all. A new version arrived only if
 *  a navigation happened to reach the network — and an Android PWA woken from
 *  sleep does not navigate, it resumes the page it had; one cold-started
 *  before its Wi-Fi is back gets the cached shell from sw.js and runs the old
 *  build all session. `registration.update()` would not help either: sw.js is
 *  byte-identical across deploys, so the browser never sees a new worker. */

const VERSION_URL = './version.json';

/** A successful check makes the next one wait this long. Failures do not: the
 *  `online` event right after one is exactly the moment worth trying again. */
const MIN_INTERVAL_MS = 60_000;
const PERIOD_MS = 30 * 60_000;

let lastSuccess = 0;
let inFlight = false;
let pruned = false;

type LazyPart = [string, ...number[]];

interface Deployed extends BuildInfo {
  assets: string[];
  /** Set by a deploy whose Drive layout older code must not touch (see
   *  driveFormat.ts). Absent until then. */
  minDriveFormat?: number;
  /** The state version the deployed build writes, and the manual lever —
   *  what older code must update for (updateRequired.ts). Absent from a
   *  version.json before 2026-12-11. */
  schemaVersion?: number;
  minBuiltAt?: number;
  /** Every file the build ships. Absent from version.json before 2026-10-01. */
  files?: string[];
  /** What the app loads on demand: [module, ...indexes in `files`]
   *  (scripts/lazy-parts.js). Absent from version.json before 2026-12-29. */
  parts?: LazyPart[];
}

function isDeployed(x: unknown): x is Deployed {
  const d = x as Deployed;
  return !!d && typeof d.build === 'string' && typeof d.version === 'string'
    && typeof d.commit === 'string' && Array.isArray(d.assets);
}

/** Fetches a file through the service worker, whose cache-first branch keeps
 *  it. Null when it is here already. */
async function get(url: string): Promise<Response | null> {
  if (await caches.match(url)) return null;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  return res;
}

/** Fetches the new build's boot files through the service worker, whose
 *  cache-first branch keeps them. Without this, the reload is the moment they
 *  come down: the navigation caches the new shell, and a connection lost
 *  before the bundle follows leaves a shell pointing at a file this device
 *  does not have — a white screen now and at every offline launch after. That
 *  is the 2026-08-26 offline failure by another road, and the one thing this
 *  must not reintroduce.
 *
 *  The latin font subsets too, as sw.js's install does and for the same
 *  reason: a face is only requested once one of its glyphs is painted, so
 *  otherwise a font whose hash moved would be missing offline.
 *
 *  Uncontrolled page (no worker yet, or none supported): nothing can go
 *  offline-stale, so there is nothing to warm. */
async function warm(assets: string[]): Promise<void> {
  if (!navigator.serviceWorker?.controller) return;
  for (const asset of assets) {
    const url = new URL(asset, location.href).href;
    const res = await get(url);
    // Read to the end: the worker stores its copy as the body streams through.
    const body = res ? await res.text() : null;
    if (!url.endsWith('.css')) continue;
    const css = body ?? await (await caches.match(url))!.text();
    const fonts = [...css.matchAll(/url\(([^)]+\.woff2)\)/g)]
      .map(m => new URL(m[1].replace(/["']/g, ''), url).href)
      .filter(u => /latin/.test(u));
    for (const font of new Set(fonts)) {
      const f = await get(font);
      if (f) await f.arrayBuffer();
    }
  }
}

/** The new build's page, held until the update is applied. Not stored before:
 *  relaunched offline in between, the device must find the version it has
 *  whole. */
let nextShell: Response | null = null;

async function readNextShell(assets: string[]): Promise<Response | null> {
  if (!navigator.serviceWorker?.controller) return null;
  try {
    // sw.js leaves this one request alone.
    const res = await fetch('./', { cache: 'reload' });
    const copy = res.clone();
    const html = await res.text();
    // The page of that very build: its files are the ones that are here.
    return res.ok && assets.every(a => html.includes(a)) ? copy : null;
  } catch {
    return null;
  }
}

/** Puts it where sw.js answers from when the network is slow, in place of the
 *  page of the version being left. */
async function storeNextShell(): Promise<void> {
  if (!nextShell || typeof caches === 'undefined') return;
  const here = [new URL('./', location.href).href, location.href.split('#')[0]!];
  for (const name of await caches.keys()) {
    const cache = await caches.open(name);
    for (const url of new Set(here)) {
      if (await cache.match(url)) await cache.put(url, nextShell.clone());
    }
  }
}

/** The files and parts of the last build this device ran, to know what it had. */
const LS_PARTS = 'cadence.buildParts';
interface BuildParts { files: string[]; parts: LazyPart[] }

/** Brings over from the build before what this device used of it: each part it
 *  had whole (a player, the recognition…), in this build's own files. Without
 *  this, an update taken at home left them missing in the pub until opened
 *  again online. What was never opened is not downloaded. A part that did not
 *  change keeps its files' names: nothing to do for it.
 *
 *  Throws when the network fails, for the next check to go on from there. */
async function carryParts({ files, parts }: Deployed): Promise<void> {
  if (!files || !parts) return;
  let last: BuildParts | null = null;
  try { last = JSON.parse(localStorage.getItem(LS_PARTS) ?? 'null') as BuildParts | null; } catch { /* nothing known of it */ }
  const abs = (f: string) => new URL(f, location.href).href;
  const had = new Set<string>();
  for (const [name, ...at] of last?.parts ?? []) {
    const scripts = at.map(i => last!.files[i]!).filter(f => /\.m?js$/.test(f));
    const here = await Promise.all(scripts.map(f => caches.match(abs(f))));
    if (scripts.length && here.every(Boolean)) had.add(name);
  }
  const wanted = new Set(parts.filter(([name]) => had.has(name)).flatMap(([, ...at]) => at.map(i => files[i]!)));
  for (const file of wanted) await (await get(abs(file)))?.arrayBuffer();
  try { localStorage.setItem(LS_PARTS, JSON.stringify({ files, parts } satisfies BuildParts)); } catch { /* storage refused: the next update carries nothing */ }
}

/** Drops from the service worker's cache everything the deployed build does
 *  not ship. sw.js caches every same-origin file cache-first under one name
 *  that never changes, and its `activate` only deletes OTHER cache names — so
 *  until this, every release's bundle and lazy chunks stayed on every device
 *  for good, about a megabyte more per deploy.
 *
 *  Only ever called when this page IS the deployed build, which is the one
 *  moment its list is both current and complete: every chunk this page could
 *  still lazily ask for is in it. With an update pending the page's own chunks
 *  are not in the new list, and the new build's are being warmed — so nothing
 *  is pruned then, and the next check after the reload does it.
 *
 *  The pages (`./`, `./?mode=…`, `TuneAnalyser/`) are kept under their folder's
 *  address, and only when every file they name is: sw.js shows its copy as soon
 *  as the network is slow, and a page whose script is gone is a white screen.
 *  `./` stays that of the build before when the new one was first opened at
 *  another address: the new page is put there first, and nothing is deleted
 *  until it could be.
 *
 *  The cost, accepted: another tab still open on an old build loses the chunks
 *  it has not loaded yet — and that tab is being offered the update anyway.
 *
 *  False when it has to be done again. */
async function pruneCache(deployed: Deployed): Promise<boolean> {
  const files = deployed.files;
  if (!files?.length || typeof caches === 'undefined') return true;
  const abs = (f: string) => new URL(f, location.href).href;
  const keep = new Set(files.map(abs));
  // A list that does not even contain its own boot files is not one to delete by.
  if (!deployed.assets.every(a => keep.has(abs(a)))) return true;
  const shell = abs('./');
  const pages = new Set([shell, ...files.filter(f => f.endsWith('.html')).flatMap(f => [abs(f), abs(f.replace(/(^|\/)index\.html$/, '$1') || './')])]);
  const whole = async (page: string, res: Response): Promise<boolean> =>
    [...(await res.text()).matchAll(/(?:src|href)="([^"]+\.(?:js|css))"/g)].every(m => keep.has(new URL(m[1]!, page).href));
  for (const name of await caches.keys()) {
    if (!name.startsWith('cadence-')) continue;
    const cache = await caches.open(name);
    const kept = await cache.match(shell);
    if (kept && !await whole(shell, kept)) {
      const now = await readNextShell(deployed.assets);
      if (!now) return false;
      await cache.put(shell, now);
    }
    for (const req of await cache.keys()) {
      const u = new URL(req.url);
      if (u.origin !== location.origin) continue;
      const page = u.origin + u.pathname;
      if (keep.has(page) && !pages.has(page)) continue;
      const res = pages.has(page) ? await cache.match(req) : undefined;
      if (!res || !await whole(page, res)) await cache.delete(req);
    }
  }
  return true;
}

/** Whether a deployed build was made of the very code that is running. Not for
 *  a build with uncommitted changes, or made without git: its commit says
 *  nothing of its code. */
function sameCode(deployed: BuildInfo): boolean {
  return deployed.commit === APP_BUILD.commit && deployed.commit !== 'unknown' && !deployed.dirty && !APP_BUILD.dirty;
}

async function checkForUpdate(): Promise<void> {
  if (inFlight || Date.now() - lastSuccess < MIN_INTERVAL_MS) return;
  inFlight = true;
  try {
    // no-store, and sw.js never caches this file: its whole point is to say
    // what is deployed now. Offline, this throws and nothing is offered.
    const res = await fetch(VERSION_URL, { cache: 'no-store' });
    if (!res.ok) return;
    const deployed: unknown = await res.json();
    lastSuccess = Date.now();
    if (!isDeployed(deployed)) return;
    requireDriveFormat(deployed.minDriveFormat);
    requireForDeployed(deployed);
    if (deployed.build === APP_BUILD.build) {
      // Once per page is plenty: the deployed list does not change under it.
      // Not on a page without its worker (a forced reload): nothing it
      // fetches is kept, and what the build before had would be lost.
      if (!pruned && navigator.serviceWorker?.controller) {
        await carryParts(deployed);
        pruned = await pruneCache(deployed);
      }
      return;
    }
    // The same code built again: every Monday, for TheSession's data alone
    // (deploy.yml). Nothing to offer — and nothing to prune: its boot files
    // have other names than this page's, which must stay for offline launches.
    if (sameCode(deployed)) return;
    if (deployed.build === updateReady.value?.build) return;
    await warm(deployed.assets);
    nextShell = await readNextShell(deployed.assets);
    updateReady.value = { version: deployed.version, commit: deployed.commit, dirty: !!deployed.dirty, build: deployed.build };
  } catch {
    // Offline, or the connection dropped while warming: retried on the next
    // trigger, and the offer only ever appears once everything is here.
  } finally {
    inFlight = false;
  }
}

/** A deployed version.json asking for a Drive format this code does not have:
 *  Drive stops here until the update (driveService's blockDriveForUpdate),
 *  which the header's pill already offers. Imported lazily:
 *  driveService reaches this module, through updateRequired. */
export function requireDriveFormat(min: unknown): void {
  // Kept, or cleared once the deployed version no longer asks for more than
  // this one has (the update came, or the requirement was withdrawn).
  try {
    if (typeof min === 'number' && min > DRIVE_FORMAT) localStorage.setItem(LS_MIN_DRIVE_FORMAT, String(min));
    else localStorage.removeItem(LS_MIN_DRIVE_FORMAT);
  } catch { /* storage refused: this page still stops below */ }
  if (typeof min !== 'number' || !(min > DRIVE_FORMAT)) return;
  void import('./driveService').then(m => m.blockDriveForUpdate());
}

/** Top-level, alongside the service worker registration and behind the same
 *  hostname gate: the dev server has no worker and its version never moves.
 *  Checks on load, on coming back to the foreground (the resumed-from-sleep
 *  case), on the network returning (the cold-start-before-Wi-Fi case), and
 *  every half hour while visible. */
export function initUpdateCheck(): void {
  // The Android app updates over the air instead: its own copy of the web app
  // is replaced by the deployed one, not reloaded from the network.
  if (isNative()) {
    void import('../native/otaUpdate').then(m => m.initNativeUpdateCheck());
    return;
  }
  if (location.hostname === 'localhost') return;
  const visibleCheck = () => { if (document.visibilityState === 'visible') void checkForUpdate(); };
  window.addEventListener('load', () => void checkForUpdate());
  window.addEventListener('online', () => void checkForUpdate());
  document.addEventListener('visibilitychange', visibleCheck);
  setInterval(visibleCheck, PERIOD_MS);
}

/** At once, whatever the last check was: an update has just become required
 *  (updateRequired.ts), and the screen that says so waits for it. */
export function checkForUpdateNow(): void {
  if (isNative()) {
    void import('../native/otaUpdate').then(m => m.checkNativeUpdateNow());
    return;
  }
  // The dev server deploys nothing: no update will come, and the screen
  // says so rather than « downloading » for ever.
  if (location.hostname === 'localhost') { updateNotYetOut.value = true; return; }
  lastSuccess = 0;
  void checkForUpdate();
}

/** A reload: the navigation goes to the network first (sw.js), and the files
 *  it asks for are already cached. On a network too slow or gone, the worker
 *  serves the page it keeps: the new one, put there now (nextShell) — without
 *  it, the old one, whose files are all still there. */
export function applyUpdate(): void {
  if (isNative()) {
    void import('../native/otaUpdate').then(m => m.applyNativeUpdate());
    return;
  }
  void storeNextShell().catch(() => { /* the network then */ }).finally(() => location.reload());
}
