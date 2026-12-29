import { signal, computed } from '@preact/signals';
import { SCHEMA_VERSION } from './schemaVersion';

// ── An update this code may not go without (2026-12-11) ──────────────────────
// Until now an older Cadence met newer data « as it is » (migration.ts) and
// went on writing into it, its own format, into the copy its other devices
// read. Every change of format had to keep old code working for months beside
// it (the card's guid, 2026-12-08). The user's call: no more of that — old
// code is made to update.
//
// Three ways it learns it must, all held in one place, here:
//   - the deployed version.json says it writes a newer state (`schemaVersion`,
//     put there by webpack.config.js) — read on start, back to the foreground,
//     network back and every half hour: usually before anyone has edited a thing;
//   - data written by a newer Cadence reach it anyway (`requireForData`): from
//     Drive (driveService's readDriveFile), or this device's own store, written
//     by a newer version that has since gone (main.ts) — the net under the first;
//   - by hand, for an emergency: every build made before a date must update
//     (`minBuiltAt`, MANDATORY_SINCE in webpack.config.js).
// Then Drive stops at once, and the update screen covers everything
// (components/updateRequiredScreen.tsx) — once no recording is under way.
// Kept in localStorage, so that the next start holds it too, offline and
// before version.json has answered; dropped as soon as the code running is
// recent enough.
//
// A file from a newer version is another matter: refused with its reason
// (`NewerVersionError`, the import's message), nothing more.
//
// What it rests on, for whoever changes a format:
//   - it guards only a change that raises SCHEMA_VERSION (schemaVersion.ts):
//     one that does not goes by unseen;
//   - it holds only builds that have it, from 2026-12-11. Builds from
//     2026-12-06 on carry the Drive gate (driveFormat.ts) — the first bump
//     relying on this one raises DRIVE_FORMAT and MIN_DRIVE_FORMAT
//     (webpack.config.js) in the same deploy, so those stop touching Drive;
//     builds from before have neither, and read newer data « as it is »;
//   - the web deploy goes out before, or with, any Android release carrying a
//     bump: data from that app would otherwise hold every other device with no
//     update yet to take (`updateNotYetOut`);
//   - never a deploy rolled back past a bump: what this device has met stays
//     required, with nothing to move to.
//
// From 2027-03-11 — three months on, every device that has run online since
// carrying this (the user's call, 2026-12-11) — a change of format keeps NO
// compatibility with older bundles any more: no mirror, no fallback for what
// they write, no LEGACY window for them. Migrations of data kept for the long
// term stay, as always (legacyDeadlines.test.ts). Until then, the rule of six
// months still holds.

/** Data or a file written by a newer Cadence than this one, which this code
 *  must not read: `found` is the state version it carries. */
export class NewerVersionError extends Error {
  constructor(readonly found: number) { super('newer_version'); this.name = 'NewerVersionError'; }
}

/** What this device knows it must update for. */
interface Requirement {
  /** The newest state version met, deployed or in data. */
  schema?: number;
  /** Every build made before this (ms) must update. */
  minBuiltAt?: number;
}

const LS_UPDATE_REQUIRED = 'cadence_update_required';

/** The newest state version a Cadence has run at on this device. A page
 *  starts by raising it to its own; an older one reads it, at its start or the
 *  moment another tab writes it, and stops — an old tab open beside a newer
 *  one, an Android bundle rolled back. Local saves are not refused for it: an
 *  analysis being finished would be what is lost. What the old tab still saves
 *  lands over the newer one's record, to be written over by its next save —
 *  the divergence two tabs have always had, not a format: the update reads it. */
const LS_STATE_SCHEMA = 'cadence_state_schema';

/** When a build was made: the base-36 timestamp ending its `build` id
 *  (webpack.config.js). */
export function builtAt(build: string): number {
  return parseInt(build.slice(build.lastIndexOf('-') + 1), 36);
}

/** Whether `build`, writing state version `schema`, must update for `r`. A
 *  build with uncommitted changes (`dirty`) is a development one, outside the
 *  order of deploys: only newer data stop it. */
export function mustUpdate(r: Requirement, build: { build: string; dirty: boolean }, schema: number): boolean {
  if (typeof r.schema === 'number' && r.schema > schema) return true;
  return typeof r.minBuiltAt === 'number' && !build.dirty && builtAt(build.build) < r.minBuiltAt;
}

const number = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

function stored(): Requirement {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(LS_UPDATE_REQUIRED) ?? '{}');
    if (typeof raw !== 'object' || raw === null) return {};
    const r = raw as Record<string, unknown>;
    return { ...(number(r['schema']) ? { schema: number(r['schema']) } : {}), ...(number(r['minBuiltAt']) ? { minBuiltAt: number(r['minBuiltAt']) } : {}) };
  } catch { return {}; }
}

/** The update screen's cue. Once true, true for the life of the page: the
 *  update is the way out. */
