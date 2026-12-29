import type { AppState } from '../types';
import { GOOGLE_CLIENT_ID } from '../config';
import { withTimeout } from '../utils';
import { signal } from '@preact/signals';
import { getAllUserIds, loadUser } from '../db';
import { userKey, forgetUserKeys } from '../userLocalKeys';
import { isNative } from '../native/platform';
import { decideReconcile } from './reconcilePolicy';
import { decideLayout, decideFirstConnect, decideChosen, mayMigrate, type FirstConnectInputs } from './identityPolicy';
import {
  classifyLocation, readAccount, migrateFile, createIdentity, convergeCompanionFolder, companionFolderIn,
  readUserName, type DriveIo,
} from './driveLayout';
import { driveFormatTooOld } from './driveFormat';
import { SCHEMA_VERSION } from './schemaVersion';
import { requireForData } from './updateRequired';
import { userWindowLost, leaveToOtherWindow } from './userWindow';
import { librarySaveFailing } from './saveHealth';
import { DriveFullError, HttpError, NetworkFailure, RequestTimeoutError, isOffline, readJson, timedFetch } from './networkRequest';
import { NEEDS_AUTH, AUTH_FAILED, isDriveAuthFailure } from './driveAuthFailure';

export type DriveStatus = 'disconnected' | 'connecting' | 'pending' | 'syncing' | 'connected' | 'error';

export type ReconcileResult =
  | { action: 'none' }
  | { action: 'apply';    state: AppState; driveTs: number; version: string; driveDeviceId: string | null }  // fast-forward from Drive
  // Both sides moved — ask the user. `driveDeviceId` is who WROTE the Drive
  // copy: when it is this very device, it is another tab, an older build, a
  // revision restored by hand — or our own push whose acknowledgement never
  // came back and that recogniseOwnLandedWrite could not vouch for. The
  // conflict screen says so, because it changes how to read it.
  | { action: 'conflict'; state: AppState; driveTs: number; version: string; driveDeviceId: string | null };

export type ConnectResult =
  | ReconcileResult
  | { action: 'wrong_account'; existingEmail: string; newEmail: string }
  // These data are already another user of this device (by their identity,
  // or by the file that user is bound to): refused, nothing bound (the user's
  // rule, 2026-12-06). It replaces « Connecter quand même », which let two
  // local users write the same file over each other.
  | { action: 'identity_on_device'; userId: string; name: string }
  // Several data sets on the account (duplicates left by an old bug): the
  // person picks one, and connectDrive is called again with its file.
  | { action: 'choose'; candidates: Array<{ fileId: string; name: string | null }> }
  // Nothing on the account, and nothing made yet (connectDrive's deferCreate).
  | { action: 'empty_account' };

const SCOPE         = 'https://www.googleapis.com/auth/drive.file';
/** 2026-08-18: on some mobile browsers the consent popup can open but never
 *  actually navigate (stays on about:blank forever, no error callback ever
 *  fires) — e.g. when the click that triggered it wasn't recognised as a
 *  fresh user gesture. Neither GIS's callback nor error_callback ever fires
 *  in that case, so without this the whole flow (and the calling UI) hangs
 *  forever. This one is for a renewal, where nothing is to be typed. */
const OAUTH_TIMEOUT_MS = 60_000;
/** The same for the explicit Connect, where an address, a password and a second
 *  factor may all have to be typed: a minute was not enough (2026-12-29, on a
 *  test account — Google said yes, the token was kept, and nothing was bound,
 *  so Connect had to be pressed again). Closing the window ends the wait. */
const CONSENT_TIMEOUT_MS = 5 * 60_000;
const GIS_LOAD_TIMEOUT_MS = 8_000;
const SYNC_DEBOUNCE_MS = 30_000;
/** Ceiling on the debounce: a steady edit stream (a long study session) keeps
 *  resetting the 30 s timer, so without this nothing would be pushed for the
 *  whole session — hours of work with no copy anywhere else. */
const MAX_PENDING_MS = 5 * 60_000;
const LS_DEVICE_ID  = 'cadence_device_id';
// Access tokens live in localStorage, not sessionStorage: they last about an
// hour, and Google's token model has no silent renewal — a new one can only be
// obtained from a user gesture. Keeping them per-tab meant every single app
// launch had to raise a consent window. Surviving a restart turns that into at
// most one window per hour. The trade-off is XSS exposure, bounded by the
// `drive.file` scope: only files Cadence itself created are reachable.
const LS_TOKEN      = 'cadence_access_token';
const LS_EXPIRES_AT = 'cadence_token_expires_at';
/** Which Google account the stored token belongs to — a device with two local
 *  users on two Google accounts must not reuse one's token for the other. */
const LS_TOKEN_OWNER = 'cadence_token_owner';


/** An automatic (non-clicked) token request has already failed once. Until
 *  something changes — a granted token, a click, a fresh boot — the timers stop
 *  asking, so a declined window doesn't come back every 30 seconds. That was
 *  literally the "la fenêtre s'affiche très souvent" complaint. */
let autoPromptFailed = false;

// ── Per-user state ────────────────────────────────────────────────────────────

interface DriveUserState {
  userId:         string;
  fileId:         string | null;
  status:         DriveStatus;
  syncTimer:      ReturnType<typeof setTimeout> | null;
  retryTimer:     ReturnType<typeof setTimeout> | null;
  pendingState:   AppState | null;
  /** The edit counter for `pendingState`: what the sync point becomes once it
   *  is on Drive. Not read off the counter as the upload leaves, which already
   *  counts a change still being written to this device (countEdit). */
  pendingSeq:     number;
  flushInProgress: boolean;
  /** Sends of the data file failed in a row: how long the next one waits. */
  failures:       number;
  /** Drive refused the data file for want of room: nothing sends it by itself
   *  before then. */
  fullUntil:      number;
  /** When the OLDEST currently-unpushed edit happened — anchors the debounce ceiling. */
  firstPendingAt: number | null;
  /** The data file's parents, from the last version read (`fields=version,parents`). */
  parents: string[] | null;
  /** The identity folder the data file is in, once the layout check knows it. */
  identityFolder: string | null;
}

let _state: DriveUserState = {
  userId: '', fileId: null, status: 'disconnected',
  syncTimer: null, retryTimer: null, pendingState: null, pendingSeq: 0, flushInProgress: false, failures: 0, fullUntil: 0,
  firstPendingAt: null, parents: null, identityFolder: null,
};

/** Raised when the connection ends — disconnected, or another user opened. What
 *  was under way for the one before must not then write a sync point, a status
 *  or a retry: the cloud said "connected" with nothing connected. */
let connection = 0;

// Key helpers — accept an explicit userId for cross-user operations (e.g. clear on delete).
// The names themselves live in userLocalKeys.ts, with every other per-user key.
const lsFileId    = (uid = _state.userId) => userKey('driveFileId', uid);
const lsConnected = (uid = _state.userId) => userKey('driveConnected', uid);
const lsLocalTs   = (uid = _state.userId) => userKey('driveLocalTs', uid);
const lsSyncedTs  = (uid = _state.userId) => userKey('driveSyncedTs', uid);
const lsHint      = (uid = _state.userId) => userKey('driveHint', uid);
const lsOwner     = (uid = _state.userId) => userKey('driveOwner', uid);
const lsFailed    = (uid = _state.userId) => userKey('driveFailed', uid);
// ── 2026-08-31 redesign (see reconcilePolicy.ts for the trust model) ──
/** Drive's server-side file `version` at the last sync point — the exact,
 *  clock-free answer to "has Drive moved since we last agreed?". */
const lsSyncedVersion = (uid = _state.userId) => userKey('driveSyncedVersion', uid);
/** Local edit counter and its value at the last sync point — the exact,
 *  clock-free answer to "has local moved since we last agreed?". */
const lsEditSeq   = (uid = _state.userId) => userKey('driveEditSeq', uid);
const lsSyncedSeq = (uid = _state.userId) => userKey('driveSyncedSeq', uid);
/** The upload sent and not yet acknowledged — see recogniseOwnLandedWrite. */
const lsInflight  = (uid = _state.userId) => userKey('driveInflight', uid);
/** Earlier uploads that never got their answer, the note of each overwritten
 *  by the next upload's — see ownLateWrite. */
const lsUnacked   = (uid = _state.userId) => userKey('driveUnacked', uid);

function getSyncedVersion(): string | null { return localStorage.getItem(lsSyncedVersion()); }
function getEditSeq(uid = _state.userId): number {
  return editSeqHere?.uid === uid ? editSeqHere.seq : parseInt(localStorage.getItem(lsEditSeq(uid)) ?? '0');
}
function getSyncedSeq(uid = _state.userId): number { return parseInt(localStorage.getItem(lsSyncedSeq(uid)) ?? '0'); }

/** The counter when localStorage refused to keep it: right for the life of
 *  this page at least, so that the change is sent. The refusal used to end the
 *  whole save, silently — on this device, and never sent (2026-12-28). */
let editSeqHere: { uid: string; seq: number } | null = null;

function writeEditSeq(seq: number): void {
  try { localStorage.setItem(lsEditSeq(), String(seq)); editSeqHere = null; }
  catch (e) { editSeqHere = { uid: _state.userId, seq }; console.warn('[drive] could not keep the edit counter', e); }
}

/** Past the sync point whatever happened to the counter since: a change just
 *  made is never part of what was already sent. */
function bumpEditSeq(): number {
  const seq = Math.max(getEditSeq(), getSyncedSeq()) + 1;
  writeEditSeq(seq);
  return seq;
}

/** A change is on screen, about to be written to this device (store.ts's
 *  mutate): counted from now on, and once more when it is (syncToCloud). */
export function countEdit(): number { return bumpEditSeq(); }

/** That write failed: taken back, unless something was counted since. */
export function uncountEdit(counted: number): void {
  if (getEditSeq() === counted) writeEditSeq(counted - 1);
}

/** The counter as it stands, for what is about to become the sync point. */
export function currentEditCount(): number { return getEditSeq(); }

/** An explicit user arbitration ("keep local" on the conflict modal) makes the
 *  version the user just LOOKED AT the new base, so the follow-up push's
 *  precondition passes over exactly the content that was arbitrated — while a
 *  third write landing in between still fails it and re-raises the question.
 *
 *  Its content stamp goes with it (2026-12-29): Drive moves a file's version by
 *  itself a second or two after a write, so the version shown was already
 *  behind by the time the user answered, and without the stamp to prove that
 *  nobody had written (reconcilePolicy.ts, « Phantom bump ») the same question
 *  came straight back. */
export function adoptDriveVersionAsBase(version: string, driveTs: number): void {
  localStorage.setItem(lsSyncedVersion(), version);
  localStorage.setItem(lsSyncedTs(), String(driveTs));
}

// ── An upload that landed without its answer ──────────────────────────────────
// Drive can commit a write whose answer never reaches us: the connection drops
// on the way back, or the page is suspended or killed first — iOS does both to
// Safari the moment it goes to the background, and the flush on hiding sends
// an upload at exactly that moment. Nothing was recorded, so the next read saw
// a Drive that moved for no known reason and, with any edit made since, raised
// the conflict screen: "écrit par cet appareil", a question about our own
// write. An iPhone tester got it again and again over a weekend of live
// recordings (2026-10-12; driveSync.simulation.test.ts walks it through).
//
// So the upload is noted BEFORE it is sent, and a read that finds exactly that
// content on Drive records it as the sync point it should have been.

interface InflightWrite {
  /** The `_lastModified` stamped into the payload — unique to that upload. */
  ts: number;
  /** The edit counter for the content uploaded. */
  seq: number;
  /** The page that sent it. */
  page: string;
}

/** This page: a reload or a second tab is another one. Not randomUUID, which
 *  the tests stub to the device id. */
const PAGE_ID = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
/** Just before this page read the user's data from IndexedDB — set again by
 *  initDriveForUser: a page can wait for hours on the « open in another window »
 *  notice while that window goes on uploading. */
let dataReadFrom = Date.now();

function readInflight(): InflightWrite | null {
  try {
    const w = JSON.parse(localStorage.getItem(lsInflight()) ?? 'null') as InflightWrite | null;
    return w && typeof w.ts === 'number' && typeof w.seq === 'number' && typeof w.page === 'string' ? w : null;
  } catch {
    return null;
  }
}

/** Drive holds our own unacknowledged upload: make it the sync point.
 *
 *  Adopting it says "this page's data contains that content", which is only
 *  certain for the page that sent it, or for a page that opened the user after it
 *  was sent — that one loaded its data from IndexedDB, where every edit had been saved
 *  before being uploaded. A second tab already open when the upload left may
 *  hold something else: it is still asked, as before, rather than allowed to
 *  push its own copy over that write. */
function recogniseOwnLandedWrite(data: { _lastModified?: number; _deviceId?: string }, version: string): void {
  const w = readInflight();
  if (!w || data._lastModified !== w.ts || data._deviceId !== getDeviceId()) return;
  if (w.page !== PAGE_ID && w.ts > dataReadFrom) return;
  if (w.seq < getSyncedSeq()) return;   // a later sync point exists: not ours to rewind
  console.info('[drive] envoi arrivé sur Drive sans sa réponse — adopté comme point de synchro');
  recordSyncPoint(w.ts, version, w.seq);
}

// ── An upload that landed LATE, after a newer one (2026-12-17) ────────────────
// Seen on a test Drive: a page sent its upload and was reloaded; the reloaded
// page pushed its own, newer data; the first upload landed 13.6 s after it
// was sent — after the newer one. Drive then held an OLDER state of this
// device's data. The next read found Drive moved and nothing new here, and
// applied it: the newer edits silently taken back (a question instead, when
// something had been edited since). recogniseOwnLandedWrite could not help:
// the note of that upload had been overwritten by the newer upload's.
//
// So a note overwritten before its answer came is kept, in a short list. Drive
// found holding exactly one of them is that late landing, not news: an earlier
// state of local, which is kept and pushed again. Only those uploads — never
// "an older stamp of this device", which is also what a user's deliberate
// revert of the file on Drive looks like, and must still be taken (the
// 2026-08-31 incident).
//
// How long one is kept (the review of 2026-12-17): an upload lands within
// minutes or never, but its landing is only SEEN at the next read of Drive —
// days later, for an app closed meanwhile. So not a fixed time from the send:
// until a read made well after it finds Drive where we left it (settleUnacked)
// — then it can no longer land. That also keeps the list short, and with it
// the one case it would get wrong: the user reverting the file, on Drive, to
// exactly one of these uploads, in the minutes it is still listed. A ceiling
// of 30 days all the same, and of 20 entries. Not proof against the device's
// clock set back between two tabs' uploads (ownLateWrite's page test) —
// two tabs, a clock change and a late landing at once.

const UNACKED_KEEP = 20;
const UNACKED_MAX_AGE_MS = 30 * 24 * 60 * 60_000;
/** Longer than any upload takes to land (the budget of one is 45 s plus its
 *  size at 50 B/ms: a few minutes for the largest state). */
const UNACKED_SETTLED_AFTER_MS = 10 * 60_000;

