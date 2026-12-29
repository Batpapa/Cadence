import { App } from '@capacitor/app';
import { CapacitorUpdater } from '@capgo/capacitor-updater';
import type { BundleInfo } from '@capgo/capacitor-updater';
import { APP_BUILD, updateReady, requireDriveFormat, storeUpdateAvailable } from '../services/updateService';
import { builtAt, requireForDeployed, storeUpdateRequired, updateRequired, holdUpdate, updateNotYetOut } from '../services/updateRequired';

/**
 * Over-the-air updates for the Android app — the native half of
 * services/updateService.ts, feeding the same `updateReady` signal and so the
 * same header pill.
 *
 * The app carries its own copy of the web app; a deploy reaches it through a
 * zip of the build that the Pages workflow publishes next to version.json
 * (scripts/ota-bundle.js). Here: read the DEPLOYED version.json, download that
 * zip (checksum checked by the plugin), and switch to it. Switching swaps the
 * WebView onto the new files; the plugin falls back to the previous bundle by
 * itself if the new one never reports a successful start (`markAppReady`,
 * within its 10 s).
 *
 * Two ways in. In the background (`check`): the pill appears once a bundle is
 * fully here. At a page start — a cold launch, or the pull-to-refresh, which
 * reloads the page (`updateAtPageStart`): the new version straight away, as
 * the PWA gets it, behind a "downloading the update" screen if need be.
 *
 * Imported dynamically, and only when isNative().
 */

interface DeployedNative {
  build: string;
  version: string;
  commit: string;
  dirty?: boolean;
  native?: { bundle: string; sha256: string; minNativeBuild: number; latestNativeBuild?: number };
  minDriveFormat?: number;
  schemaVersion?: number;
  minBuiltAt?: number;
}

type DeployedBundle = DeployedNative & { native: NonNullable<DeployedNative['native']> };

/** Where the PWA lives — the canonical link of index.html, as for the share
 *  modal: inside the app `location` is https://localhost. */
function deployedBase(): string | null {
  return document.querySelector<HTMLLinkElement>('link[rel="canonical"]')?.href ?? null;
}

const MIN_INTERVAL_MS = 60_000;
const PERIOD_MS = 30 * 60_000;
/** How long a page start waits for version.json before starting on what it
 *  has: a launch in a pub with one bar of signal must not hang on it. */
const START_PROBE_MS = 1500;

let lastSuccess = 0;
let inFlight = false;
/** The downloaded bundle the pill would apply. */
let readyBundleId: string | null = null;

/** Resolves to `fallback` if `p` has not settled within `ms`. */
function within<T>(ms: number, p: Promise<T>, fallback: T): Promise<T> {
  return Promise.race([p, new Promise<T>(r => setTimeout(() => r(fallback), ms))]);
}

// ── A build that does not start ──────────────────────────────────────────────
// The plugin rolls such a bundle back, reloads the page on the previous one,
// and deletes it: the deployed build then reads as newer again, and was
// downloaded and applied again, for as long as it stayed deployed (2026-12-28).
// So a page start counts the times it applied a build that never said it was
// ready. Two, not one: an app closed while it starts leaves the same trace.
// After that the header's pill alone offers it.

const STARTS_KEY = 'cadence.otaStarts';
const MAX_STARTS = 2;

/** The last build a page start applied, and how many times. */
function startsOf(): { build: string; count: number } | null {
  try { return JSON.parse(localStorage.getItem(STARTS_KEY) ?? 'null') as { build: string; count: number } | null; }
  catch { return null; }
}

/** Another build than the one counted starts from zero. */
function countStart(build: string): void {
  const last = startsOf();
  try { localStorage.setItem(STARTS_KEY, JSON.stringify({ build, count: last?.build === build ? last.count + 1 : 1 })); }
  catch { /* storage refused: applied without a count, as before */ }
}

function givenUp(build: string): boolean {
  const last = startsOf();
  return last?.build === build && last.count >= MAX_STARTS;
}

/** The running bundle started properly. Without this the plugin takes a
 *  freshly applied bundle for a broken one and rolls back. Called once the
 *  app or the user selector is on screen — not earlier, so that a bundle
 *  that cannot boot does get rolled back. */
export function markAppReady(): void {
  // Its own count only: the version come back to starts well too, and must not
  // forget the one that did not.
  if (startsOf()?.build === APP_BUILD.build) localStorage.removeItem(STARTS_KEY);
  void CapacitorUpdater.notifyAppReady().catch(() => { /* bundled build: nothing to confirm */ });
}

/** Development only, never in a committed build (`dirty`): a version.json to
 *  pretend was deployed, read from localStorage — the one way to rehearse an
 *  update on a device without deploying one. */
const OTA_TEST_KEY = 'cadence.otaTestDeployed';