export const updateRequired = signal(false);

/** The Android app is too old for the deployed bundle (its `minNativeBuild`):
 *  only the store can update it. Set by native/otaUpdate.ts. */
export const storeUpdateRequired = signal(false);

/** Work under way that the update's reload would lose: a capture holding the
 *  microphone or the device's sound (audioSession.ts, which every recorder
 *  goes through), a take recorded and not yet kept (recordMicModal.tsx's Take,
 *  PlayAlongView.tsx's), a transcription or an import of cards. The screen waits for its end — the analyser's live
 *  recording and import are its own signal (sessionStore.ts). */
const holds = signal(0);

export const updateHeld = computed(() => holds.value > 0);

/** No update screen: the recovery screen shows (recoveryScreen.ts) — its data
 *  download is the way out of a start that fails, the update's path included
 *  — or the Android app's own download screen does (native/otaUpdate.ts). */
export const updateScreenSuppressed = signal(false);

/** Holds the screen back until the function returned is called (once). */
export function holdUpdate(): () => void {
  holds.value++;
  let held = true;
  return () => { if (held) { held = false; holds.value--; } };
}

/** Holds the screen back while `work` runs. */
export async function holdUpdateDuring<T>(work: () => Promise<T>): Promise<T> {
  const release = holdUpdate();
  try { return await work(); } finally { release(); }
}

/** Holds the screen back while `busy` is true of a phase signal's value. */
export function holdUpdateWhile<T>(phase: { subscribe(fn: (value: T) => void): () => void }, busy: (value: T) => boolean): void {
  let release: (() => void) | null = null;
  phase.subscribe(value => {
    if (busy(value)) { release ??= holdUpdate(); return; }
    release?.();
    release = null;
  });
}

function settle(r: Requirement): void {
  const needed = mustUpdate(r, __APP_VERSION__, SCHEMA_VERSION);
  try {
    if (needed) localStorage.setItem(LS_UPDATE_REQUIRED, JSON.stringify(r));
    else localStorage.removeItem(LS_UPDATE_REQUIRED);
  } catch { /* storage refused: this page still stops below */ }
  if (!needed || updateRequired.value) return;
  updateRequired.value = true;
  // Imported lazily: both import this module.
  void import('./driveService').then(m => m.blockDriveForUpdate());
  void import('./updateService').then(m => m.checkForUpdateNow());
}

/** At start: what an earlier page learnt holds from the first instant. */
export function initUpdateRequired(): void {
  settle(stored());
  let ran = 0;
  try { ran = number(Number(localStorage.getItem(LS_STATE_SCHEMA))); } catch { /* storage refused: nothing known */ }
  if (ran > SCHEMA_VERSION) requireForData(ran);
  else if (ran < SCHEMA_VERSION) {
    try { localStorage.setItem(LS_STATE_SCHEMA, String(SCHEMA_VERSION)); } catch { /* storage refused */ }
  }
  if (typeof window === 'undefined') return;
  window.addEventListener('storage', e => {
    if (e.key !== LS_STATE_SCHEMA) return;
    const now = number(Number(e.newValue));
    if (now > SCHEMA_VERSION) requireForData(now);
  });
}

/** Newer data were met, and the deployed version writes no newer state than
 *  this code: no update to take yet — an Android app released before the web
 *  deploy carrying it, a development build writing to a real Drive. The
 *  screen says so rather than « downloading » for ever. */
export const updateNotYetOut = signal(false);

/** A deployed version.json, read: the state version it writes, and the
 *  manual lever. The lever is the deploy's own, replaced at each reading, and
 *  never holds a build of the deployed commit itself (an Android app built
 *  from it before the lever's date has nothing newer to move to); the state
 *  version met is kept if newer data had shown more. */
export function requireForDeployed(deployed: { schemaVersion?: unknown; minBuiltAt?: unknown; commit?: unknown }): void {
  const met = number(stored().schema);
  offered = number(deployed.schemaVersion);
  const schema = Math.max(met, offered);
  const minBuiltAt = deployed.commit === __APP_VERSION__.commit ? 0 : number(deployed.minBuiltAt);
  noteNotYetOut(met);
  settle({ ...(schema ? { schema } : {}), ...(minBuiltAt ? { minBuiltAt } : {}) });
}

/** The state version the deployed version.json last said it writes; null
 *  before any was read on this page. */
let offered: number | null = null;

function noteNotYetOut(met: number): void {
  updateNotYetOut.value = offered !== null && met > SCHEMA_VERSION && offered <= SCHEMA_VERSION;
}

/** Data written by a newer Cadence, met. Also after version.json was read
 *  (measured 2026-12-11: the page's first check answers before its stored
 *  state is opened), so what it said is weighed again here. */
export function requireForData(found: number): void {
  const r = stored();
  const schema = Math.max(number(r.schema), found);
  noteNotYetOut(schema);
  settle({ ...r, schema });
}