function readUnacked(): InflightWrite[] {
  try {
    const list = JSON.parse(localStorage.getItem(lsUnacked()) ?? '[]') as unknown;
    if (!Array.isArray(list)) return [];
    const since = Date.now() - UNACKED_MAX_AGE_MS;
    return list.filter((w): w is InflightWrite => !!w && typeof w === 'object'
      && typeof (w as InflightWrite).ts === 'number' && typeof (w as InflightWrite).seq === 'number'
      && typeof (w as InflightWrite).page === 'string' && (w as InflightWrite).ts > since);
  } catch {
    return [];
  }
}

function writeUnacked(list: InflightWrite[]): void {
  try {
    if (list.length) localStorage.setItem(lsUnacked(), JSON.stringify(list.slice(-UNACKED_KEEP)));
    else localStorage.removeItem(lsUnacked());
  } catch { /* a full storage loses the safety net, never the sync */ }
}

/** Drive holds an upload of this device that never got its answer and was
 *  followed by another, prepared before this page read its data — saved on
 *  the device before it was sent, so already part of local: an earlier state
 *  of it. A tab open alongside, whose upload left after this page started, may
 *  hold something else: not this case. */
function ownLateWrite(data: { _lastModified?: number; _deviceId?: string }): boolean {
  if (data._deviceId !== getDeviceId() || !data._lastModified) return false;
  return readUnacked().some(w => w.ts === data._lastModified && (w.page === PAGE_ID || w.ts < dataReadFrom));
}

/** Its late landing dealt with: out of the list. */
function forgetUnacked(ts: number): void {
  writeUnacked(readUnacked().filter(w => w.ts !== ts));
}

/** Drive was just found where we left it (its version is our base): an upload
 *  sent long enough before can no longer land — out of the list. */
function settleUnacked(): void {
  const list = readUnacked();
  const kept = list.filter(w => w.ts > Date.now() - UNACKED_SETTLED_AFTER_MS);
  if (kept.length !== list.length) writeUnacked(kept);
}

/** A new upload is about to overwrite the note of the previous one, which never
 *  got its answer (recordSyncPoint removes the note of one that did): it may
 *  still land, late — kept. */
function keepUnackedNote(): void {
  const previous = readInflight();
  if (previous) writeUnacked([...readUnacked().filter(w => w.ts !== previous.ts), previous]);
}

// ── Session-level state (shared across users in the same tab) ─────────────────

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Gis = any;

let tokenClient:    Gis    = null;
let driveReady:     Promise<void> | null = null;
// Read from localStorage at first use (hasValidToken), never as this module
// loads: every module that reaches it would then need a localStorage to be
// imported at all, and several imported it late for that alone.
let accessToken:    string | null = null;
let tokenExpiresAt: number = 0;

const listeners: Array<(s: DriveStatus) => void> = [];

function setStatus(s: DriveStatus): void {
  _state.status = s;
  for (const cb of listeners) cb(s);
}

function clearStoredToken(): void {
  accessToken = null;
  tokenExpiresAt = 0;
  localStorage.removeItem(LS_TOKEN);
  localStorage.removeItem(LS_EXPIRES_AT);
  localStorage.removeItem(LS_TOKEN_OWNER);
}

/** A token Drive refused, or run out: forgotten, here and in localStorage —
 *  unless a newer one has taken its place there or here meanwhile. */
function forgetToken(dead: string | null): void {
  if (accessToken === dead) { accessToken = null; tokenExpiresAt = 0; }
  if (dead !== null && localStorage.getItem(LS_TOKEN) === dead) {
    localStorage.removeItem(LS_TOKEN);
    localStorage.removeItem(LS_EXPIRES_AT);
    localStorage.removeItem(LS_TOKEN_OWNER);
  }
}

/** `ahead`: still valid that much later. The one held having run out (or none
 *  read yet), localStorage is looked at: another window may have renewed it —
 *  each used to open Google's window for itself. Not one of another account. */
function hasValidToken(ahead = 0): boolean {
  const until = Date.now() + ahead;
  if (accessToken && until < tokenExpiresAt) return true;
  const stored = localStorage.getItem(LS_TOKEN);
  const expiresAt = parseInt(localStorage.getItem(LS_EXPIRES_AT) ?? '0');
  if (!stored || !(until < expiresAt) || ofAnotherAccount()) return false;
  accessToken = stored;
  tokenExpiresAt = expiresAt;
  return true;
}

/** The token in localStorage belongs to another account than this user's. */
function ofAnotherAccount(): boolean {
  const owner = localStorage.getItem(lsOwner());
  const tokenOwner = localStorage.getItem(LS_TOKEN_OWNER);
  return !!owner && !!tokenOwner && owner !== tokenOwner;
}

let reconcileHook: ((interactive: boolean, careful?: boolean) => Promise<boolean>) | null = null;

/** Registered by main.ts (which owns the apply/conflict UI this can't import).
 *  Resolves true only when the reconciliation concluded that local is the
 *  version to keep — i.e. the one case where pushing it up is correct. The
 *  `interactive` flag propagates down to the token request: a background
 *  flush (visibilitychange) must never raise a consent window from here.
 *  `careful`: nobody asked, so a copy to apply waits while someone is typing or
 *  a window is open (refreshFromDrive, and the flush its timer runs). */
export function setReconcileHook(fn: (interactive: boolean, careful?: boolean) => Promise<boolean>): void { reconcileHook = fn; }

/** True while the conflict modal is on screen. Freezes every flush path: the
 *  user is arbitrating, and a background push (the visibilitychange flush was
 *  the culprit) would answer in their place — and then be silently reverted by
 *  their answer, losing whichever side it had pushed. */
let conflictPending = false;
export function setConflictPending(b: boolean): void { conflictPending = b; }

/** Boot could not read Drive. Local may be behind another device, so don't
 *  leave the cloud reassuringly green — an edit made now is precisely what
 *  turns "behind" into a divergence someone has to arbitrate. */
export function markReconcileFailed(): void {
  if (!isDriveConnected()) return;
  if (_state.status === 'connected') setStatus('error');
}

/** Are there local edits that never made it to Drive? Derived from the durable
 *  edit counters rather than in-memory state, so it survives a reload — which
 *  is the whole point: the tab that made the edits may be long gone. (Counters,
 *  not the old timestamps: a successful upload used to rewind the local stamp
 *  over edits made DURING the upload, silently marking them synced.) */
function hasUnsyncedChanges(uid = _state.userId): boolean {
  return getEditSeq(uid) > getSyncedSeq(uid);
}

/** Call once per user open, before finishBoot. Reinitialises per-user Drive state. */
/** Called before the user's data are read (main.ts's openUser). */
export function initDriveForUser(userId: string): void {
  dataReadFrom = Date.now();
  connection++;
  if (_state.syncTimer)  { clearTimeout(_state.syncTimer);  }
  if (_state.retryTimer) { clearTimeout(_state.retryTimer); }
  // Now that the token outlives the tab, opening a *different* local user must
  // not inherit the previous one's authorisation: two people on one device may
  // well be on two Google accounts, and the token decides whose Drive is written.
  const owner      = localStorage.getItem(lsOwner(userId));
  const tokenOwner = localStorage.getItem(LS_TOKEN_OWNER);
  if (owner && tokenOwner && owner !== tokenOwner) clearStoredToken();
  // Seed the edit counters for installs predating them (2026-08-31), keeping
  // the one bit the old timestamp bookkeeping carried: "unsynced edits exist".
  // Kept with no deadline: a migration of state stored for the long term — a
  // device back after months with unsynced edits must not read them as synced.
  if (localStorage.getItem(lsEditSeq(userId)) === null) {
    const local  = parseInt(localStorage.getItem(lsLocalTs(userId))  ?? '0');
    const synced = parseInt(localStorage.getItem(lsSyncedTs(userId)) ?? '0');
    // (A browser refusing to keep them must not stop the user from opening.)
    try {
      localStorage.setItem(lsEditSeq(userId), local > synced ? '1' : '0');
      localStorage.setItem(lsSyncedSeq(userId), '0');
    } catch (e) { console.warn('[drive] could not start the edit counters', e); }
  }
  // Reopening must not claim everything is safely in the cloud when it isn't:
  // the connected flag alone says nothing about whether the last edits were
  // ever pushed. Reconstruct the real state from the durable bookkeeping —
  // unsynced edits are 'pending', and 'error' if the last attempt also failed,
  // so a sync that died offline still looks wrong after a restart.
  autoPromptFailed = false;       // a fresh boot may prompt again
  gestureRenewalRefused = false;  // …and may offer the quiet renewal again too
  const connected = localStorage.getItem(lsConnected(userId)) === '1';
  const unsynced  = connected && hasUnsyncedChanges(userId);
  _state = {
    userId,
    fileId:          localStorage.getItem(lsFileId(userId)),
    status:          !connected ? 'disconnected'
                   : !unsynced  ? 'connected'
                   : localStorage.getItem(lsFailed(userId)) === '1' ? 'error' : 'pending',
    syncTimer:       null,
    retryTimer:      null,
    pendingState:    null,
    pendingSeq:      0,
    flushInProgress: false,
    failures:        0,
    fullUntil:       0,
    firstPendingAt:  null,
    parents:         null,
    identityFolder:  null,
  };
  forgetLayout();
  boundIdentity = null;
}

/** Other users of this device, by the data file each is bound to — a user
 *  bound to a file still at the Drive's root has no identity to recognise it
 *  by. Live users only: these keys outlive a user whose IndexedDB the WebView
 *  wiped without its localStorage (2026-10-25). */
async function otherUsersByFile(googleId: string): Promise<{ others: string[]; byFile: Record<string, string>; disconnected: string[] }> {
  const others = (await getAllUserIds()).filter(uid => uid !== _state.userId);
  const byFile: Record<string, string> = {};
  // …and those who were connected to this same account and disconnected
  // since: `disconnectDrive` drops the file id, the owner stays.
  const disconnected: string[] = [];
  for (const uid of others) {
    const fileId = localStorage.getItem(lsFileId(uid));
    if (fileId) byFile[fileId] = uid;
    else if (googleId && localStorage.getItem(lsOwner(uid)) === googleId) disconnected.push(uid);
  }
  return { others, byFile, disconnected };
}

export function clearDriveOwner(): void {
  localStorage.removeItem(lsOwner());
}

/** Every Drive key of `userId` — the 'drive' group of userLocalKeys.ts, so a
 *  key added there is cleared here too (the folder id was not, until
 *  2026-11-26). */
export function clearDriveStateForUser(userId: string): void {
  forgetUserKeys(userId, 'drive');
}

export function getDeviceId(): string {
  let id = localStorage.getItem(LS_DEVICE_ID);
  if (!id) { id = crypto.randomUUID(); localStorage.setItem(LS_DEVICE_ID, id); }
  return id;
}

export function isDriveFeatureEnabled(): boolean { return Boolean(GOOGLE_CLIENT_ID); }
export function isDriveConnected(): boolean      { return !!localStorage.getItem(lsFileId()); }
export function getDriveStatus(): DriveStatus    { return _state.status; }
export function getLocalTimestamp(): number      { return parseInt(localStorage.getItem(lsLocalTs()) ?? '0'); }
/** The Google account the current user is connected with, as recorded at
 *  connect time — empty when unknown (the about.get call is best-effort). */
export function getDriveAccountEmail(): string   { return localStorage.getItem(lsHint()) ?? ''; }

/** Chat apps' built-in browsers (WhatsApp, Instagram, Messenger, Line…) are
 *  known to block Google's OAuth consent screen — it shows as a blank/white
 *  screen with no error surfaced back to us. Since Cadence links circulate
 *  via WhatsApp, this is worth flagging proactively rather than waiting for
 *  a token request that may never resolve or reject. */
export function isLikelyInAppBrowser(): boolean {
  // Cadence's own Android app IS a WebView, but its tokens come from Play
  // services, not from the consent page these browsers break.
  if (isNative()) return false;
  const ua = navigator.userAgent || '';
  if (/FBAN|FBAV|Instagram|Line\/|WhatsApp|Messenger/i.test(ua)) return true;
  // Generic Android WebView marker — catches other chat/social apps' in-app browsers.
  return /Android/.test(ua) && /; wv\)/.test(ua);
}

/** Sync base: `_lastModified` of the Drive content at the last moment local == Drive. */
function getSyncedTimestamp(): number {
  return parseInt(localStorage.getItem(lsSyncedTs()) ?? '0');
}

/** Record a sync point: local and Drive agreed on this content.
 *  `version` null = the upload succeeded but its response didn't yield the new
 *  file version — drop the base so the next flush re-reads before pushing
 *  (safe direction) instead of trusting a stale one.
 *  `syncedSeq` = the edit counter FOR THE CONTENT THAT WAS SYNCED — captured
 *  before an upload starts, so edits made during it stay counted as unsynced. */
function recordSyncPoint(driveTs: number, version: string | null, syncedSeq: number): void {
  localStorage.setItem(lsSyncedTs(), String(driveTs));
  // Never move the local stamp backwards: edits made while an upload was in
  // flight are newer than the upload's timestamp.
  localStorage.setItem(lsLocalTs(), String(Math.max(getLocalTimestamp(), driveTs)));
  localStorage.setItem(lsSyncedSeq(), String(syncedSeq));
  if (version !== null) localStorage.setItem(lsSyncedVersion(), version);
  else localStorage.removeItem(lsSyncedVersion());
  localStorage.removeItem(lsFailed());
  lastFlushError = null;
  lastFailureWasRead = false;
  // Whatever upload was waiting for its answer is now either this sync point or
  // behind it.
  localStorage.removeItem(lsInflight());
}

/** After Drive's copy was applied locally: local now IS the Drive content, so
 *  nothing is unsynced — the current edit counter becomes the sync point, any
 *  buffered upload predates what the user now sees, the timers have nothing
 *  left to flush, and the cloud is genuinely green. All of it settled HERE, so
 *  no caller can apply Drive and forget half the bookkeeping (choosing "Use
 *  Drive" used to leave the cloud stuck on yellow).
 *  `seq`: the counter as the copy took local's place, when it was written to
 *  this device since — a change made during that write is on top of it, unsent. */
export function markSyncedAfterApply(driveTs: number, version: string, seq = getEditSeq()): void {
  // Disconnected while the copy was being written here: nothing to be in sync with.
  if (!isDriveConnected()) return;
  recordSyncPoint(driveTs, version, seq);
  sendAgainAtOnce();
  _state.pendingState = null;
  _state.firstPendingAt = null;
  if (_state.syncTimer)  { clearTimeout(_state.syncTimer);  _state.syncTimer  = null; }
  if (_state.retryTimer) { clearTimeout(_state.retryTimer); _state.retryTimer = null; }
  setStatus('connected');
}

/**
 * Re-arm the upload buffer after a reload that found unpushed local edits.
 * `pendingState` only ever lived in memory, so without this a restart leaves
 * flushSync() with nothing to send: the retry timer is gone, the manual sync
 * button is a no-op, and the edits sit local until some unrelated change
 * happens to call syncToCloud() again. Call it once the boot reconciliation
 * has decided local is the version to keep.
 */