async function fetchDeployed(base: string): Promise<DeployedNative | null> {
  if (APP_BUILD.dirty) {
    const test = localStorage.getItem(OTA_TEST_KEY);
    return test ? JSON.parse(test) as DeployedNative : null;
  }
  const res = await fetch(new URL('version.json', base).href, { cache: 'no-store' });
  return res.ok ? await res.json() as DeployedNative : null;
}

/** Whether this deployed build is one to move to. */
async function isNewer(deployed: DeployedNative): Promise<boolean> {
  if (!deployed.native || typeof deployed.build !== 'string') return false;
  if (deployed.build === APP_BUILD.build) return false;
  // Unlike the PWA, the app may run a build made elsewhere than the deploy:
  // a released APK. Built from the deployed commit, it is the same code under
  // another build id — nothing to offer. Built from a later commit than the
  // one deployed, the deploy is OLDER — never offered as an update.
  if (deployed.commit === APP_BUILD.commit || !(builtAt(deployed.build) > builtAt(APP_BUILD.build))) return false;
  // An APK older than what the bundle needs would load code calling into
  // native features it does not have: leave it on what it has.
  const { build: nativeBuild } = await App.getInfo();
  const fits = Number(nativeBuild) >= deployed.native.minNativeBuild;
  // An update required all the same: only the store can bring it
  // (updateRequiredScreen.tsx says so).
  if (!fits) storeUpdateRequired.value = true;
  return fits;
}

/** Whether the app itself is behind what the Play Store has, or behind what
 *  the deployed web code needs (its update then never comes over the air):
 *  either way only the store can bring it. */
async function noteStoreUpdate(deployed: DeployedNative): Promise<void> {
  const native = deployed.native;
  if (!native) return;
  const installed = Number((await App.getInfo()).build);
  if (!Number.isFinite(installed)) return;
  storeUpdateAvailable.value = installed < (native.latestNativeBuild ?? 0) || installed < native.minNativeBuild;
}

/** One download per deployed build, shared: a page start that stopped waiting
 *  for it (`Later`) leaves it running, and the background check that follows
 *  joins it instead of starting another. Once here, it is what the pill offers. */
let download: { build: string; done: Promise<BundleInfo> } | null = null;

function downloadDeployed(deployed: DeployedBundle, base: string): Promise<BundleInfo> {
  if (download?.build === deployed.build) return download.done;
  // One an earlier run downloaded is taken as it is: a build given up at page
  // starts stays offered, and must not come down again at every launch.
  const done = downloadedFor(deployed.build).then(here => here ?? CapacitorUpdater.download({
    url: new URL(deployed.native.bundle, base).href,
    version: deployed.build,
    checksum: deployed.native.sha256,
  })).then(bundle => {
    readyBundleId = bundle.id;
    updateReady.value = { version: deployed.version, commit: deployed.commit, dirty: !!deployed.dirty, build: deployed.build };
    return bundle;
  });
  // A failure (offline, checksum) is tried again by the next check.
  done.catch(() => { if (download?.done === done) download = null; });
  download = { build: deployed.build, done };
  return done;
}

/** A bundle already here for that build. Never one that failed to start: the
 *  plugin marks it `error`, then deletes it — what keeps it from being
 *  downloaded again is `givenUp`. */
async function downloadedFor(build: string): Promise<BundleInfo | null> {
  const { bundles } = await CapacitorUpdater.list();
  return bundles.find(b => b.version === build && (b.status === 'success' || b.status === 'pending')) ?? null;
}

async function check(): Promise<void> {
  if (inFlight || Date.now() - lastSuccess < MIN_INTERVAL_MS) return;
  const base = deployedBase();
  if (!base) return;
  inFlight = true;
  try {
    const deployed = await fetchDeployed(base);
    if (!deployed) return;
    lastSuccess = Date.now();
    requireDriveFormat(deployed.minDriveFormat);
    requireForDeployed(deployed);
    await noteStoreUpdate(deployed);
    if (deployed.build === updateReady.value?.build || !await isNewer(deployed)) return;
    await downloadDeployed(deployed as DeployedBundle, base);
  } catch (err) {
    // Offline, or a download that failed its checksum: tried again on the
    // next trigger, and nothing is offered until a bundle is fully here.
    console.warn('[ota] check failed', err);
  } finally {
    inFlight = false;
  }
}

/** At once, whatever the last check was: an update has just become required
 *  (services/updateRequired.ts). */
export function checkNativeUpdateNow(): void {
  // A development install is offered nothing (initNativeUpdateCheck): no
  // update will come, and the screen says so.
  if (APP_BUILD.dirty && !localStorage.getItem(OTA_TEST_KEY)) { updateNotYetOut.value = true; return; }
  lastSuccess = 0;
  void check();
}

/** Same triggers as the web check: start, back to the foreground, network
 *  back, and every half hour while visible.
 *
 *  Not for a local build with uncommitted changes (`dirty`): that is a
 *  development install, which the deployed build must not be offered to
 *  replace — it may well be older than what is being tested. Unless a test
 *  deploy is set (OTA_TEST_KEY). */