export function resumePendingSync(state: AppState): void {
  if (!isDriveConnected() || !hasUnsyncedChanges() || _state.pendingState) return;
  _state.pendingState = state;
  _state.pendingSeq = getEditSeq();
  _state.firstPendingAt ??= Date.now();
  setStatus(localStorage.getItem(lsFailed()) === '1' ? 'error' : 'pending');
  if (_state.syncTimer) clearTimeout(_state.syncTimer);
  _state.syncTimer = setTimeout(() => { _state.syncTimer = null; void flushSync(autoMayPrompt()); }, RESUME_FLUSH_MS);
}

/** How long resumePendingSync waits before pushing. Not a wait for boot: it is
 *  called once the boot reconciliation has decided. A short window, chosen
 *  rather than measured (2026-08-26), in which the changes boot makes by itself
 *  — the analyses brought in from the standalone page, say — go out in the
 *  same push. */
const RESUME_FLUSH_MS = 5_000;

/** Three-way reconciliation between local state and a Drive read. The whole
 *  decision table lives in reconcilePolicy.ts (pure, exhaustively unit-tested);
 *  this only feeds it from the durable bookkeeping and applies its verdict. */
export function reconcileDriveData(read: DriveFileRead): ReconcileResult {
  // Read before our last sync point, and overtaken by it: a slow read during
  // which an upload left and came back, or an answer Drive had not brought up
  // to date. Older than what this device and Drive agreed on since: applied,
  // it took back on screen the change that had just been sent.
  const synced = getSyncedVersion();
  if (synced !== null && Number(read.version) < Number(synced)) return { action: 'none' };
  // First, so the decision below reads the bookkeeping it should have found.
  if (read.status === 'ok') recogniseOwnLandedWrite(read.data, read.version);
  if (read.version === getSyncedVersion()) settleUnacked();
  const driveTs = read.status === 'ok' ? (read.data._lastModified ?? 0) : 0;
  const decision = decideReconcile({
    hasData:       read.status === 'ok',
    driveTs,
    driveVersion:  read.version,
    syncedVersion: getSyncedVersion(),
    syncedTs:      getSyncedTimestamp(),
    localTs:       getLocalTimestamp(),
    editSeq:       getEditSeq(),
    syncedSeq:     getSyncedSeq(),
    // One of this device's uploads that landed late, after a newer one: an
    // earlier state of local (ownLateWrite, 2026-12-17).
    ownEarlierWrite: read.status === 'ok' && ownLateWrite(read.data),
  });
  // Local and Drive proven the same content by its stamp (a phantom version
  // bump, or a base known by its stamp only): the current version becomes the
  // base on the spot.
  if (decision.adoptVersion) localStorage.setItem(lsSyncedVersion(), read.version);
  // Drive behind local (ownEarlierWrite): local counted as unsent, so every
  // path that keeps local pushes it — the boot and the return to the
  // foreground through resumePendingSync, a flush with what it holds.
  if (decision.repush) {
    console.info('[drive] envoi ancien de cet appareil arrivé en retard sur Drive — version locale gardée et renvoyée');
    forgetUnacked(driveTs);
    const seq = bumpEditSeq();
    if (_state.pendingState) _state.pendingSeq = seq;
  }
  if (decision.action === 'none' || read.status !== 'ok') return { action: 'none' };
  const { _lastModified: _a, _deviceId: driveDeviceId, ...clean } = read.data;
  return { action: decision.action, state: clean as AppState, driveTs, version: read.version, driveDeviceId: driveDeviceId ?? null };
}

export function onStatusChange(cb: (s: DriveStatus) => void): () => void {
  listeners.push(cb);
  return () => { const i = listeners.indexOf(cb); if (i !== -1) listeners.splice(i, 1); };
}

const GIS_SCRIPT_ID = 'gis-client-script';

/** Injects the Google Identity Services script on first use rather than on every
 *  page load — most sessions never touch Drive at all, and there's no reason to
 *  ship a request to accounts.google.com for those. Idempotent: safe to call
 *  from every initDriveClient(). */
function loadGisScript(): void {
  if (document.getElementById(GIS_SCRIPT_ID)) return;
  const script = document.createElement('script');
  script.id = GIS_SCRIPT_ID;
  script.src = 'https://accounts.google.com/gsi/client';
  script.async = true;
  script.defer = true;
  document.head.appendChild(script);
}

export function initDriveClient(): Promise<void> {
  if (!GOOGLE_CLIENT_ID) return Promise.resolve();
  // The Android app never loads GIS: see requestNativeToken.
  if (isNative()) return Promise.resolve();
  if (driveReady) return driveReady;
  loadGisScript();
  const ready = new Promise<void>((resolve) => {
    const poll = () => {
      const g = (window as Gis).google;
      if (g?.accounts?.oauth2) {
        tokenClient = g.accounts.oauth2.initTokenClient({
          client_id: GOOGLE_CLIENT_ID,
          scope: SCOPE,
          // Permanent, not reinstalled per request — see `onTokenResponse`.
          callback: onTokenResponse,
          // Undocumented, and inert as things stand — set deliberately anyway.
          // Reading the shipped GIS client (2026-09-17) shows a silent renewal
          // path guarded by ALL of: this option, `prompt: 'none'`, a live IDP
          // iframe, and Google's own `enable_authz_token_refresh` experiment —
          // which the served bundle turns on for nobody today. So every request
          // still takes the popup flow, whatever `prompt` says; switching to
          // 'none' would only trade Google's screens for an error, same window.
          // This flag is the half we control, and costs nothing: the day Google
          // enables theirs, the client starts pushing renewed tokens into the
          // callback above by itself, with no release on our side.
          // Not something to rely on: it renews through a hidden iframe on
          // accounts.google.com, so third-party cookie policy — iOS above all —
          // decides whether it ever works there.
          enable_token_refresh: true,
        });
        resolve();
      } else {
        setTimeout(poll, 100);
      }
    };
    poll();
  });
  // Offline, the script never arrives and the poll above would spin forever —
  // leaving every caller awaiting a promise that never settles (a boot with no
  // network used to hang here silently, and a manual sync never even reached
  // its own error handling). Bound the wait, and drop the memo on failure so a
  // later attempt can retry once the network is back.
  driveReady = withTimeout(ready, GIS_LOAD_TIMEOUT_MS, 'gis_unavailable')
    .catch((e: Error) => { driveReady = null; throw e; });
  return driveReady;
}

/** A failed send is tried again by itself, less and less often: each try takes
 *  the whole library up, and one that Drive keeps refusing sent it every 30 s
 *  for as long as the app stayed open (audit of 2026-12-28; seen in the Google
 *  console on the 7th). */
const RETRY_DELAYS_MS = [30_000, 60_000, 2 * 60_000, 5 * 60_000, 15 * 60_000];
/** After a refusal for want of room, before anything goes up without a click. */
const FULL_WAIT_MS = 15 * 60_000;

/** The waits above start over: a send went through, a click asked, or the
 *  network came back. */
function sendAgainAtOnce(): void {
  _state.failures = 0;
  _state.fullUntil = 0;
}

/** Banks a token response, whatever produced it. */
function adoptTokenResponse(resp: Gis): void {
  accessToken    = resp.access_token as string;
  tokenExpiresAt = Date.now() + ((resp.expires_in as number ?? 3600) * 1000) - 60_000;
  localStorage.setItem(LS_TOKEN, accessToken);
  localStorage.setItem(LS_EXPIRES_AT, String(tokenExpiresAt));
  const owner = localStorage.getItem(lsOwner());
  if (owner) localStorage.setItem(LS_TOKEN_OWNER, owner);
}

/** Settles the request in flight, when there is one. */
let pendingToken: { resolve: (t: string) => void; reject: (e: Error) => void } | null = null;

/** The token client's one and only callback, installed at init rather than
 *  rebuilt on every request. Two reasons, and neither is cosmetic. A response
 *  that arrives after its caller gave up (the OAuth timeout) is still a
 *  perfectly good token, and is now kept rather than thrown away. And a token
 *  the client mints without being asked — the background renewal described at
 *  `enable_token_refresh` — has somewhere to land the day it starts arriving. */
function onTokenResponse(resp: Gis): void {
  const waiting = pendingToken;
  pendingToken = null;
  if (resp.error) {
    // The code first: it is what tells a refusal (isRefusal, driveFailure.ts).
    waiting?.reject(new Error([resp.error, resp.error_description].filter(Boolean).join(': ')));
    return;
  }
  adoptTokenResponse(resp);
  waiting?.resolve(accessToken!);
}

/**
 * The Android app's token source: Google Play services (GoogleDriveAuthPlugin),
 * because GIS's popup cannot work in a WebView — its token comes back by
 * postMessage to an opener the WebView does not have.
 *
 * Unlike GIS, a grant here renews SILENTLY: with `interactive` false the call
 * either returns a fresh token without any UI, or fails with NEEDS_AUTH when
 * nothing was ever granted. So in the app the automatic paths (boot, the flush
 * timer, a live recording's backup) never run out of token after an hour — the
 * whole gesture-renewal machinery below has nothing to do there.
 *
 * Play services does not say when its token expires; an hour is assumed, and
 * a token rejected earlier than that goes through driveRequest's 401 path,
 * which evicts it from Play services' cache and asks again, silently.
 */
async function requestNativeToken(interactive: boolean, selectAccount = false): Promise<string> {
  const { GoogleDriveAuth } = await import('../native/googleDriveAuth');
  const account = localStorage.getItem(lsHint()) || undefined;
  try {
    const { accessToken: token } = await GoogleDriveAuth.authorize({ interactive, account, selectAccount });
    adoptTokenResponse({ access_token: token, expires_in: 3600 });
    return token;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    // Play services' own network failure (CommonStatusCodes.NETWORK_ERROR, 7,
    // in the ApiException's "7: …"): the network, not a declined window — the
    // click that asked is owed a reason (the third reviewer, 2026-12-06).
    if (/^7:|network/i.test(msg)) throw new NetworkFailure(msg);
    throw new Error(msg === NEEDS_AUTH ? NEEDS_AUTH : `${AUTH_FAILED}: ${msg}`);
  }
}

/** Silent native requests in flight, shared like `tokenRequest` below. */
let nativeSilentRequest: Promise<string> | null = null;

function nativeSilentTokenOnce(): Promise<string> {
  if (!nativeSilentRequest) {
    nativeSilentRequest = requestNativeToken(false);
    void nativeSilentRequest.catch(() => {}).finally(() => { nativeSilentRequest = null; });
  }
  return nativeSilentRequest;
}

function requestToken(prompt = ''): Promise<string> {
  // 'consent' is connectDrive's prompt: the explicit Connect, where the
  // account must be chosen rather than reused (see the plugin's authorize).
  if (isNative()) return requestNativeToken(true, prompt === 'consent');
  let mine: typeof pendingToken = null;
  const attempt = new Promise<string>((resolve, reject) => {
    pendingToken = mine = { resolve, reject };
    tokenClient.error_callback = (err: Gis) => {
      pendingToken = null;
      reject(new Error(err.type ?? 'popup_closed'));
    };
    // `login_hint`, not the older `hint` (deprecated in TokenClientConfig):
    // this is the parameter Google documents as skipping account selection,
    // and the app was passing the superseded spelling. Without it the window is
    // not a flash that closes itself — it is the full account chooser, and
    // somebody has to answer it. See `backfillLoginHint`.
    const loginHint = localStorage.getItem(lsHint()) ?? undefined;
    tokenClient.requestAccessToken({ prompt, ...(loginHint ? { login_hint: loginHint } : {}) });
  });
  return withTimeout(attempt, prompt === 'consent' ? CONSENT_TIMEOUT_MS : OAUTH_TIMEOUT_MS, 'oauth_timeout').catch((e: Error) => {
    // Stop waiting, but leave the callback in place: a late response from the
    // abandoned popup can no longer resolve anyone, and is banked instead.
    // Not a request made since: a renewal giving up used to end the wait of the
    // Connect pressed meanwhile, whose token then bound nothing.
    if (pendingToken === mine) {
      pendingToken = null;
      tokenClient.error_callback = null;
    }
    throw e;
  });
}

/** The token request currently in flight, shared by every caller.
 *
 *  Two reasons, not one. The obvious: a boot read and a post-edit flush that
 *  both find the token expired used to call `requestAccessToken` twice, and the
 *  second window was usually the one the browser blocked. The subtle one:
 *  `requestToken` waits through `pendingToken`, the one place the client's
 *  answer goes, so a second call takes the first's and the first caller's
 *  promise only ends at its timeout. */
let tokenRequest: Promise<string> | null = null;

function requestTokenOnce(): Promise<string> {
  if (!tokenRequest) {
    tokenRequest = requestToken('');
    // Cleared on both paths, so a failure never wedges every later request.
    void tokenRequest.catch(() => {}).finally(() => { tokenRequest = null; });
  }
  return tokenRequest;
}

/**
 * Google's token model has no silent renewal: obtaining a token opens a window.
 * Syncing must still be something users get for free rather than something they
 * have to remember to trigger, so the automatic paths DO ask — boot and the
 * post-edit timer both pass `interactive`. With the token now surviving in
 * localStorage for its full hour, the common case needs no window at all.
 *
 * The one thing that must not happen is asking again and again: see
 * `autoPromptFailed`. And `visibilitychange` stays silent — raising a window
 * as the user leaves the tab helps nobody.
 */
async function getToken(interactive: boolean): Promise<string> {
  if (hasValidToken()) return accessToken!;
  if (!interactive && isNative()) {
    forgetToken(accessToken);
    return nativeSilentTokenOnce();
  }
  if (!interactive) throw new Error(NEEDS_AUTH);
  // Google's window would open on an error page: the network, not a refusal —
  // which would stop the automatic paths for good (autoPromptFailed).
  if (isOffline()) throw new NetworkFailure('offline');
  forgetToken(accessToken);
  await initDriveClient();
  try {
    const tok = await requestTokenOnce();
    autoPromptFailed = false;     // it worked — automatic paths may ask again
    return tok;
  } catch (e) {
    throw asAuthFailure(e);
  }
}

/** A token window that failed, as AUTH_FAILED: distinguishable from a network
 *  failure so the caller can decide whether to keep prompting (a declined or
 *  blocked window must not become a loop) and keep quiet about a window the
 *  user closed. */
function asAuthFailure(e: unknown): unknown {
  // The network failing under the token request (Play services' error 7,
  // requestNativeToken) stays the network: said to the click, not taken for a
  // closed window (the fourth reviewer, 2026-12-06).
  if (e instanceof NetworkFailure) return e;
  const msg = e instanceof Error ? e.message : String(e);
  // The native path has already classified its own failure.
  return msg.startsWith(AUTH_FAILED) ? e : new Error(`${AUTH_FAILED}: ${msg}`);
}

/** What a Drive request that never answers is turned into: a failure like any
 *  network error, and retried as one. */
const DRIVE_TIMEOUT = 'drive request timed out';
/** The wait any request is allowed for its answer to start, sending aside. */
const DRIVE_ANSWER_MS = 45_000;
/** The slowest upload still taken for a working connection — about 0,4 Mbit/s,
 *  a poor mobile link. Below it a big recording would be cut off mid-send. */
const DRIVE_SLOWEST_BYTES_PER_MS = 50;

/** How long a request may wait for Drive's answer to START: a fixed wait, plus
 *  the time it takes to send what it carries at the slowest pace above — a
 *  live of several hours goes up in ONE request. The answer's body is not
 *  covered: once it starts coming, it is the reader's to take, and a long
 *  recording coming down must not be cut halfway. */
export function driveAnswerBudgetMs(body: BodyInit | null | undefined): number {
  const size =
    body == null ? 0
    : typeof body === 'string' ? body.length
    : body instanceof Blob ? body.size
    : body instanceof ArrayBuffer ? body.byteLength
    : ArrayBuffer.isView(body) ? body.byteLength
    : 0;
  return DRIVE_ANSWER_MS + Math.ceil(size / DRIVE_SLOWEST_BYTES_PER_MS);
}

/** Thrown by every Drive request once this code is too old (driveFormat.ts). */
const DRIVE_UPDATE_REQUIRED = 'drive_update_required';
let driveTooOld: boolean | null = null;
/** Known from an earlier start too (driveFormat.ts keeps it). */
const tooOldForDrive = () => driveTooOld ??= driveFormatTooOld();

/** updateService / otaUpdate, when the deployed version.json asks for a
 *  Drive format above driveFormat.ts's DRIVE_FORMAT. For the life of the
 *  page: the update is the way out. */
export function blockDriveForUpdate(): void {
  if (tooOldForDrive()) return;
  driveTooOld = true;
  lastFlushError = new Error(DRIVE_UPDATE_REQUIRED);
  if (isDriveConnected()) setStatus('error');
}

async function driveRequest(url: string, options: RequestInit = {}, interactive = false): Promise<Response> {
  if (tooOldForDrive()) throw new Error(DRIVE_UPDATE_REQUIRED);
  // Another window has this user now (userWindow.ts): it does the syncing. The
  // sync point is shared, so a push from here would pass for up to date.
  if (userWindowLost(_state.userId)) return leaveToOtherWindow();
  // A request that never settles used to hold everything behind it for the
  // life of the page (2026-10-19): the flush in flight is never released, and
  // no later edit is pushed until a reload. Safari suspended mid-request on an
  // iPhone is how it happens. Given up after its budget, it fails like a lost
  // connection — the retry follows, and a write that landed all the same is
  // recognised by its in-flight note (recogniseOwnLandedWrite), which is the
  // case that note was written for.
  const doFetch = async (tok: string): Promise<Response> => {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), driveAnswerBudgetMs(options.body));
    try {
      return await fetch(url, {
        ...options,
        headers: { ...(options.headers as Record<string, string> ?? {}), Authorization: `Bearer ${tok}` },
        signal: abort.signal,
      });
    } catch (e) {
      // A timeout, not an AbortError: nothing cancelled it, and it must be told
      // as the network it is (networkRequest.ts).
      if (abort.signal.aborted) throw new RequestTimeoutError(DRIVE_TIMEOUT);
      throw e;
    } finally {
      // The answer has started: reading it is not timed (see the budget).
      clearTimeout(timer);
    }
  };
  const token = await getToken(interactive);
  const resp = await doFetch(token);
  if (resp.status === 401) {
    // This one only: the answer may come late, once another request has had
    // the same refusal and a new token with it.
    forgetToken(token);
    if (isNative()) {
      // Play services would hand the same dead token straight back: evict it
      // first, then ask again — silently, a grant needs no gesture here.
      const { GoogleDriveAuth } = await import('../native/googleDriveAuth');
      await GoogleDriveAuth.clearToken({ token }).catch(() => { /* asking again is still worth it */ });
    }
    // On the web, a fresh one needs a gesture: getToken says so (NEEDS_AUTH).
    return refusalTold(await doFetch(await getToken(interactive)));
  }
  return refusalTold(resp);
}

/** Drive says « too many requests » with a 403 whose reason is a rate limit
 *  (userRateLimitExceeded, rateLimitExceeded) — Google's own advice is to treat
 *  it as a 429. Answered as one, so that it reads « momentanément
 *  indisponible » and retries like one (the user, 2026-12-06). With a 403 too,
 *  that the account has no room left: thrown, for every caller to say so
 *  (DriveFullError). Any other 403 (rights) is left as it is. */
async function refusalTold(resp: Response): Promise<Response> {
  if (resp.status !== 403 || typeof resp.clone !== 'function') return resp;
  // Bounded like any body read here (bodyWithin): a stalled 403 must not hold.
  const body = await withinMs(resp.clone().text(), DRIVE_ANSWER_MS).catch(() => '');
  if (/"storageQuotaExceeded"/i.test(body)) throw new DriveFullError();
  if (!/"(user)?RateLimitExceeded"/i.test(body)) return resp;
  return new Response(body, { status: 429, statusText: 'Rate limit (403)', headers: resp.headers });
}

/** Who the connected account is, from Drive's own about.get — strictly: a
 *  failure throws, and an answer without the account's id throws too. The
 *  connect needs it (2026-12-06): without it the wrong-account and
 *  shared-account guards were skipped in silence, and data could be bound to
 *  the wrong account. Bounded like any Drive request, so a stalled answer no
 *  longer leaves Connect on « Connexion… » for good.
 *  `token` null: the connect's own call, made through driveRequest, so that a
 *  token Google hands back already dead (401 — Play services' cache, see
 *  driveRequest) is replaced as on every other call, instead of failing the
 *  connect for the hour. */
async function readDriveIdentity(token: string | null): Promise<{ googleId: string; email: string }> {
  const url = 'https://www.googleapis.com/drive/v3/about?fields=user(permissionId,emailAddress)';
  const read = async (resp: Response) => {
    if (!resp.ok) throw new HttpError(resp.status, `drive_identity: ${resp.status}`);
    const user = ((await readJson(resp)) as { user?: { permissionId?: string; emailAddress?: string } }).user;
    if (!user?.permissionId) throw new Error('drive_identity: no account id');
    return { googleId: user.permissionId, email: user.emailAddress ?? '' };
  };
  if (token === null) return read(await driveRequest(url, {}, true));
  return timedFetch(url, {
    timeoutMs: driveAnswerBudgetMs(undefined),
    init: { headers: { Authorization: `Bearer ${token}` } },
  }, read);
}

/** The same, best-effort: on any failure an empty identity, exactly as when
 *  this information was never available at all — for backfillLoginHint, which
 *  must stay silent. */
function fetchDriveIdentity(token: string): Promise<{ googleId: string; email: string }> {
  return readDriveIdentity(token).catch(() => ({ googleId: '', email: '' }));
}

/** Records the account for connections that never got one.
 *
 *  Kept with no deadline: a migration of state stored for the long term (a
 *  connection made before 2026-09-14 on a device away since then).
 *
 *  The email is what `login_hint` carries, and without it a renewal is not the
 *  window that closes by itself — it is the account chooser, answered by hand,
 *  once an hour. connectDrive has always meant to record it, but until
 *  2026-09-14 it asked oauth2/v3/userinfo, which this app's scopes never
 *  authorised: the call failed for everyone, silently. So every connection made
 *  before that date carries an empty hint and pays for it on every renewal,
 *  and reconnecting — the one thing that would fix it — is precisely what the
 *  user is trying to avoid.
 *
 *  Runs off a token already in hand and never asks for one, so it cannot itself
 *  raise a window. The owner is backfilled in the same pass, since it went
 *  missing for the same reason and the account guards are dark without it. */
async function backfillLoginHint(): Promise<void> {
  if (!isDriveConnected() || !hasValidToken()) return;
  if (localStorage.getItem(lsHint()) && localStorage.getItem(lsOwner())) return;
  const { googleId, email } = await fetchDriveIdentity(accessToken!);
  if (email && !localStorage.getItem(lsHint())) localStorage.setItem(lsHint(), email);
  if (googleId && !localStorage.getItem(lsOwner())) {
    localStorage.setItem(lsOwner(), googleId);
    // Stamped together: initDriveForUser compares the two and would discard a
    // perfectly good token if only one of them appeared.
    localStorage.setItem(LS_TOKEN_OWNER, googleId);
  }
}

/** `chosen`: the data file picked after a 'choose' answer.
 *  `deferCreate`: on an account with nothing on it, make nothing yet and
 *  answer 'empty_account' — the welcome screen's restore, which first asks for
 *  a name and may be cancelled there (an identity made for nobody would later
 *  hand its random id to every device that connects). `createDriveIdentity`
 *  makes it once the name is given. */
export async function connectDrive(chosen?: string, opts: { deferCreate?: boolean } = {}): Promise<ConnectResult> {
  // Known offline: said at once, before anything is touched — offline, the
  // sign-in script never arrives, and the failure used to come before any
  // status was shown, so the button did nothing at all (2026-12-06).
  if (isOffline()) throw new NetworkFailure('offline');
  await initDriveClient();
  if (!tokenClient && !isNative()) throw new Error('Drive client not ready');
  setStatus('connecting');
  // A (re)connect starts from zero: whatever merge base or failure flag might
  // linger from a previous connection is void — the Drive file may have been
  // reverted, replaced, or written by anything while we were detached, and a
  // stale base would let the timestamp logic silently pick a side (2026-08-31:
  // this is exactly how a user lost hours — see the decision below).
  localStorage.removeItem(lsSyncedTs());
  localStorage.removeItem(lsSyncedVersion());
  localStorage.removeItem(lsFailed());
  localStorage.removeItem(lsInflight());
  localStorage.removeItem(lsUnacked());
  forgetLayout();
  // What this attempt records of the account, so that a failure before
  // anything is bound takes it back (see the catch).
  let recordedOwner = false;
  const hintBefore = localStorage.getItem(lsHint());
  try {
    // A second call, after the person picked among several data sets, has the
    // token the first one got.
    if (!chosen || !hasValidToken()) await requestToken('consent');
    // Who the account is, from Drive's own about.get — which the drive.file
    // scope authorises. It used to come from oauth2/v3/userinfo, which needs an
    // openid/email/profile scope this app never requests: the call answered 401,
    // its error body parsed fine, and `sub` came back undefined. So until
    // 2026-09-14 no owner and no email was ever recorded, for anyone — which
    // silently disabled the wrong-account and shared-account guards below, the
    // token's cross-account check, and let the welcome screen's recovery create
    // a second copy of a user already on the device.
    // Strict since 2026-12-06: an account that cannot be identified aborts the
    // connect, rather than skip the two guards below in silence.
    const { googleId, email } = await readDriveIdentity(null);

    const existingOwner = localStorage.getItem(lsOwner());
    if (existingOwner && googleId && existingOwner !== googleId) {
      clearStoredToken();
      setStatus('disconnected');
      return { action: 'wrong_account', existingEmail: localStorage.getItem(lsHint()) ?? '', newEmail: email };
    }

    // What the account holds decides what this user binds to (identityPolicy.ts):
    // an identity already there, a file still at the root, nothing — or data
    // that are already another user of this device, refused before anything
    // is bound (the user's rule, 2026-12-06).
    const io = driveIo(true);
    const account = await readAccount(io);
    const { others, byFile, disconnected } = await otherUsersByFile(googleId);
    const inputs: FirstConnectInputs = {
      account, localId: _state.userId, otherLocalUserIds: others, localUsersByFileId: byFile,
      // Not for a user reconnecting to its own account: two users of this
      // device who both once used it would otherwise lock each other out.
      disconnectedSameAccount: existingOwner && existingOwner === googleId ? [] : disconnected,
    };
    let decision = chosen ? decideChosen(chosen, inputs) : decideFirstConnect(inputs);
    if (decision.action === 'on_device' || decision.action === 'choose') {
      // The token just obtained does belong to this account; saying so keeps
      // initDriveForUser from discarding it if that other user is opened next.
      if (googleId) localStorage.setItem(LS_TOKEN_OWNER, googleId);
      setStatus('disconnected');
      if (decision.action === 'on_device') {
        const name = (await loadUser(decision.userId).catch(() => undefined))?.name ?? '';
        return { action: 'identity_on_device', userId: decision.userId, name };
      }
      const candidates = await Promise.all(decision.fileIds.map(async fileId => ({ fileId, name: await readUserName(io, fileId) })));
      return { action: 'choose', candidates };
    }

    if (email)    localStorage.setItem(lsHint(), email);
    if (googleId) {
      recordedOwner = !existingOwner;
      localStorage.setItem(lsOwner(), googleId);
      // The token was obtained before the owner was known (first connect), so
      // stamp it here too — otherwise the cross-account guard in
      // initDriveForUser has nothing to compare against for this very token.
      localStorage.setItem(LS_TOKEN_OWNER, googleId);
    }

    if (decision.action === 'create' && opts.deferCreate) {
      // The account and the owner are recorded above, as by any connect; the
      // file comes with the name (createDriveIdentity).
      setStatus('disconnected');
      return { action: 'empty_account' };
    }

    let fileId: string;
    let created = false;
    if (decision.action === 'create') {
      let made = await createIdentity(io, _state.userId);
      if (made === 'lost') {
        // Another device made an identity on this account at the same moment:
        // decide again on what the account now holds — a refusal or a choice
        // now is the rare race's own, said as a failure to retry.
        decision = decideFirstConnect({ ...inputs, account: await readAccount(io) });
        if (decision.action !== 'bind') throw new Error('drive_create_failed: another identity was made at the same moment');
        made = null as never;
      }
      if (made) {
        fileId = made.fileId;
        // Found rather than made: it may hold this user's data from another
        // device, and is read below like any found file.
        created = made.made;
        _state.identityFolder = made.folderId;
        boundIdentity = _state.userId;
      } else {
        fileId = (decision as { fileId: string }).fileId;
        boundIdentity = (decision as { identity: string | null }).identity;
      }
    } else {
      fileId = decision.fileId;
      boundIdentity = decision.identity;
    }
    _state.fileId = fileId;
    localStorage.setItem(lsFileId(), _state.fileId);
    localStorage.setItem(lsConnected(), '1');

    // Just-created file: empty by construction, nothing to read or arbitrate —
    // local is the only copy and the connect flow pushes it.
    if (created) { setStatus('connected'); return { action: 'none' }; }

    // A FOUND file must be read; readDriveFile throws if it can't be (pushing
    // over data nobody has seen would erase it), and reports an unparseable
    // husk as 'empty' (looked, nothing usable — local may push, Drive's
    // revision history keeps the husk anyway).
    const file = await readDriveFile(true);
    setStatus('connected');
    // Deliberately NOT reconcileDriveData: connecting must behave as if this
    // device had never been connected. Across a disconnect gap, no bookkeeping
    // comparison holds — the file may since have been reverted to an older
    // revision, which is exactly what the user may be trying to make win. So:
    // if both sides hold anything, it is always the user's call — force the
    // conflict modal. The only two cases decided here are the ones with
    // genuinely nothing to arbitrate: an empty Drive (keep local, the connect
    // flow pushes it) and a never-modified local (take Drive's).
    if (file.status === 'empty') return { action: 'none' };
    const { _lastModified, _deviceId, ...clean } = file.data;
    const driveTs = _lastModified ?? 0;
    const state = clean as AppState;
    const driveDeviceId = _deviceId ?? null;
    if (getLocalTimestamp() === 0 && getEditSeq() === 0) return { action: 'apply', state, driveTs, version: file.version, driveDeviceId };
    return { action: 'conflict', state, driveTs, version: file.version, driveDeviceId };

  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    // A first connect that failed binds nothing: 'disconnected', not a red
    // cloud with no file behind it (2026-12-06) — the caller says why.
    const cancelled = msg.includes('popup_closed') || msg.includes('access_denied');
    // Nor does it keep the account it named (the tester, 2026-12-06): Drive's
    // file could not be looked for or made, nothing is bound, and an owner left
    // behind would turn a retry with another account into « mauvais compte ».
    // Only what this attempt wrote: an owner from before stays.
    if (!isDriveConnected() && recordedOwner) {
      localStorage.removeItem(lsOwner());
      if (hintBefore === null) localStorage.removeItem(lsHint());
      else localStorage.setItem(lsHint(), hintBefore);
      // And the token with its owner label (LS_TOKEN_OWNER): left behind, a
      // retry with another account could store that one's token under this
      // label, and another user bound to this account would use it (the third
      // reviewer). A connect asks consent anyway.
      clearStoredToken();
    }
    setStatus(cancelled || !isDriveConnected() ? 'disconnected' : 'error');
    throw e;
  }
}