export function initNativeUpdateCheck(): void {
  if (APP_BUILD.dirty && !localStorage.getItem(OTA_TEST_KEY)) return;
  const visibleCheck = () => { if (document.visibilityState === 'visible') void check(); };
  void check();
  window.addEventListener('online', () => void check());
  document.addEventListener('visibilitychange', visibleCheck);
  setInterval(visibleCheck, PERIOD_MS);
}

/** At a page start, before anything is on screen: moves to the deployed
 *  version if it is newer (2026-10-09 — users reopened the app, or pulled to
 *  refresh, and still had the old version until they found the pill; the PWA
 *  gets the new one by itself on both). When it switches, the page reloads
 *  and this never returns.
 *
 *  Not a build that failed to start twice already (`givenUp`).
 *
 *  The bundle already downloaded for that build is taken as it is; otherwise
 *  it is downloaded now, behind the update screen (updateOverlay.tsx), whose
 *  `Later` lets the app start on what it has — the download carries on, and
 *  the pill offers it once done. No answer from version.json within
 *  START_PROBE_MS: a bundle downloaded earlier is still taken if it is newer,
 *  so that an update fetched yesterday arrives offline.
 *
 *  Here, and not through the plugin's own `next()`: that one applies when the
 *  app goes to the BACKGROUND, which is the screen turning off during a live
 *  recording — the reload would end it. A page start has nothing running to
 *  lose: a cold launch, or the pull-to-refresh, which is off during a
 *  recording (appShell.ts). A return from the background never comes through
 *  here. */
export async function updateAtPageStart(root: HTMLElement): Promise<void> {
  const base = deployedBase();
  if (!base) return;
  try {
    const deployed = await within(START_PROBE_MS, fetchDeployed(base).catch(() => null), null);
    let target: BundleInfo | null;
    if (deployed) {
      requireForDeployed(deployed);
      if (!await isNewer(deployed) || givenUp(deployed.build)) return;
      target = await downloadedFor(deployed.build)
        ?? await downloadBehindOverlay(deployed as DeployedBundle, base, root);
    } else {
      target = await newestDownloaded();
    }
    if (!target) return;
    countStart(target.version);
    // The switch ends this page; its promise may never settle. Still here
    // after a few seconds means it did not happen.
    await within(4000, CapacitorUpdater.set({ id: target.id }).then(() => new Promise<void>(() => {})), undefined);
  } catch (err) {
    console.warn('[ota] could not update at page start', err);
  }
}

/** The update screen stays a plain background this long into the download
 *  before saying anything: on a good connection the download is over first,
 *  and the launch only looks a little longer than usual (the user's choice). */
const DETAIL_AFTER_MS = 2000;

/** The download, behind the update screen. Null when the user chose `Later`,
 *  or the download failed. */
async function downloadBehindOverlay(deployed: DeployedBundle, base: string, root: HTMLElement): Promise<BundleInfo | null> {
  const { showUpdateOverlay } = await import('./updateOverlay');
  let later = () => {};
  const skipped = new Promise<null>(r => { later = () => r(null); });
  // A required update has no `Later`: the app would only stop again on its
  // update screen (services/updateRequired.ts).
  const overlay = showUpdateOverlay(root, updateRequired.value ? null : () => later());
  // Its progress, rather than the required update's screen above it.
  const release = holdUpdate();
  const listener = await CapacitorUpdater.addListener('download', e => {
    if (e.bundle.version === deployed.build) overlay.progress(e.percent);
  });
  const detail = setTimeout(() => overlay.detail(), DETAIL_AFTER_MS);
  try {
    // Logged, nothing shown (the user, 2026-12-06): the app starts on the
    // version it has, and a failure no longer leaves no trace at all.
    return await Promise.race([downloadDeployed(deployed, base).catch((e: unknown) => { console.warn('[ota] download failed', e); return null; }), skipped]);
  } finally {
    clearTimeout(detail);
    void listener.remove();
    overlay.close();
    release();
  }
}

/** Offline, or version.json too slow: the newest bundle an earlier run
 *  downloaded, if it is newer than this one. */
async function newestDownloaded(): Promise<BundleInfo | null> {
  const listed = await within(1500, Promise.all([CapacitorUpdater.list(), CapacitorUpdater.current()]), null);
  if (!listed) return null;
  const [{ bundles }, { bundle: current }] = listed;
  const mine = builtAt(APP_BUILD.build);
  return bundles
    .filter(b => (b.status === 'success' || b.status === 'pending') && b.id !== current.id && builtAt(b.version) > mine && !givenUp(b.version))
    .sort((a, b) => builtAt(b.version) - builtAt(a.version))[0] ?? null;
}

/** The pill's action: switch to the downloaded bundle, which reloads the app. */
export async function applyNativeUpdate(): Promise<void> {
  if (!readyBundleId) return;
  await CapacitorUpdater.set({ id: readyBundleId });
}