export function disconnectDrive(): void {
  connection++;
  if (_state.syncTimer)  { clearTimeout(_state.syncTimer);  _state.syncTimer  = null; }
  if (_state.retryTimer) { clearTimeout(_state.retryTimer); _state.retryTimer = null; }
  _state.pendingState = null;
  if (isNative()) {
    // Same intent as GIS's revoke below: the next connect asks consent again.
    const account = localStorage.getItem(lsHint()) || undefined;
    void import('../native/googleDriveAuth')
      .then(m => m.GoogleDriveAuth.revoke({ account }))
      .catch(() => { /* best-effort, as on the web */ });
    clearStoredToken();
  } else {
    if (hasValidToken()) (window as Gis).google?.accounts?.oauth2?.revoke(accessToken, () => {});
    clearStoredToken();
  }
  _state.fileId = null;
  forgetLayout();
  localStorage.removeItem(lsFileId());
  localStorage.removeItem(lsConnected());
  localStorage.removeItem(lsHint());
  localStorage.removeItem(lsSyncedTs());      // merge bases are void once detached:
  localStorage.removeItem(lsSyncedVersion()); // the file may be reverted/replaced meanwhile
  localStorage.removeItem(lsFailed());
  setStatus('disconnected');
}

/** `asked`: a click on the cloud, as opposed to a timer. */
async function flushSync(interactive = false, asked = false): Promise<void> {
  // The user is arbitrating a conflict: NOTHING may push. A background flush
  // here used to answer in their place — and then be silently reverted by
  // their answer, losing whichever side it had pushed.
  if (conflictPending) return;
  // The library cannot be written to this device: nothing goes to Drive, nor
  // is it read (librarySaveFailing). Red, not gold: no timer is running. The
  // write that goes through at last sends it all (store.ts's retrySave).
  if (librarySaveFailing()) { if (isDriveConnected() && _state.pendingState) setStatus('error'); return; }
  if (!_state.fileId || !_state.pendingState || _state.flushInProgress) return;
  if (_state.retryTimer) { clearTimeout(_state.retryTimer); _state.retryTimer = null; }
  // Of this connection: see `connection`. The rest of the flush is dropped if
  // it ends meanwhile, but `flushInProgress` stays up until the request is
  // over — a reconnect's own upload must not race this one on the same file.
  const mine = connection;
  const own = _state;
  _state.flushInProgress = true;
  let settled!: () => void;
  const ending = flushSettled = new Promise<void>(resolve => { settled = resolve; });
  // Blue from the start, not from the upload (2026-10-19): the precondition
  // below is a round trip to Drive, and a full read of the file when the
  // version has moved — the cloud stayed yellow through all of it, and a click
  // on it seemed to do nothing for a moment. A flush that stops before pushing
  // (a conflict to arbitrate, nothing left to send) puts back what was shown;
  // see the `finally`.
  const shownBefore = _state.status;
  setStatus('syncing');
  // Consumed only once the push is committed to — restored by the catch if the
  // upload itself fails, untouched when we bail out before it.
  let consumed: AppState | null = null;
  try {
    // ── Precondition: never overwrite a Drive nobody has looked at. ──
    // A push is a WHOLE-FILE replacement, so it is only safe over content we
    // can prove is our own last sync point: Drive's server-side version must
    // equal the recorded base. Anything else — no base (fresh connect,
    // pre-redesign install), or a version moved by another device/tab/session,
    // however long ago this session last looked — goes through a full
    // reconciliation first, and only "local is the version to keep" may
    // proceed to push. This runs on EVERY flush: a session's age no longer
    // buys it the right to overwrite blind (a tab left open overnight was
    // exactly how a user lost hours of work).
    const base = getSyncedVersion();
    const mustReconcile = base === null || (await getDriveVersion(interactive)) !== base;
    if (mine !== connection) return;
    // Drive where we left it: what was sent long ago will not land now.
    if (!mustReconcile) settleUnacked();
    if (mustReconcile) {
      if (!reconcileHook) return;        // registered at boot; nothing sane to do without it
      const localWins = await reconcileHook(interactive, !asked);
      if (mine !== connection) return;
      // 'apply' replaced what the buffer holds; 'conflict' means the user is
      // mid-decision (conflictPending now blocks re-entry) — either way the
      // buffered state must not be pushed.
      // Drive answered: an older failure is no longer the reason for anything
      // (a click would have shown it over the conflict modal — the fourth
      // reviewer, 2026-12-06).
      lastFlushError = null;
      if (!localWins) return;
      if (!_state.pendingState) return;  // the reconciliation may have cleared it
    }

    consumed = _state.pendingState;
    if (!consumed) return;
    const seq = _state.pendingSeq;       // counter for the content being pushed, captured NOW:
    _state.pendingState = null;          // edits landing during the upload stay counted as unsynced
    setStatus('syncing');

    const ts = Date.now();
    const { id: _id, ...stateWithoutId } = consumed;
    // _lastModified/_deviceId still stamped: clients running the pre-redesign
    // code read them, and _lastModified is the content stamp reconcilePolicy.ts
    // compares (phantom version bumps, a base with no version).
    const payload = JSON.stringify({ ...stateWithoutId, _lastModified: ts, _deviceId: getDeviceId() });
    // Noted before it leaves: if Drive commits it and the answer is lost, the
    // next read can still tell it is ours (recogniseOwnLandedWrite). The note
    // of an earlier one still unanswered is kept: it may land after this one
    // (ownLateWrite).
    keepUnackedNote();
    localStorage.setItem(lsInflight(), JSON.stringify({ ts, seq, page: PAGE_ID } satisfies InflightWrite));
    const resp = await driveRequest(
      `https://www.googleapis.com/upload/drive/v3/files/${_state.fileId}?uploadType=media&fields=version`,
      { method: 'PATCH', body: payload, headers: { 'Content-Type': 'application/json' } },
      interactive,
    );
    if (!resp.ok) throw new HttpError(resp.status, `upload failed: ${resp.status}`);
    // The response carries the file's post-write version — the next flush's
    // precondition. If it can't be parsed, record no base: the next flush then
    // re-reads before pushing (safe), instead of trusting a stale one.
    let version: string | null = null;
    try {
      // Bounded (bodyWithin): a stalled answer must not hold the flush.
      const v = (JSON.parse(await bodyWithin(resp)) as { version?: string | number }).version;
      version = v != null ? String(v) : null;
    } catch { /* keep null */ }
    if (mine !== connection) return;
    recordSyncPoint(ts, version, seq);
    sendAgainAtOnce();
    _state.firstPendingAt = _state.pendingState ? Date.now() : null;
    // Edits made during the upload: their own timer may have fired into this
    // flush and been turned away (flushInProgress), leaving them gold with
    // nothing scheduled (the reviewer, 2026-12-06). Gold means a send is on
    // its way: one is.
    if (_state.pendingState && !_state.syncTimer) {
      _state.syncTimer = setTimeout(() => { _state.syncTimer = null; void flushSync(autoMayPrompt()); }, SYNC_DEBOUNCE_MS);
    }
    setStatus(_state.pendingState ? 'pending' : 'connected');
    // Pushed: Drive answered with a token in hand — the moment to look at
    // where the file lives (the parents came with the precondition's read).
    void checkDriveLayout(interactive);
  } catch (e) {
    if (mine !== connection) return;
    if (consumed && !_state.pendingState) _state.pendingState = consumed;   // pendingSeq is still its own
    if (isDriveAuthFailure(e)) {
      // Authorisation, not a sync failure: the data is safe locally, we just
      // don't have a usable token — no failure flag persisted, no reason to
      // show. But RED, not yellow (the user, 2026-12-06: gold means « the sync
      // timer is running », and nothing is scheduled here — it waits for a
      // click, which asks for the token).
      if ((e as Error).message.startsWith(AUTH_FAILED)) autoPromptFailed = true;
      // Nor is an older failure the reason any more (a logout would give it).
      lastFlushError = null;
      setStatus('error');
      return;                            // no timer retry: it would only re-ask
    }
    // Persisted so the failure outlives the tab — otherwise a reload would
    // downgrade a known-failed sync to a merely-pending one (or, before the
    // status was derived from the bookkeeping at all, to a reassuring green).
    localStorage.setItem(lsFailed(), '1');
    lastFlushError = e;
    lastFailureWasRead = false;
    setStatus('error');
    // A change made during the upload goes with the next try (syncToCloud).
    if (_state.syncTimer) { clearTimeout(_state.syncTimer); _state.syncTimer = null; }
    // No room: another try would only take it all up again. It waits for a
    // click, or for a change made once a while has gone by.
    if (e instanceof DriveFullError) { _state.fullUntil = Date.now() + FULL_WAIT_MS; return; }
    const wait = RETRY_DELAYS_MS[Math.min(_state.failures++, RETRY_DELAYS_MS.length - 1)];
    _state.retryTimer = setTimeout(() => { _state.retryTimer = null; void flushSync(autoMayPrompt()); }, wait);
  } finally {
    own.flushInProgress = false;
    if (flushSettled === ending) flushSettled = null;
    settled();
    // Reconnected while this one was ending, with something to send whose
    // timer was turned away by it.
    if (mine !== connection && _state.pendingState && isDriveConnected() && !_state.flushInProgress && !driveSyncScheduled()) {
      _state.syncTimer = setTimeout(() => { _state.syncTimer = null; void flushSync(autoMayPrompt()); }, SYNC_DEBOUNCE_MS);
    }
    // Every path that settles says so itself — pushed, failed, Drive applied
    // (markSyncedAfterApply), an edit landing meanwhile (syncToCloud). Still
    // blue here means the flush stopped short and nothing was decided.
    // Gold only with a timer running (the user, 2026-12-06): it was this
    // flush's. A copy left waiting for a window to close has none, and nothing
    // of this device's to send.
    if (mine === connection && _state.status === 'syncing') {
      setStatus(librarySaveFailing() ? 'error'
        : shownBefore === 'pending' && !driveSyncScheduled() && !hasUnsyncedChanges() ? 'connected'
        : shownBefore);
    }
  }
}

/** Automatic paths ask for a token as readily as a click does — syncing should
 *  not be something users have to remember to do. The one exception is after an
 *  automatic prompt has already been declined or blocked, so it isn't reopened
 *  every 30 seconds. */
const autoMayPrompt = () => !autoPromptFailed;

// One window at a time has a user open (userWindow.ts, 2026-12-29), and nothing
// here could stand in for that: the sync point lives in localStorage, which
// windows share, so the older one's push finds Drive exactly where "it" left it
// and replaces the newer copy without a conflict. This place said otherwise
// until then (2026-09-06: "the divergence surfaces as a conflict").
export function syncToCloud(state: AppState): void {
  const now = Date.now();
  const seq = bumpEditSeq();
  try { localStorage.setItem(lsLocalTs(), String(now)); } catch { /* the counter above is what decides */ }
  if (!isDriveConnected()) return;
  _state.pendingState = state;
  _state.pendingSeq = seq;
  _state.firstPendingAt ??= now;
  // The last send failed: this change goes with its next try, which it must not
  // bring forward — someone working on through it would send the library every
  // 30 s all the same. Red, as the cloud already is.
  if (_state.retryTimer || now < _state.fullUntil) { setStatus('error'); return; }
  // Gold promises a send. Not when it cannot happen: no token in hand, and the
  // automatic paths may no longer ask for one (a window already declined) —
  // the timer below would only fail again; it waits for a click, red (the
  // tester, 2026-12-06). The Android app renews silently, so it may promise.
  const cannotSend = !hasValidToken() && autoPromptFailed && !isNative();
  setStatus(cannotSend ? 'error' : 'pending');
  if (_state.syncTimer) clearTimeout(_state.syncTimer);
  // Debounced — but never past MAX_PENDING_MS after the oldest unpushed edit.
  const delay = Math.max(0, Math.min(SYNC_DEBOUNCE_MS, _state.firstPendingAt + MAX_PENDING_MS - now));
  _state.syncTimer = setTimeout(() => { _state.syncTimer = null; void flushSync(autoMayPrompt()); }, delay);
}

/** The header's cloud button. A click clears any earlier refusal: the user is
 *  explicitly asking, so the automatic paths get to try again afterwards too. */
export async function manualSync(): Promise<void> {
  if (_state.syncTimer)  { clearTimeout(_state.syncTimer);  _state.syncTimer  = null; }
  if (_state.retryTimer) { clearTimeout(_state.retryTimer); _state.retryTimer = null; }
  autoPromptFailed = false;
  gestureRenewalRefused = false;
  sendAgainAtOnce();
  _filesFull = null;
  // A push or a refresh already under way: its outcome is this click's answer
  // (a logout reads it), not a flush that returns at once and leaves the old one.
  if (flushSettled) await flushSettled;
  if (refreshInFlight) await refreshInFlight;
  // Neither pushed nor read while the library cannot be written here (flushSync).
  if (librarySaveFailing()) { if (isDriveConnected()) setStatus('error'); return; }
  // Red with nothing to push: the boot's read of Drive failed (markReconcileFailed).
  // flushSync has nothing to send and stopped at once, so the click did
  // nothing visible (until 2026-12-06), though the cloud is the way to retry
  // that read. Read again — the very reconciliation flushSync's precondition
  // runs — and say how it went.
  if (!_state.pendingState && _state.status === 'error' && isDriveConnected() && reconcileHook && !conflictPending
    && !_state.flushInProgress) {
    // Held like a flush, so that neither a refresh nor a timer reconciles
    // alongside (two conflict modals).
    const mine = connection;
    const own = _state;
    _state.flushInProgress = true;
    setStatus('syncing');
    let localWins = false;
    try {
      localWins = await reconcileHook(true);
      if (mine !== connection) return;
      // Drive applied sets its own status (markSyncedAfterApply); a conflict
      // raised its modal. Local kept with nothing new to send is settled.
      if (localWins && getDriveStatus() === 'syncing') setStatus(hasUnsyncedChanges() ? 'pending' : 'connected');
      lastFlushError = null;
      lastFailureWasRead = false;
    } catch (e) {
      if (mine !== connection) return;
      // A Google window closed or refused: the user's own answer, nothing to
      // report. Anything else is why Drive could not be read.
      if (!isDriveAuthFailure(e)) { lastFlushError = e; lastFailureWasRead = true; }
      else lastFlushError = null;   // nor is an older failure the answer to this click
      setStatus('error');
    } finally {
      own.flushInProgress = false;
      if (mine === connection && getDriveStatus() === 'syncing') setStatus('error');
    }
    // Local kept with edits to send (resumePendingSync armed them, red again if
    // an older push had failed): the click asked to sync, so push now.
    if (localWins && _state.pendingState) {
      if (_state.syncTimer) { clearTimeout(_state.syncTimer); _state.syncTimer = null; }
      await flushSync(true, true);
    }
    return;
  }
  await flushSync(true, true);
}

/** A push is scheduled to run on its own — the debounce after an edit, or the
 *  retry after a failure. What the cloud's gold means, and nothing else (the
 *  user, 2026-12-06). */
export function driveSyncScheduled(): boolean {
  return _state.syncTimer !== null || _state.retryTimer !== null;
}

/** The flush under way settles this (manualSync waits on it). */
let flushSettled: Promise<void> | null = null;

/** Why the last sync with Drive failed, while it stays failed — for a click on
 *  the cloud, which asked and is owed an answer (header.tsx). The automatic
 *  syncs only turn the cloud red. Null once a sync succeeds. */
let lastFlushError: unknown = null;
export function lastDriveSyncError(): unknown { return lastFlushError; }
/** That failure was reading Drive (the cloud's retry of a boot read), not
 *  sending to it: nothing waits to be sent, and no timer retries it. */
let lastFailureWasRead = false;
export function lastDriveFailureWasRead(): boolean { return lastFailureWasRead; }

/** Local edits not on Drive yet, from the durable counters — what a logout
 *  must not walk away from without saying so. Those not even on this device
 *  are none of the counters' (uncountEdit). */
export function hasUnpushedChanges(): boolean { return isDriveConnected() && (hasUnsyncedChanges() || librarySaveFailing()); }

/** The conflict modal is up: nothing may push until the user has chosen. */
export function isConflictPending(): boolean { return conflictPending; }

/** How early to renew. Long enough that an ordinary click almost certainly
 *  lands inside the window during normal use, short enough not to throw away
 *  most of a fresh token's hour. */
const RENEW_AHEAD_MS = 10 * 60_000;

/** A renewal offered from a real click was REFUSED (window closed, consent
 *  denied), or blocked even so. Distinct from `autoPromptFailed`, which mostly
 *  records a window the browser BLOCKED for want of a gesture — that is not the
 *  user saying no, and it must not disable the one path that has a gesture to
 *  offer. Until the network comes back, or a click on the cloud. */
let gestureRenewalRefused = false;

/** What Google's client says when its window was closed, declined or blocked,
 *  as opposed to a window that got nowhere for want of a network. */
const isRefusal = (e: unknown) =>
  !isOffline() && /popup_closed|access_denied|popup_failed_to_open/.test(e instanceof Error ? e.message : String(e));

/** Work that needs Drive but does not live in this module: a live recording's
 *  backup, a recording's audio whose upload found no token (session/liveBackup.ts,
 *  session/db.ts).
 *
 *  Registered rather than imported, because the renewal below has to know
 *  whether ANY of it is waiting without this module learning what a recording
 *  is. `pending` must be synchronous and cheap: it is asked inside a press
 *  handler. */
export interface DrivePendingWork {
  pending: () => boolean;
  /** A token is in hand again — send what was waiting. Never raises a window. */
  resume: () => void;
}

const _pendingWork: DrivePendingWork[] = [];

export function registerDrivePendingWork(work: DrivePendingWork): void {
  _pendingWork.push(work);
}

function anyWorkPending(): boolean {
  return _pendingWork.some(w => { try { return w.pending(); } catch { return false; } });
}

/**
 * Renews the access token from a click the user was making anyway.
 *
 * This is the whole answer to "why does it ask me to reconnect every hour?".
 * A token lasts about an hour, and Google's token model can only mint a new one
 * from a user activation — so the background paths (boot, the post-edit flush
 * timer) ask at precisely the moment no gesture exists, the browser blocks the
 * window, and the cloud goes red until someone clicks it. Nothing failed:
 * the request was made at the wrong instant.
 *
 * Asking EARLY, during a pointerdown the user made for their own reasons, puts
 * the request inside a genuine activation. With consent already granted and a
 * live Google session, GIS closes its own window.
 *
 * Deliberately a press only, not keydown: typing is not a decision, and a
 * window opening mid-sentence would be worse than the problem it fixes.
 */
export function initDriveTokenRenewal(): void {
  // The Android app renews silently whenever a token is needed
  // (requestNativeToken): there is no window to smuggle into a click.
  if (isNative()) return;
  // The press that counts as a gesture depends on the pointer (HTML's
  // "activation-triggering input event"): pointerdown for a mouse, but
  // pointerup for a finger or a pen. On a touch screen the pointerdown came
  // too early — the popup was blocked, and the hourly renewal never happened
  // by touch (Safari on iOS, Chrome on Android alike).
  const renew = () => {
    if (gestureRenewalRefused || tokenRequest) return;
    // Google's window cannot get anywhere: opened all the same, and closed by
    // the user, it passed for their refusal.
    if (isOffline()) return;
    if (!isDriveConnected() || conflictPending) return;
    if (document.visibilityState !== 'visible') return;
    // GIS not up yet (earliest boot): skip rather than await it. The wait could
    // easily outlive the activation this whole mechanism depends on.
    if (!tokenClient) return;
    if (hasValidToken(RENEW_AHEAD_MS)) return;
    // Nothing waiting to go up: a token nobody is going to spend is not worth a
    // window. This is the bulk of the complaint — someone who opens Cadence to
    // PLAY, editing nothing for three hours, was still being asked once an hour
    // for a token that would have gone unused. Reading is not affected: boot
    // asks for its own token, once, on a path the user just started.
    // …and neither is anything outside this module. A live recording being
    // copied to Drive spends a token every ten minutes while editing nothing at
    // all (2026-09-17): without this it would go an hour and then stop, silently,
    // in the very session the copy exists for.
    if (!_state.pendingState && !hasUnsyncedChanges() && !anyWorkPending()) return;

    void requestTokenOnce().then(
      () => {
        gestureRenewalRefused = false;
        autoPromptFailed = false;   // there is a token again; the timers may ask
        // A flush that gave up for want of a token parked its state and left no
        // timer behind it, so nothing would push until the next edit. Send it.
        if (_state.pendingState && !_state.flushInProgress) void flushSync(true);
        for (const w of _pendingWork) { try { if (w.pending()) w.resume(); } catch { /* best-effort */ } }
      },
      (e: unknown) => { gestureRenewalRefused = isRefusal(e); },
    );
  };
  document.addEventListener('pointerdown', (e) => { if (e.pointerType === 'mouse') renew(); }, true);
  document.addEventListener('pointerup', (e) => { if (e.pointerType !== 'mouse') renew(); }, true);
}

export function initDriveVisibilitySync(): void {
  document.addEventListener('visibilitychange', () => {
    // Not in the middle of a series of failures: an app put aside twenty times
    // an hour would send everything twenty times.
    if (document.visibilityState === 'hidden' && _state.pendingState && _state.failures < 2 && Date.now() >= _state.fullUntil) {
      if (_state.syncTimer) { clearTimeout(_state.syncTimer); _state.syncTimer = null; }
      void flushSync();
    }
  });
  // Back online with a retry waiting: it runs now rather than at the end of
  // its wait, through which the cloud read red « Erreur de sync » although a
  // send was on its way (the tester, 2026-12-06). The very flush the timer
  // would have run, only sooner — nothing it could raise is new.
  window.addEventListener('online', () => {
    gestureRenewalRefused = false;
    _state.failures = 0;
    if (!_state.retryTimer || !_state.pendingState) return;
    clearTimeout(_state.retryTimer);
    _state.retryTimer = null;
    void flushSync(autoMayPrompt());
  });
}

let refreshInFlight: Promise<void> | null = null;

/**
 * Picks up what another device wrote, at a moment when that is safe — the
 * Android app and an installed PWA are almost never restarted, and boot was the
 * only time Drive was read (2026-10-06). Callers: a live recording about to be
 * saved, and the return to the foreground (main.ts).
 *
 * A version check first, so an unchanged Drive costs one small request. When
 * Drive did move, the same reconciliation as at boot decides: applied silently
 * when nothing local is waiting to go up, the conflict modal otherwise — the
 * question the next flush would have asked anyway, only asked earlier.
 *
 * Never raises a consent window (`interactive` false): on the web, with no
 * token in hand, it simply does nothing. Never throws either — offline or
 * unreachable, the next flush's precondition still guards the push.
 *
 * `careful`: the return to the foreground, where a copy found on Drive must
 * wait for a text being typed or a dialog open (main.ts). The end of a live
 * recording has both a dialog and its reason to go on.
 */
export function refreshFromDrive(careful = false): Promise<void> {
  if (!isDriveConnected() || conflictPending || !reconcileHook || !navigator.onLine || librarySaveFailing()) return Promise.resolve();
  // A flush runs its own precondition; reconciling under it would race it.
  if (_state.flushInProgress) return Promise.resolve();
  refreshInFlight ??= (async () => {
    try {
      const base = getSyncedVersion();
      if (base !== null && (await getDriveVersion(false)) === base) { settleUnacked(); void checkDriveLayout(false); return; }
      if (await reconcileHook!(false, careful)) void checkDriveLayout(false);
    } catch {
      /* no token without a window, offline, Drive unreachable — see above */
    } finally {
      refreshInFlight = null;
    }
  })();
  return refreshInFlight;
}

export type DriveFileRead =
  | { status: 'ok';    data: AppState & { _lastModified?: number; _deviceId?: string }; version: string }
  // The file exists but holds nothing parseable — the empty husk of an
  // interrupted first connect. Distinct from a FAILED read, which throws:
  // "looked and found nothing usable" may let local win; "never got to look"
  // must never.
  | { status: 'empty'; version: string };

/** Drive's server-side `version` for our file — a monotonic write counter,
 *  the clock-free ground truth for "has anyone written since we last agreed?". */
async function getDriveVersion(interactive: boolean): Promise<string> {
  if (!_state.fileId) throw new Error('drive_unreadable');
  const resp = await driveRequest(
    `https://www.googleapis.com/drive/v3/files/${_state.fileId}?fields=version,parents`, {}, interactive
  );
  if (!resp.ok) throw new HttpError(resp.status, `drive_unreadable: version ${resp.status}`);
  // Bounded like the content (bodyWithin): every flush waits on this answer.
  let version: string | number | undefined;
  const text = await bodyWithin(resp);
  // No JSON at all: a Wi-Fi login page answered in Drive's place — the network.
  // `parents`, in the same answer and so free: where the file lives, for the
  // layout check (checkDriveLayout) — read on every flush, so a file moved by
  // another device is noticed on the next one.
  let parents: unknown;
  try { ({ version, parents } = JSON.parse(text) as { version?: string | number; parents?: unknown }); } catch { throw new NetworkFailure('not_drive'); }
  if (Array.isArray(parents) && parents.every(x => typeof x === 'string')) _state.parents = parents as string[];
  if (version == null || version === '') throw new Error('drive_unreadable: no version');
  return String(version);
}

/** A response's body as text, within a budget for its size: driveRequest
 *  bounds the answer, not the reading of it, and a body that stalls must not
 *  hold a sync (or a logout waiting on it) for good. */
async function bodyWithin(resp: Response): Promise<string> {
  const reader = resp.body?.getReader();
  if (!reader) {
    // No stream to watch (a polyfill, a test double): the whole text within
    // the budget of its declared size.
    const declared = Number(resp.headers?.get('content-length') ?? '') || 0;
    return withinMs(resp.text(), DRIVE_ANSWER_MS + Math.ceil(declared / DRIVE_SLOWEST_BYTES_PER_MS));
  }
  // Each part within DRIVE_ANSWER_MS of the last — a pause, not a total: a
  // data file of a few MB on a slow line still comes, a stalled one does not
  // hold (the fourth reviewer, 2026-12-06).
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    let step: ReadableStreamReadResult<Uint8Array>;
    try { step = await withinMs(reader.read(), DRIVE_ANSWER_MS); }
    catch (e) { void reader.cancel().catch(() => {}); throw e; }
    if (step.done) break;
    parts.push(step.value);
    size += step.value.length;
  }
  const whole = new Uint8Array(size);
  let at = 0;
  for (const p of parts) { whole.set(p, at); at += p.length; }
  return new TextDecoder().decode(whole);
}

/** `p`, or a RequestTimeoutError after `ms`. */
async function withinMs<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new RequestTimeoutError(DRIVE_TIMEOUT)), ms); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** The one read primitive: version + content, or a throw. `interactive` at
 *  boot: page load is the one moment Google's flow tolerates a token request
 *  without a click. Elsewhere (a background flush) leave it false.
 *
 *  Version is fetched BEFORE the content on purpose: if a write lands between
 *  the two requests, we hold content NEWER than the recorded version, and the
 *  next precondition check simply re-reads — the safe direction. The reverse
 *  order could pair a new version with old content and mask a write. */
export async function readDriveFile(interactive = false): Promise<DriveFileRead> {
  if (!_state.fileId) throw new Error('drive_unreadable');
  const mine = connection;
  const version = await getDriveVersion(interactive);
  const resp = await driveRequest(`https://www.googleapis.com/drive/v3/files/${_state.fileId}?alt=media`, {}, interactive);
  if (!resp.ok) throw new HttpError(resp.status, `drive_unreadable: content ${resp.status}`);
  let data: unknown = null;
  // A truncated/corrupt body is 'empty' (looked, nothing usable), never
  // silently conflated with a FAILED read — those throw above, before the
  // parse, and keep their "never got to look" meaning.
  // Boot has a live token right here, which is the whole requirement — and this
  // is the one path every connected user takes on every launch, so the accounts
  // that predate the identity fix heal on their next start rather than on a
  // reconnection nobody is going to perform. Fire-and-forget: a read must not
  // wait on, or fail because of, a best-effort identity lookup.
  void backfillLoginHint();
  // The body is READ first, and a read that fails is a failed read — it throws
  // (the third reviewer, 2026-12-06). It used to share the parse's catch: a
  // download cut halfway (the network dropping, Safari suspended) came back
  // 'empty', and an empty Drive is one local may push over — unread data
  // overwritten. Only a body read whole that is no JSON is the husk.
  const text = await bodyWithin(resp);
  // Disconnected meanwhile: no longer this user's Drive to take in or compare.
  if (mine !== connection) throw new Error('drive_unreadable: disconnected');
  // A page in Drive's place (a Wi-Fi login page): nothing of Drive was read.
  if ((resp.headers?.get('content-type') ?? '').startsWith('text/html')) throw new NetworkFailure('not_drive');
  try { data = JSON.parse(text); } catch { /* husk or corrupt — 'empty' below */ }
  if (!data || typeof data !== 'object') return { status: 'empty', version };
  // Written by a newer Cadence (2026-12-11, updateRequired.ts): read by
  // nothing here, written over by nothing here — this code stops for the
  // update. Thrown as every request of a code too old for the Drive is.
  const found = (data as { schemaVersion?: unknown }).schemaVersion;
  if (typeof found === 'number' && found > SCHEMA_VERSION) {
    blockDriveForUpdate();
    requireForData(found);
    throw new Error(DRIVE_UPDATE_REQUIRED);
  }
  return { status: 'ok', data: data as AppState & { _lastModified?: number; _deviceId?: string }, version };
}

// ── Where the data file lives: the identity layout ───────────────────────────
// Since 2026-12, `cadence/{user id}/cadence-data.json` (driveLayout.ts, and
// identityPolicy.ts for what is decided). Checked after every successful push
// and boot reconciliation, from the parents the version read brought: a file
// still at the root is migrated under this user's id; one already in another
// identity makes this device take that id at its next cold start (main.ts
// registers what to do: identityRename.ts). Never inside a reconciliation,
// never while the conflict modal waits on the person.

function driveIo(interactive: boolean): DriveIo {
  return { request: (url, init) => driveRequest(url, init, interactive) };
}

/** What the layout check found that a person should know: data that are
 *  another user of this device too ('duplicate'), or an account where the
 *  migration has to wait for someone to settle what is there ('blocked'). */
export const driveLayoutNotice = signal<'duplicate' | 'blocked' | null>(null);

let onRenameNeeded: ((id: string) => void | Promise<void>) | null = null;
/** main.ts: what to do when this user's data turn out to carry another id. */
export function setRenameHook(fn: (id: string) => void | Promise<void>): void { onRenameNeeded = fn; }

/** The parents already looked at, this page: the same answer is not worked out twice. */
let layoutCheckedFor: string | null = null;
let layoutInFlight: Promise<void> | null = null;
/** A check that failed is not tried again on every push (each costs several
 *  requests, against Drive's rate limits): not before this. */
let layoutRetryAfter = 0;
const LAYOUT_RETRY_MS = 10 * 60_000;

/** What the layout check knew, forgotten: another connection, another account. */
function forgetLayout(): void {
  _state.parents = null;
  _state.identityFolder = null;
  layoutCheckedFor = null;
  layoutRetryAfter = 0;
  driveLayoutNotice.value = null;
  // Folder ids by path belong to the account they were found on: kept across
  // a switch of account, every attachment upload would aim at the old one's
  // folders and fail until a reload (the tester, 2026-12-06).
  _folderIds.clear();
}

/** The welcome screen's restore on an empty account, once a name is given
 *  (connectDrive's deferCreate): this user's identity made on the Drive, and
 *  bound. Throws when it cannot be — the user is still created, unsynced. */
export async function createDriveIdentity(): Promise<void> {
  // Decided again: while the name was typed, another device may have put
  // something on the account (an identity, or an old version's data file).
  const io = driveIo(true);
  const { others, byFile, disconnected } = await otherUsersByFile(localStorage.getItem(lsOwner()) ?? '');
  const again = decideFirstConnect({
    account: await readAccount(io), localId: _state.userId, otherLocalUserIds: others,
    localUsersByFileId: byFile, disconnectedSameAccount: disconnected,
  });
  if (again.action !== 'create') throw new Error('drive_create_failed: the account is no longer empty');
  const made = await createIdentity(io, _state.userId);
  if (made === 'lost') throw new Error('drive_create_failed: another identity was made at the same moment');
  _state.fileId = made.fileId;
  _state.identityFolder = made.folderId;
  boundIdentity = _state.userId;
  localStorage.setItem(lsFileId(), made.fileId);
  localStorage.setItem(lsConnected(), '1');
  setStatus('connected');
}

/** The identity of the data this user was just bound to by connectDrive:
 *  the welcome screen's restore creates its user with it. Null for a file
 *  still at the root (the user keeps its id; the layout check migrates the
 *  file under it). */
let boundIdentity: string | null = null;
export function connectedIdentity(): string | null { return boundIdentity; }

/** `fresh`: read the parents first (a companion folder about to be made). */
export async function checkDriveLayout(interactive: boolean, fresh = false): Promise<void> {
  if (!_state.fileId || conflictPending) return;
  // A fresh look asked while another check runs: that one first, then this.
  if (fresh && layoutInFlight) { await layoutInFlight; if (_state.identityFolder) return; }
  if (!fresh && Date.now() < layoutRetryAfter) return;
  layoutInFlight ??= (async () => {
    try {
      // The parents come with the version every push reads first; only a
      // companion folder about to be made asks for them afresh.
      if (fresh) await getDriveVersion(interactive);
      for (let round = 0; round < 2; round++) {
        const parents = _state.parents;
        const fileId = _state.fileId;
        if (!parents || !fileId) return;
        const key = `${fileId}:${parents.join(',')}`;
        if (layoutCheckedFor === key) return;
        const io = driveIo(interactive);
        const location = await classifyLocation(io, fileId, parents);
        _state.identityFolder = location.kind === 'identity' ? location.folderId : null;
        const decision = decideLayout({ location, localId: _state.userId, localUserIds: await getAllUserIds() });
        if (decision.action === 'migrate') {
          const out = await migrateFile(io, fileId, parents, _state.userId, mayMigrate);
          if (out.outcome === 'blocked') { driveLayoutNotice.value = 'blocked'; layoutCheckedFor = key; return; }
          // Moved — by this device or another: read where it is now, and decide again.
          await getDriveVersion(interactive);
          continue;
        }
        if (decision.action === 'converge') {
          driveLayoutNotice.value = null;
          const ext = await convergeCompanionFolder(io, decision.folderId, localStorage.getItem(lsFolderId()));
          if (ext) localStorage.setItem(lsFolderId(), ext);
          // Paths cached under a companion folder emptied into this one would
          // keep sending files there.
          _folderIds.clear();
        } else if (decision.action === 'rename') {
          await onRenameNeeded?.(decision.id);
        } else if (decision.action === 'duplicate') {
          driveLayoutNotice.value = 'duplicate';
        }
        layoutCheckedFor = key;
        return;
      }
    } catch (e) {
      // Best-effort: the data sync itself goes by the file's id and does not
      // depend on any of this; a push some minutes on looks again.
      layoutRetryAfter = Date.now() + LAYOUT_RETRY_MS;
      console.warn('[drive] layout check failed', e);
    } finally {
      layoutInFlight = null;
    }
  })();
  return layoutInFlight;
}

// ── Companion files ───────────────────────────────────────────────────────────
// Everything above synchronises ONE file: the user blob, small, mutable, and
// merged under a version/counter protocol because two devices can genuinely
// edit it at once.
//
// Session recordings are the opposite on every count. They are large, and they
// are WRITE-ONCE: a recording is never edited after it exists, so two devices
// can never disagree about its contents. Putting them in the blob would have
// made every unrelated edit — a card renamed, a review logged — re-serialise
// and re-upload tens of megabytes, and would have needed an arbitrary size cap
// to stay tolerable (2026-09-08: that was the first implementation; this
// replaced it).
//
// As separate files they cost nothing until asked for, need no merge logic at
// all, and are bounded only by the user's own Drive quota. The blob keeps just
// the file id, which is a few dozen bytes.
//
// The `drive.file` scope reaches only files this app created, so these are
// visible and deletable by the user in their own Drive but invisible to
// Cadence unless Cadence made them. A user deleting one there is a case the
// callers must survive — see downloadCompanionFile's 404.

/** Companion files go in a folder of their own rather than loose in Drive's
 *  root next to cadence-data.json: thirty recordings would otherwise be thirty
 *  items in the user's own Drive, which is their space, not ours.
 *
 *  Named alongside `cadence-data.json` — the blob and its external companions,
 *  recognisable as a pair when someone finds them in their Drive. */
const COMPANION_FOLDER_NAME = 'cadence-data-ext';
const lsFolderId = (uid = _state.userId) => userKey('driveFolderId', uid);

/** Thrown when a companion operation is asked for without a usable Drive
 *  connection. Distinct from a failed upload: nothing was attempted, and the
 *  answer is to connect, not to retry. */
export const DRIVE_NOT_CONNECTED = 'drive_not_connected';

/** The recordings folder, created on first use. Memoised in localStorage per
 *  user, and re-created transparently if the user deleted it in Drive — an
 *  empty search result is not an error, it just means making it again. */
async function companionFolderId(interactive: boolean): Promise<string>;
async function companionFolderId(interactive: boolean, create: false): Promise<string | null>;
async function companionFolderId(interactive: boolean, create = true): Promise<string | null> {
  // Looking cannot duplicate anything, so it never waits on a creation.
  // Creating shares its promise, which is what stops two callers from making
  // two `cadence-data-ext` folders — see `_creating`.
  if (!create) return resolveCompanionFolder(interactive, false);
  return shareInFlight(`root:${_state.userId}`, () => resolveCompanionFolder(interactive, true));
}

async function resolveCompanionFolder(interactive: boolean, create: boolean): Promise<string | null> {
  const cached = localStorage.getItem(lsFolderId());
  if (cached) {
    // Confirm it still exists: a folder the user trashed would otherwise make
    // every upload fail forever with a 404 no retry could fix.
    const check = await driveRequest(
      `https://www.googleapis.com/drive/v3/files/${cached}?fields=id,trashed`, {}, interactive,
    );
    if (check.ok) {
      const info = await check.json() as { trashed?: boolean };
      if (!info.trashed) return cached;
    } else if (check.status !== 404) {
      // A busy or failing Drive says nothing about the folder: keep it, and
      // fail this attempt (2026-12-06). Forgetting it here sent the next step
      // looking for, and on a failed search creating, another one.
      throw new HttpError(check.status, `companion_folder_failed: ${check.status}`);
    }
    localStorage.removeItem(lsFolderId());
  }

  // In the new layout, the companion folder is the one beside the data file,
  // and only that one: searching the whole Drive by name would find another
  // identity's. The layout is made known first when a folder may be created.
  if (create && !_state.identityFolder) await checkDriveLayout(interactive, true).catch(() => { /* the old way, below */ });
  if (_state.identityFolder) {
    const inside = await companionFolderIn(driveIo(interactive), _state.identityFolder, create);
    if (inside) localStorage.setItem(lsFolderId(), inside);
    return inside;
  }
  // The layout is not known (the file still at the root, moved elsewhere by
  // hand, or a check that failed): only one at the root may be taken — one
  // inside an identity folder belongs to that identity.
  const q = encodeURIComponent(
    `'root' in parents and name='${COMPANION_FOLDER_NAME}' and mimeType='application/vnd.google-apps.folder' and trashed=false`,
  );
  const search = await driveRequest(
    `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id)&spaces=drive`, {}, interactive,
  );
  // A search that failed is not "absent", and must not read so — for creating
  // above all (2026-12-06): it used to go on and make a second
  // `cadence-data-ext`, scattering the files between two folders.
  if (!search.ok) throw new HttpError(search.status, `companion_folder_failed: ${search.status}`);
  const found = (await search.json() as { files?: Array<{ id: string }> }).files;
  if (found?.length) {
    localStorage.setItem(lsFolderId(), found[0]!.id);
    return found[0]!.id;
  }
  if (!create) return null;

  const created = await driveRequest('https://www.googleapis.com/drive/v3/files', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: COMPANION_FOLDER_NAME, mimeType: 'application/vnd.google-apps.folder' }),
  }, interactive);
  if (!created.ok) throw new HttpError(created.status, `companion_folder_failed: ${created.status}`);
  const id = ((await created.json()) as { id?: string }).id;
  if (!id) throw new Error('companion_folder_failed: no id');
  localStorage.setItem(lsFolderId(), id);
  return id;
}

/** Uploads `blob` as a new file and returns its Drive id.
 *
 *  Multipart rather than resumable: an interrupted upload of a write-once file
 *  costs a retry and nothing else, because the local copy is still there —
 *  callers keep it until this resolves. Resumable would buy a faster retry on
 *  very large recordings at the cost of a second protocol; worth revisiting if
 *  people actually report failing uploads. */
export async function uploadCompanionFile(
  name: string, blob: Blob, interactive = false,
): Promise<string> {
  if (!_state.fileId) throw new Error(DRIVE_NOT_CONNECTED);
  return uploadIntoFolder(await companionFolderId(interactive), name, blob, interactive);
}

/** Drive refused a companion file of this size for want of room: one as big is
 *  not sent again by itself for a while — a recording is hundreds of megabytes,
 *  and each return to the app or renewed token took it up again. A smaller one
 *  may still fit. A click (`interactive`) always tries. */
let _filesFull: { bytes: number; until: number } | null = null;

async function uploadIntoFolder(parent: string, name: string, blob: Blob, interactive: boolean): Promise<string> {
  if (!interactive && _filesFull && blob.size >= _filesFull.bytes && Date.now() < _filesFull.until) throw new DriveFullError();
  const boundary = `cadence${Math.random().toString(36).slice(2)}`;
  const metadata = JSON.stringify({ name, parents: [parent] });
  const body = new Blob([
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n`,
    `--${boundary}\r\nContent-Type: ${blob.type || 'application/octet-stream'}\r\n\r\n`,
    blob,
    `\r\n--${boundary}--\r\n`,
  ]);
  const resp = await driveRequest(
    'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id',
    { method: 'POST', body, headers: { 'Content-Type': `multipart/related; boundary=${boundary}` } },
    interactive,
  ).catch((e: unknown) => {
    if (e instanceof DriveFullError) _filesFull = { bytes: blob.size, until: Date.now() + FULL_WAIT_MS };
    throw e;
  });
  if (_filesFull && blob.size >= _filesFull.bytes) _filesFull = null;
  if (!resp.ok) throw new HttpError(resp.status, `companion_upload_failed: ${resp.status}`);
  return ((await resp.json()) as { id: string }).id;
}

/** Fetches a companion file's bytes. Returns null when the file is gone —
 *  the user may have deleted it from their own Drive, which is their right and
 *  must read as "no longer there", not as a failure to retry. */
export async function downloadCompanionFile(
  fileId: string, interactive = false,
  onProgress?: (loaded: number, total: number | null) => void,
  /** Stops the download (2026-11-05: a re-analysis from Drive can be
   *  cancelled while its recording comes). Heeded once the answer has started —
   *  the bytes are where the time goes; driveRequest keeps its own budget on
   *  the wait before it. Rejects with an AbortError. */
  signal?: AbortSignal,
): Promise<Blob | null> {
  if (!_state.fileId) throw new Error(DRIVE_NOT_CONNECTED);
  const resp = await driveRequest(
    `https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`, {}, interactive,
  );
  if (signal?.aborted) {
    void resp.body?.cancel();
    throw new DOMException('Aborted', 'AbortError');
  }
  if (resp.status === 404) return null;
  if (!resp.ok) throw new HttpError(resp.status, `companion_download_failed: ${resp.status}`);
  if ((!onProgress && !signal) || !resp.body) return resp.blob();
  return readWithProgress(resp, onProgress ?? (() => {}), signal);
}

/** Thrown by readCompanionRange when the file is no longer on Drive. */
export const COMPANION_GONE = 'companion_gone';

/** Bytes [start, end) of a companion file — a passage of a recording, read
 *  without the rest of it (session/audio/remotePassage.ts). Drive answers a
 *  Range with 206; anything else is an error here, so that a server ignoring
 *  the Range never pours a whole recording into a read of 64 KB. */
export async function readCompanionRange(fileId: string, start: number, end: number, interactive = false): Promise<Uint8Array> {
  if (!_state.fileId) throw new Error(DRIVE_NOT_CONNECTED);
  const resp = await driveRequest(
    `https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`,
    { headers: { Range: `bytes=${start}-${end - 1}` } },
    interactive,
  );
  if (resp.status === 404) throw new Error(COMPANION_GONE);
  if (resp.status !== 206) {
    void resp.body?.cancel();
    throw new HttpError(resp.status, `companion_range_failed: ${resp.status}`);
  }
  return new Uint8Array(await resp.arrayBuffer());
}

/** What `resp.blob()` does, counting as it goes — a recording is hundreds of
 *  megabytes, and a bar that sits at nothing for a minute reads as stuck.
 *
 *  Folded into a Blob every few megabytes rather than kept as a list of chunks
 *  to join at the end: a Blob made of Blobs refers to them instead of copying,
 *  and the browser may keep a large one on disk, so this never holds more than
 *  one fold's worth in JavaScript memory. Joining at the end would hold the
 *  whole recording twice, on a phone. */
async function readWithProgress(resp: Response, onProgress: (loaded: number, total: number | null) => void, signal?: AbortSignal): Promise<Blob> {
  const FOLD_BYTES = 8 * 1024 * 1024;
  const type = resp.headers.get('content-type') ?? '';
  const total = Number(resp.headers.get('content-length')) || null;
  const reader = resp.body!.getReader();
  let folded = new Blob([], { type });
  let pending: Uint8Array[] = [];
  let pendingBytes = 0, loaded = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (signal?.aborted) {
      void reader.cancel();
      throw new DOMException('Aborted', 'AbortError');
    }
    pending.push(value);
    pendingBytes += value.byteLength;
    loaded += value.byteLength;
    if (pendingBytes >= FOLD_BYTES) {
      folded = new Blob([folded, ...pending as BlobPart[]], { type });
      pending = [];
      pendingBytes = 0;
    }
    onProgress(loaded, total);
  }
  return new Blob([folded, ...pending as BlobPart[]], { type });
}

/** Best-effort: a companion file that cannot be deleted right now (offline,
 *  no token) must not stop the session it belonged to from being deleted
 *  locally. It becomes an orphan in the user's Drive, visible and deletable
 *  by them, which is a far better failure than a session that refuses to go. */
export async function deleteCompanionFile(fileId: string, interactive = false): Promise<boolean> {
  if (!_state.fileId) return false;
  try {
    // Deleting a FOLDER takes everything in it along (files.delete: "all
    // descendants owned by the user are also deleted"), in one request.
    const resp = await driveRequest(
      `https://www.googleapis.com/drive/v3/files/${fileId}`, { method: 'DELETE' }, interactive,
    );
    return resp.ok || resp.status === 404;
  } catch {
    return false;
  }
}

// ── Nested companion folders (2026-09-17) ──────────────────────────────────────
// For a companion made of several files that belong together — a live
// recording's incremental backup (session/liveBackup.ts) — as opposed to one
// file per recording. Generic on purpose: nothing below knows what goes in them.

/** Whether a token is in hand right now. Callers running without a gesture
 *  check this first rather than provoke a NEEDS_AUTH they would only swallow. */
export function hasDriveToken(): boolean { return hasValidToken(); }

export interface DriveChild {
  id: string;
  name: string;
  mimeType: string;
  size?: string;
  /** RFC 3339. Carried because an orphan sweep must be able to leave recent
   *  files alone: a file uploaded by another device is unreferenced here until
   *  that device pushes the blob, and the two are minutes apart at worst. */
  createdTime?: string;
}

const FOLDER_MIME = 'application/vnd.google-apps.folder';
/** Escaped for a `q` literal. The names here are ours (ids, fixed words), but a
 *  query built from a string should not rely on that. */
const qLiteral = (s: string) => s.replace(/\\/g, '\\\\').replace(/'/g, "\\'");

/** Folder ids by path, for this page's life: a backup looks its folder up on
 *  every press otherwise. A folder the user trashed meanwhile turns the next
 *  write into a failure, and the caller drops the entry (forgetCompanionPath). */
const _folderIds = new Map<string, string>();

/** Resolutions that are CREATING, still in flight, shared by key.
 *
 *  Finding-then-creating is two round trips, and nothing made them one act:
 *  two uploads starting together both searched for `cadence-data-ext`, both
 *  found nothing, and both created one. A restore fires a whole library's
 *  uploads at once — plus the recordings, plus the conversion pass — so the
 *  user ended up with SEVERAL companion folders, their attachments scattered
 *  between them and `localStorage` naming whichever won the last write
 *  (reported 2026-09-25 on a real restore).
 *
 *  Sharing the in-flight promise rather than serialising every call: callers
 *  wanting the same folder collapse into one request, and callers wanting
 *  different ones still run in parallel. Cleared when it settles, so a failure
 *  is retried rather than remembered. */
const _creating = new Map<string, Promise<string | null>>();

function shareInFlight(key: string, run: () => Promise<string | null>): Promise<string | null> {
  const existing = _creating.get(key);
  if (existing) return existing;
  const started = run().finally(() => { _creating.delete(key); });
  _creating.set(key, started);
  return started;
}

/** The folder at `path` below the companion folder, created as needed. */
export async function companionPathId(path: string[], interactive = false): Promise<string> {
  return (await resolveCompanionPath(path, interactive, true))!;
}

/** The folder at `path` below the companion folder, or null if any part of it
 *  does not exist. For callers that only LOOK — a sweep must not leave empty
 *  folders in the Drive of everyone who never used the feature. */
export async function findCompanionPath(path: string[], interactive = false): Promise<string | null> {
  return resolveCompanionPath(path, interactive, false);
}

async function resolveCompanionPath(path: string[], interactive: boolean, create: boolean): Promise<string | null> {
  if (!_state.fileId) throw new Error(DRIVE_NOT_CONNECTED);
  const rootId = create ? await companionFolderId(interactive) : await companionFolderId(interactive, false);
  if (rootId === null) return null;
  // Annotated: the loop below assigns back into it from a call that takes it,
  // which TypeScript otherwise reads as a circular inference.
  let parent: string = rootId;
  for (let i = 0; i < path.length; i++) {
    const key = `${_state.userId}/${path.slice(0, i + 1).join('/')}`;
    const cached = _folderIds.get(key);
    if (cached) { parent = cached; continue; }
    const under = parent;
    // Shared per PREFIX rather than per whole path: two backups wanting
    // `live-backups/a` and `live-backups/b` ask for different paths but need
    // the same `live-backups`, and would each make one.
    const id = create
      ? await shareInFlight(`path:${key}`, () => childFolder(path[i]!, under, interactive, true))
      : await childFolder(path[i]!, under, interactive, false);
    if (id === null) return null;
    _folderIds.set(key, id);
    parent = id;
  }
  return parent;
}

/** One named folder directly inside `parent` — found, or made when asked. */
async function childFolder(
  name: string, parent: string, interactive: boolean, create: boolean,
): Promise<string | null> {
  const q = encodeURIComponent(`name='${qLiteral(name)}' and '${qLiteral(parent)}' in parents and mimeType='${FOLDER_MIME}' and trashed=false`);
  const search = await driveRequest(`https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id)&spaces=drive`, {}, interactive);
  if (!search.ok) throw new HttpError(search.status, `companion_folder_failed: ${search.status}`);
  const found = ((await search.json()) as { files?: Array<{ id: string }> }).files?.[0]?.id;
  if (found) return found;
  if (!create) return null;
  const created = await driveRequest('https://www.googleapis.com/drive/v3/files', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, mimeType: FOLDER_MIME, parents: [parent] }),
  }, interactive);
  if (!created.ok) throw new HttpError(created.status, `companion_folder_failed: ${created.status}`);
  return ((await created.json()) as { id: string }).id;
}

/** Forgets cached folder ids under `path` — after deleting one, or when a write
 *  into it came back 404 because the user removed it from their Drive. */
export function forgetCompanionPath(path: string[]): void {
  const prefix = `${_state.userId}/${path.join('/')}`;
  for (const key of [..._folderIds.keys()]) {
    if (key === prefix || key.startsWith(prefix + '/')) _folderIds.delete(key);
  }
}

/** Everything directly inside `folderId`, all pages. */
export async function listCompanionChildren(folderId: string, interactive = false): Promise<DriveChild[]> {
  if (!_state.fileId) throw new Error(DRIVE_NOT_CONNECTED);
  const out: DriveChild[] = [];
  let pageToken: string | undefined;
  do {
    const q = encodeURIComponent(`'${qLiteral(folderId)}' in parents and trashed=false`);
    const url = `https://www.googleapis.com/drive/v3/files?q=${q}&fields=nextPageToken,files(id,name,mimeType,size,createdTime)&pageSize=1000&spaces=drive`
      + (pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : '');
    const resp = await driveRequest(url, {}, interactive);
    if (!resp.ok) throw new HttpError(resp.status, `companion_list_failed: ${resp.status}`);
    const page = await resp.json() as { files?: DriveChild[]; nextPageToken?: string };
    out.push(...(page.files ?? []));
    pageToken = page.nextPageToken;
  } while (pageToken);
  return out;
}

/** Uploads `blob` as a new file inside `folderId`. */
export async function uploadCompanionFileInto(
  folderId: string, name: string, blob: Blob, interactive = false,
): Promise<string> {
  if (!_state.fileId) throw new Error(DRIVE_NOT_CONNECTED);
  return uploadIntoFolder(folderId, name, blob, interactive);
}

/** Whether a companion file is really there, and how big — without fetching
 *  it. `'gone'`: Drive says it does not exist, or it sits in the trash (a
 *  trashed file still downloads, but the user threw it away). Throws when Drive
 *  cannot be asked: no connection, or no token and `interactive` false. */
export async function companionFileSize(fileId: string, interactive = false): Promise<number | 'gone'> {
  if (!_state.fileId) throw new Error(DRIVE_NOT_CONNECTED);
  const resp = await driveRequest(
    `https://www.googleapis.com/drive/v3/files/${fileId}?fields=size,trashed`, {}, interactive,
  );
  if (resp.status === 404) return 'gone';
  if (!resp.ok) throw new HttpError(resp.status, `companion_meta_failed: ${resp.status}`);
  const meta = (await resp.json()) as { size?: string; trashed?: boolean };
  if (meta.trashed) return 'gone';
  const n = Number(meta.size);
  return Number.isFinite(n) ? n : 0;
}

/** What the synced blob weighs as Drive holds it — null when we cannot look.
 *
 *  Null and zero are different answers and the panel shows them differently:
 *  "we could not ask" is not "there is nothing there". Never interactive,
 *  because opening a settings panel is not a reason to raise a consent
 *  window. */
export async function driveBlobSize(): Promise<number | null> {
  if (!_state.fileId || !hasValidToken()) return null;
  try {
    const resp = await driveRequest(
      `https://www.googleapis.com/drive/v3/files/${_state.fileId}?fields=size`, {}, false,
    );
    if (!resp.ok) return null;
    const n = Number(((await resp.json()) as { size?: string }).size);
    return Number.isFinite(n) ? n : null;
  } catch { return null; }
}

/** Moves a companion file to the user's own Drive trash.
 *
 *  Never `files.delete`, and the difference is the whole point: a sweep
 *  decides that nothing references a file, and a sweep can be wrong — a
 *  device that uploaded while offline, a conflict resolved the other way.
 *  Trashed, the file sits in the user's bin for thirty days and one click
 *  brings it back. Deleted, it is gone for everyone, for ever. */
export async function trashCompanionFile(fileId: string, interactive = false): Promise<boolean> {
  try {
    await trashCompanionFileOrThrow(fileId, interactive);
    return true;
  } catch (e) {
    console.warn('[drive] could not trash ' + fileId, e);
    return false;
  }
}

/** The same, saying why it could not: for a click owed the reason. */
export async function trashCompanionFileOrThrow(fileId: string, interactive = false): Promise<void> {
  if (!_state.fileId) throw new Error('drive_not_connected');
  const resp = await driveRequest(
    `https://www.googleapis.com/drive/v3/files/${fileId}`,
    { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ trashed: true }) },
    interactive,
  );
  // Already gone counts as done: the goal is that it no longer be there.
  if (!resp.ok && resp.status !== 404) throw new HttpError(resp.status, `Drive HTTP ${resp.status}`);
}

/** Takes a companion file back out of the trash. False when it is not there to
 *  take back — deleted for good (by the user emptying their bin, or thirty
 *  days on) — or when Drive cannot be asked. */
export async function untrashCompanionFile(fileId: string, interactive = false): Promise<boolean> {
  if (!_state.fileId) return false;
  try {
    const resp = await driveRequest(
      `https://www.googleapis.com/drive/v3/files/${fileId}?fields=trashed`,
      { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ trashed: false }) },
      interactive,
    );
    if (!resp.ok) return false;
    return !((await resp.json()) as { trashed?: boolean }).trashed;
  } catch (e) {
    console.warn('[drive] could not untrash ' + fileId, e);
    return false;
  }
}

/** Replaces an existing file's content, keeping its id and name. */
export async function replaceCompanionFileContent(fileId: string, blob: Blob, interactive = false): Promise<void> {
  if (!_state.fileId) throw new Error(DRIVE_NOT_CONNECTED);
  const resp = await driveRequest(
    `https://www.googleapis.com/upload/drive/v3/files/${fileId}?uploadType=media&fields=id`,
    { method: 'PATCH', body: blob, headers: { 'Content-Type': blob.type || 'application/octet-stream' } },
    interactive,
  );
  if (!resp.ok) throw new HttpError(resp.status, `companion_update_failed: ${resp.status}`);
}
