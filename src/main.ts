import './styles.css';
import { initDb, loadUser, saveUser, getAllUserIds, loadAllUsers, getLastUserId, setLastUserId, touchUserOrder } from './db';
import { markBootSettled } from './bootSettled';
import { emptyState } from './services/migration';
import { isTouchPrimaryDevice, isAppleTouchDevice } from './services/device';
import { appState, commitState, saveOpenedUser, applyFromDrive, routeSignal, loadSavedRoute, initRoutePersistence } from './store';
import { ensureCurrentUser, ensureCurrentProfile, welcomeLanguage } from './services/userService';
import { newUserExtensions, theSessionOffered } from './services/extensions';
import { registerCommandPalette } from './components/commandPalette';
import { setLanguage, lastShownLanguage, t } from './services/i18nService';
import { connectFailureMessage } from './components/driveFailure';
import { initPWA } from './services/pwaService';
import { initUpdateCheck } from './services/updateService';
import { initUpdateRequired, requireForData, NewerVersionError, updateHeld } from './services/updateRequired';
import { mountUpdateRequiredScreen } from './components/updateRequiredScreen';
import { swallowReportedSaveRejections, librarySaveFailing } from './services/saveHealth';
import { ensurePersistentStorage } from './services/storageService';
import { initDriveClient, isDriveConnected, readDriveFile, reconcileDriveData, initDriveVisibilitySync, initDriveTokenRenewal, initDriveForUser, resumePendingSync, setReconcileHook, markReconcileFailed, connectDrive, clearDriveStateForUser, getDriveAccountEmail, isDriveFeatureEnabled, markSyncedAfterApply, syncToCloud, manualSync, refreshFromDrive, checkDriveLayout, setRenameHook, connectedIdentity, createDriveIdentity, type ConnectResult } from './services/driveService';
import { forgetUserKeys, moveUserKeys, userKey } from './userLocalKeys';
import { chooseDriveData } from './components/driveChoice';
import { isTextField } from './services/softKeyboard';
import { sessionRecordingSignal } from './session/sessionStore';
import { initSessionDbForUser, initAudioUploadRetry } from './session/db';
import { initAudioDownloads } from './session/audioDownloads';
import { installCardRecognition } from './session/recognition/cardIndexSource';
import { installUserIndexes } from './session/recognition/externalIndex';
import { initTheSessionRefresh } from './session/recognition/theSessionRebuild';
import { initTheSessionData } from './services/theSessionOfflineSync';
import { initAttachmentDbForUser } from './services/attachmentDb';
import { initTranscriptionDbForUser } from './transcription/audioDb';
import { transcriptionAudio, transcriptionDownloads } from './transcription/audioSync';
import { initAttachmentSync } from './services/attachmentStore';
import { applyDriveState, showDriveConflictModal } from './components/driveConflictModal';
import { migrateState, applyExternalData } from './services/migration';
import { applyZoom } from './services/zoomService';
import { watchSound } from './services/audioSession';
import { applyTheme } from './services/themeService';
import { mountApp } from './appRoot';
import { mountUserSelector, type DriveRecovery } from './userSelector';
import { getContext } from './store';
import { anyOverlayOpen, closeTopOnEscape, onOverlaysChanged } from './components/overlayStack';
import { isNative } from './native/platform';
import { importStagedAnalyses, hasStagedAnalyses } from './services/standaloneHandoff';
import { importStagedTranscriptions, hasStagedTranscriptions } from './services/transcriptionHandoff';
import { showUsageChoiceModal } from './components/usageChoice';
import { showRecoveryScreen } from './recoveryScreen';
import { runIdentityRenameAtBoot } from './components/identityRenameScreen';
import { holdUserLock, requestRename, renameInProgress } from './services/identityRename';
import { claimUserWindow, setWindowHandover } from './services/userWindow';
import { waitForUserWindow } from './components/otherWindowScreen';
import { guardedModalOpen } from './components/modal';
import type { User } from './types';

// index.html's bootstrap found a browser too old to run Cadence and is putting
// up a message instead; nothing below may start (see the check there).
if (document.documentElement.dataset.unsupported) throw new Error('Cadence: browser too old');

if ('serviceWorker' in navigator && location.hostname !== 'localhost') {
  window.addEventListener('load', () => navigator.serviceWorker.register('./sw.js'));
}

// An update this code may not go without (services/updateRequired.ts): its
// screen sits above everything, the welcome screen included, and what an
// earlier page learnt holds from this instant.
mountUpdateRequiredScreen();
initUpdateRequired();

// Top-level too: the welcome screen never reaches finishBoot(), and a resumed
// tablet can sit on it as easily as on the app.
initUpdateCheck();

// A save failure is shown to the user once, by saveHealth; the rejection each
// `void mutate(…)` then leaves behind is not a second, separate error.
swallowReportedSaveRejections();

// Top-level, next to the service worker it depends on — NOT from finishBoot().
// `beforeinstallprompt` fires once, shortly after the worker takes control, and
// is lost if no listener exists yet; boot is async and, on the user-selector
// screen, never reaches finishBoot() at all. See pwaService's own comment.
initPWA();

// One player at a time, whichever: heard for the whole page (audioSession.ts).
watchSound();

// Top-level and deliberately not awaited: nothing downstream depends on the
// answer, and boot must not wait on a permission heuristic.
//
// Once per launch is enough, and this is the only automatic call. The
// request is idempotent — it early-returns when already granted — so
// repeating it elsewhere in the same run would do nothing: a browser that
// refused decides on the interaction HISTORY of the site, not on whatever
// the user just clicked, so there is no second moment within a session that
// is worth asking at. A refusal gets its next chance at the next launch, or
// from the button in the storage panel. See storageService.ts for what
// best-effort storage means and why this exists at all.
void ensurePersistentStorage();

// Safari (16.4+) throws, synchronously, when the page is not visible: a tab
// opened in the background, a reload while hidden. Uncaught here, that ended
// the whole module before boot — a blank page, not even the recovery screen.
try { screen.orientation?.unlock?.(); } catch { /* nothing was locked */ }

// Another window asks for the user open here (services/userWindow.ts). Refused
// over what a required update's reload waits for as well
// (updateRequiredScreen.tsx): a recording, an import, a take, an editor.
setWindowHandover({
  busy: () => sessionRecordingSignal.value || updateHeld.value || guardedModalOpen.value,
  save: async (id) => {
    // Until what is on the device is what is on the screen. Another id: this
    // window is still opening the user, and has changed nothing of it.
    for (let saved: User | null = null; appState.value.id === id && saved !== appState.value;) {
      saved = appState.value;
      await saveUser(saved);
    }
  },
});

function blankUser(): User {
  const user = emptyState();
  user.language = welcomeLanguage();
  ensureCurrentUser(user);
  ensureCurrentProfile(user);
  return user;
}

export async function createAndOpenUser(name: string, root: HTMLElement): Promise<void> {
  const user = blankUser();
  user.name = name;
  initDriveForUser(user.id);
  await openBrandNewUser(user, root);
}

/** The opened user's own storage: its analyser database, its attachments'
 *  database and their sync. Every way of opening a user goes through here, so
 *  a store added later is added once.
 *
 *  Must run after appState.value holds this user (commitState): the analyser
 *  database's migration path reads and writes AppState through store.ts's
 *  mutate() — a brand-new user never has legacy data, but the check itself
 *  still needs the right user in scope. */
async function openUserStores(userId: string): Promise<void> {
  // A rename of this user's id is under way (services/identityRename.ts): its
  // data are being moved, in another window of this version, or waiting for
  // the next start. Opened now, this window would write where they are being
  // moved from. The start does the rename first — and waits for the other
  // window, if there is one.
  // The lock, taken here, is held for the life of the page: a rename of this
  // user waits for every window that has it open.
  // A user made a moment ago is taken for this window here (openUser has done
  // it for the others): a window opened later finds it so.
  if (renameInProgress()?.from === userId || !(await claimUserWindow(userId)) || !(await holdUserLock(userId))) {
    location.reload();
    await new Promise<never>(() => { /* the page is going */ });
  }
  await initSessionDbForUser(userId);
  initAttachmentDbForUser(userId);
  initTranscriptionDbForUser(userId);
  initAttachmentSync();
}

/** Everything after the Drive bookkeeping has been initialised for `user`. */
async function openBrandNewUser(user: User, root: HTMLElement): Promise<void> {
  // Extensions off for a new user, written out: absent means on
  // (extensions.ts). Here, the one way in for a user who is really new — NOT
  // in blankUser, whose user a Drive recovery fills by Object.assign: data
  // from before extensions has no such field, and would have inherited this.
  user.extensions = newUserExtensions();
  commitState(user);
  await saveUser(user);
  setLastUserId(user.id);
  touchUserOrder(user.id);
  setLanguage(user.language);
  await openUserStores(user.id);
  initRoutePersistence(user.id);
  // Asked BEFORE finishBoot, which takes the standalone analyser's waiting
  // analyses in: someone bringing those has answered already — their import
  // switches the extension on, and "Default" would then hide them.
  // The standalone transcriber's the same (transcriptionHandoff.ts).
  const broughtAnalyses = await hasStagedAnalyses().catch(() => false)
    || await hasStagedTranscriptions().catch(() => false);
  finishBoot(root);
  // What the new user is here for, then the tour of the interface — once
  // answered, not over the question (2026-10-27: the walkthrough replaced the
  // help's guide here; the guide stays one tab away in the help).
  //
  // At once, where it waited for a `setTimeout(0)` from 2026-06-01 — a need
  // of the modals then, built in the page by hand. A dialog is now only an
  // entry on modal.tsx's stack, shown by the ModalHost that mountApp (in
  // finishBoot, synchronous) has just put up; nothing closes the stack on the
  // way up.
  const discover = () => { void import('./walkthrough/engine').then(m => m.startScenario('discover')); };
  if (broughtAnalyses) discover();
  else showUsageChoiceModal(getContext(), discover);
}

/** The welcome screen's "restore my data" (2026-09-14). Getting one's data
 *  onto a new device used to take knowing the trick: create a throwaway user,
 *  then connect Drive from Settings BEFORE touching anything — one edit first
 *  and the connect raised a conflict screen instead of simply applying Drive.
 *
 *  The user is built in memory and bound to Drive before anything reaches
 *  IndexedDB, so abandoning the flow at any step leaves no stray user behind.
 *  Its edit counter is zero by construction, so a found Drive file is applied
 *  outright — there is nothing local to arbitrate, and nothing to snapshot. */
async function recoverUserFromDrive(root: HTMLElement): Promise<DriveRecovery> {
  const user = blankUser();
  initDriveForUser(user.id);
  // Only localStorage bookkeeping exists for this id until it is kept.
  const discard = () => clearDriveStateForUser(user.id);

  let result: ConnectResult;
  try {
    let chosen: string | undefined;
    for (;;) {
      result = await connectDrive(chosen, { deferCreate: true });
      if (result.action !== 'choose') break;
      // Several data sets on the account (duplicates of an old bug): which.
      chosen = (await chooseDriveData(result.candidates)) ?? undefined;
      if (!chosen) { discard(); return { kind: 'cancelled' }; }
    }
  } catch (e) {
    discard();
    // Why, in the same words as Settings' Drive row (2026-12-06) — a Drive
    // that answered with an error used to read as an empty account here.
    return connectFailureMessage(e) === null ? { kind: 'cancelled' }
      : { kind: 'failed', message: () => connectFailureMessage(e) ?? '' };
  }

  // Bound to data that carry an identity: this user is created with it, the
  // same id as on the user's other devices (identityPolicy.ts). Its keys so
  // far were written under the id drawn a moment ago; any left under the
  // identity by an install wiped without its storage are not this user's.
  const identity = connectedIdentity();
  if ((result.action === 'apply' || result.action === 'conflict' || result.action === 'none') && identity && identity !== user.id) {
    forgetUserKeys(identity);
    moveUserKeys(user.id, identity);
    user.id = identity;
    initDriveForUser(identity);
  }

  switch (result.action) {
    case 'identity_on_device': {
      // These data are already a user of this device: refused, nothing kept
      // (the user's rule, 2026-12-06) — that user is on this very screen.
      discard();
      const name = result.name;
      return { kind: 'failed', message: () => t('userSelector.recover.onDevice', { name: name || '?' }) };
    }

    case 'wrong_account':
      // Needs a recorded owner, which a user created a moment ago cannot have.
      discard();
      return { kind: 'failed', message: () => t('userSelector.recover.failed') };

    case 'apply':
    case 'conflict': {
      // 'conflict' cannot come from a zero edit counter either; if it ever
      // did, local still holds nothing, so Drive wins all the same.
      const data = applyExternalData(result.state as unknown as Record<string, unknown>, user.id);
      if (!data.name?.trim()) data.name = getDriveAccountEmail().split('@')[0] || 'Cadence';
      commitState(user);
      await applyFromDrive(s => { Object.assign(s, data); });
      markSyncedAfterApply(result.driveTs, result.version);
      setLastUserId(user.id);
      touchUserOrder(user.id);
      setLanguage(appState.value.language);
      await openUserStores(user.id);
      initRoutePersistence(user.id);
      finishBoot(root);
      return { kind: 'opened' };
    }

    case 'empty_account':
      // Nothing on this account, and nothing made on it yet: the identity is
      // made once a name is given — cancelled here, nothing is left on the
      // Drive for a later device to take the id of.
      return {
        kind: 'empty',
        email: getDriveAccountEmail(),
        finish: async (name) => {
          user.name = name;
          let bound = true;
          try { await createDriveIdentity(); } catch (e) {
            // The user is made all the same, unsynced: Settings connects later.
            console.warn('[drive] could not make the identity on Drive', e);
            discard();
            bound = false;
          }
          await openBrandNewUser(user, root);
          if (bound) { syncToCloud(appState.value); void manualSync(); }
        },
        cancel: discard,
      };

    case 'none':
      // An empty data file found (a husk). The connection is made and kept
      // only if a name is given: this becomes an ordinary new user, synced.
      return {
        kind: 'empty',
        email: getDriveAccountEmail(),
        finish: async (name) => {
          user.name = name;
          await openBrandNewUser(user, root);
          // Same as Settings' connect on an empty Drive: push the first copy.
          syncToCloud(appState.value);
          void manualSync();
        },
        cancel: discard,
      };
  }
}

async function showUserSelector(root: HTMLElement): Promise<void> {
  setLanguage(welcomeLanguage());
  applyTheme();
  applyZoom();
  const users = await loadAllUsers();
  // Selecting, creating or restoring, and nothing else: removing a user moved
  // to Settings → User on 2026-09-13 (see settingsModal's removeUserFromDevice).
  mountUserSelector(root, users,
    (id)   => openUser(id, root),
    (name) => createAndOpenUser(name, root),
    isDriveFeatureEnabled() ? () => recoverUserFromDrive(root) : null,
  );
  markNativeBundleReady();
}

export async function openUser(id: string, root: HTMLElement): Promise<void> {
  // One window per user (services/userWindow.ts): open in another, it is not
  // opened here until that one is closed or asked to stop. Before the lock
  // below, which a window showing the notice must not hold: it would keep a
  // rename of this user waiting.
  if (!(await claimUserWindow(id))) {
    const others = (await getAllUserIds()).length > 1;
    await waitForUserWindow(root, id, others ? () => { void showUserSelector(root); } : null);
    // Removed from this device in the other window meanwhile.
    if (!(await getAllUserIds()).includes(id)) { location.reload(); return; }
  }
  // Before anything reads or writes this user (saveUser below would bring
  // back a record a rename has just moved): a rename of its id under way, or
  // another window holding it for one, sends this page back to the start,
  // which does the rename first (services/identityRename.ts).
  if (renameInProgress()?.from === id || !(await holdUserLock(id))) {
    location.reload();
    await new Promise<never>(() => { /* the page is going */ });
  }
  initDriveForUser(id);

  const saved = await loadUser(id);
  // Removed in another window since the list was drawn: the list again.
  if (!saved) { await showUserSelector(root); return; }
  try {
    migrateState(saved);
  } catch (e) {
    // Written on this device by a newer Cadence, since gone (an update rolled
    // back): nothing is opened, nothing written — the update screen covers the
    // page (services/updateRequired.ts).
    if (!(e instanceof NewerVersionError)) throw e;
    requireForData(e.found);
    applyTheme();
    // This bundle works: it is only too old. Not marked, the Android app
    // would take it for a broken one and roll back further still.
    markNativeBundleReady();
    return;
  }
  ensureCurrentUser(saved);
  ensureCurrentProfile(saved);
  setLanguage(saved.language);
  commitState(saved);
  saveOpenedUser();
  setLastUserId(id);
  touchUserOrder(id);
  await openUserStores(id);
  const savedRoute = loadSavedRoute(saved);
  if (savedRoute) routeSignal.value = savedRoute;
  initRoutePersistence(saved.id);
  finishBoot(root);
}

(async () => {
  const root = document.getElementById('app')!;

  // The Android app reopened, or pulled to refresh, while a newer version is
  // deployed: move to it now, rather than wait for the header's pill — what a
  // PWA gets by itself on both. Nothing below runs then: the switch reloads
  // the page before this returns.
  if (isNative()) {
    // The update screen speaks the language the app last showed, in this
    // device's theme: no user is loaded yet, and the app is about to open on
    // the same one. index.html's bootstrap alone falls back to dark.
    setLanguage(lastShownLanguage() ?? welcomeLanguage());
    applyTheme();
    await (await import('./native/otaUpdate')).updateAtPageStart(root);
  }

  // The Android app's system Back, from the very first screen on — the
  // recovery screen included.
  if (isNative()) void import('./native/appShell').then(m => m.initNativeShell());

  // Manual entry point, e.g. https://.../?mode=recovery — a link you can send
  // someone whose Cadence is misbehaving, so they can self-serve into a
  // per-user data download + bug report without needing a real boot crash
  // (initDb() may well succeed for them). Also doubles as an easy way to
  // test the recovery screen in dev.
  if (new URLSearchParams(location.search).get('mode') === 'recovery') {
    await showRecoveryScreen(root);
    return;
  }

  try {
    await initDb();

    // The local user's id becoming the one its Drive carries, decided while
    // the app ran (services/identityRename.ts): done here, before any user is
    // opened, behind its own screen — and it does not return while it cannot
    // go on.
    await runIdentityRenameAtBoot(root);

    // The single-blob store of before 2026-06-01 is no longer moved into the
    // per-user one: that migration went on 2026-11-26, every user from before
    // then being known and long migrated (db.ts's LEGACY_STORE).

    // ── Normal boot ───────────────────────────────────────────────────────────
    const lastId  = getLastUserId();
    const userIds = await getAllUserIds();

    if (lastId && userIds.includes(lastId)) {
      await openUser(lastId, root);
      return;
    }

    // No active user → show selector
    await showUserSelector(root);

  } catch (err) {
    console.error('Failed to start Cadence:', err);
    void showRecoveryScreen(root, err);
  }
})();

/** Android app: this web bundle reached a usable screen, so the over-the-air
 *  updater must not roll it back (native/otaUpdate.ts). Deliberately not
 *  called on the recovery screen: a bundle that only gets that far is the
 *  broken one the rollback exists for. */
function markNativeBundleReady(): void {
  if (isNative()) void import('./native/otaUpdate').then(m => m.markAppReady());
}

/** Whether a copy from Drive nobody asked for may take the page's place now
 *  (initForegroundDriveRefresh says why). The start asks too: its read of
 *  Drive ends on a page already in use, and a score opened meanwhile would be
 *  saved as it was read, over the correction the copy just brought to it. So
 *  does the flush of a timer. Not the end of a live recording, which takes
 *  Drive's copy in on purpose before it saves; nor Connect, or a click on the
 *  cloud. */
function canRedrawPage(): boolean {
  return !sessionRecordingSignal.value && !anyOverlayOpen() && !isTextField(document.activeElement);
}

/** One was found, and had to wait: Drive is read again once the page is free. */
let refreshOwed = false;

/**
 * Read Drive and settle it against local: fast-forwards apply silently, real
 * divergences raise the explicit conflict modal. Runs at boot — the point being
 * that another device's edits land *before* the user starts editing on top of
 * stale data — and again from the cloud button if that boot attempt failed.
 * Throws if Drive could not be read, so callers can tell "settled" from "never
 * saw it"; the interactive flag is on because both callers are moments where a
 * consent window is allowed (page load, or a click).
 */
async function reconcileWithDrive(interactive = true, careful = false): Promise<boolean> {
  // While the library cannot be written to this device, Drive neither
  // replaces it nor is replaced by it, and no question is asked that could end
  // in either (librarySaveFailing). The write that goes through at last picks
  // this up again (store.ts's retrySave).
  if (librarySaveFailing()) return false;
  // initDriveClient() rejects if Google's script never arrives, so it belongs
  // inside the caller's try: on a flaky connection it is the step that fails.
  await initDriveClient();
  // Throws when the file can't be read — treating a failed read as an empty
  // Drive is how local silently becomes the winner over unread data.
  const file = await readDriveFile(interactive);
  if (librarySaveFailing()) return false;   // …since the read began
  const result = reconcileDriveData(file);
  if (result.action === 'apply') {
    // Asked again here, not only before the read: seconds may have gone by.
    if (careful && !canRedrawPage()) { refreshOwed = true; return false; }
    // Also discards any buffered upload and settles the status (green) —
    // see markSyncedAfterApply. Refused if the library changed meanwhile: that
    // change is counted now, and this decides again with it.
    if (!(await applyDriveState(result.state, result.driveTs, result.version))) return reconcileWithDrive(interactive, careful);
    void checkDriveLayout(false);
    return false;
  }
  if (result.action === 'conflict') {
    // May resolve without asking anything when the two copies turn out to hold
    // the same content — see showDriveConflictModal. Either way local does not
    // "win" here: the user is mid-decision, or the sync point has just been
    // recorded and there is nothing left to push.
    showDriveConflictModal(result.state, result.driveTs, result.version, result.driveDeviceId);
    return false;
  }
  // 'none' means local is the version to keep. If it also holds edits that
  // never reached Drive (the tab that made them was closed before a flush
  // succeeded), push them now — nothing else would.
  resumePendingSync(appState.value);
  // Settled: where the file lives can be looked at (services/driveLayout.ts).
  void checkDriveLayout(false);
  return true;
}

/** How long the page must have been out of sight before coming back re-reads
 *  Drive: switching away for a moment is not leaving. */
const FOREGROUND_REFRESH_AFTER_MS = 30_000;

/**
 * Back in the foreground after a while: take in what another device wrote
 * meanwhile (refreshFromDrive). An installed app is resumed far more often than
 * started, and boot used to be the only read — the computer's edits stayed
 * invisible until a reload, and the first edit here then met them as a conflict
 * (2026-10-06).
 *
 * Not while recording or importing (stop() does its own read before saving),
 * not with a dialog open, not with a text field focused: an apply remounts the
 * views, and what is being typed or edited there would be lost.
 */
function initForegroundDriveRefresh(): void {
  // On the next turn: the field losing the focus may be giving it to another.
  const pay = () => setTimeout(() => {
    if (!refreshOwed || !canRedrawPage()) return;
    refreshOwed = false;
    void refreshFromDrive(true);
  }, 0);
  document.addEventListener('focusout', pay);
  onOverlaysChanged(pay);
  // Opened behind another window or tab: out of sight from the start.
  let hiddenAt = document.visibilityState === 'hidden' ? Date.now() : 0;
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') { hiddenAt = Date.now(); return; }
    const away = hiddenAt ? Date.now() - hiddenAt : 0;
    hiddenAt = 0;
    if (away < FOREGROUND_REFRESH_AFTER_MS) return;
    if (!canRedrawPage()) return;
    void refreshFromDrive(true);
  });
}

function finishBoot(root: HTMLElement): void {
  applyTheme();
  applyZoom();
  initDriveVisibilitySync();
  initForegroundDriveRefresh();
  initDriveTokenRenewal();

  // isDriveConnected() is a plain localStorage read — checking it first avoids
  // ever loading the Google Identity script (and its request to Google) for the
  // majority of sessions that have never connected Drive.
  // Registered UNCONDITIONALLY — not just when Drive is already connected:
  // every flush now runs a version precondition, and a first-ever connect made
  // in this same session needs the hook for its own first push.
  setReconcileHook(reconcileWithDrive);
  // This user's data carry another id (the first device to migrate gave it):
  // this device takes it at its next start (services/identityRename.ts). The
  // user is saved first — the rename moves what IndexedDB holds.
  setRenameHook(async (id) => {
    await saveUser(appState.value);
    requestRename(appState.value.id, id);
  });
  if (isDriveConnected()) {
    void (async () => {
      try {
        // Known-offline needs no round trip: waiting out the Drive client's
        // load timeout would leave the sync button inert for seconds after a
        // reload, which is precisely when someone checks whether their offline
        // edits are safe. Nothing is stale-by-surprise here — the user knows
        // they are offline — so this is not the failure case below.
        if (!navigator.onLine) { resumePendingSync(appState.value); return; }
        await reconcileWithDrive(true, true);
      } catch {
        // Reading Drive failed while online — a blocked consent window, a
        // flaky connection. Local data is kept, but it may be behind another
        // device and the user must not be told everything is fine: editing now
        // is what turns "behind" into a divergence to arbitrate.
        markReconcileFailed();
        resumePendingSync(appState.value);
      } finally {
        // Whichever way it went: what waits for boot's work with Drive may go.
        markBootSettled();
      }
    })();
  } else {
    // No Drive to read: boot's work with it is already done.
    markBootSettled();
  }

  // The user's tune cards recognised alongside TheSession's index, as the
  // analyser's options say, and their versions readable by its views
  // (cardIndexSource.ts). Before the app is drawn: installed after it
  // (until 2026-12-07), a page opened straight on an analysis drew its score
  // buttons with no reader of a card's version yet, took the null for an
  // answer, and left a card's score — a version carried by a received
  // analysis included — greyed out for good.
  installCardRecognition(() => appState.value);
  // …and the indexes the user added from a link (externalIndex.ts), for the
  // same reason: their links, names and scores are read as the page draws.
  installUserIndexes(() => appState.value);
  try {
    mountApp(root);
  } catch (e) {
    // The page reopened is the likeliest thing not to be drawn (an analysis or
    // a card no page can read): forgotten, so that the recovery screen's
    // « Try again » opens the library, where it can be deleted, rather than
    // the same page for ever (2026-12-29).
    localStorage.removeItem(userKey('lastRoute', appState.value.id));
    throw e;
  }
  // TheSession's recognition index brought up to date in the background, once
  // the page is drawn and idle: weekly, ready before the next analysis
  // (theSessionRebuild.ts).
  initTheSessionRefresh(() => appState.value);
  // …and the copy of TheSession's tunes that imports one when TheSession
  // cannot be reached: made while there is a network, for the day there is
  // none, with the names its search reads (theSessionOfflineSync.ts).
  initTheSessionData(() => theSessionOffered());
  markNativeBundleReady();
  registerCommandPalette(getContext);
  // Recordings whose automatic copy to Drive did not go through, sent again.
  initAudioUploadRetry();
  // …and, the other way, the ones on Drive brought here if this device asked.
  initAudioDownloads();
  // The same for the Transcription module's recordings: its own lists and
  // choices, nothing to do for whoever never transcribed anything.
  transcriptionAudio.initUploadRetry();
  transcriptionDownloads.init();
  // Analyses carried over from the standalone analyser, if its "sign in to
  // keep them" was used (standaloneHandoff.ts): into this user's analyser.
  void importStagedAnalyses(getContext()).catch(e => console.warn('[sessions] could not take in the analyses of the standalone page', e));
  // …and the standalone transcriber's, into its module (transcriptionHandoff.ts).
  void importStagedTranscriptions(getContext()).catch(e => console.warn('[transcription] could not take in the transcriptions of the standalone page', e));

  // Alt+← / Alt+→ used to be handled here. Removed on 2026-09-10: they are
  // the browser's OWN shortcut for back and forward, and since the history
  // bridge went in, the native gesture lands on the same popstate handler
  // the buttons do. Intercepting it only to re-issue it was a duplicate that
  // could drift from the platform, never a feature.

  // Escape closes the topmost overlay — ONE listener, asking the one registry
  // that knows what is really on top. Before this (2026-09-10) every overlay
  // ran its own document-level listener, so each could only reason about its
  // own kind: a modal knew about modals and nothing about the lightbox opened
  // over it. Two of them firing on one keypress closed two things.
  closeTopOnEscape();

  // A tap anywhere on a date field opens its picker. Chrome Android 155 draws
  // these fields as the desktop ones (145 did not; measured 2026-10-12): a tap
  // on the text selects the day or the year, and only the small calendar icon
  // opens the picker — "touching the date opens nothing". Touch only: with a
  // mouse, clicking into the text to type is the point of that UI. Not iOS,
  // whose field is a single button that opens its own wheel anyway.
  //
  // The click's default is cancelled only once showPicker() has opened the
  // picker, so that the browser's own opening — the old Android field opens
  // on that same tap — does not try for a second one. If it throws, the tap is
  // left to do whatever it did before.
  if (isTouchPrimaryDevice() && !isAppleTouchDevice()) {
    document.addEventListener('click', (e) => {
      const el = e.target;
      if (e.defaultPrevented || !(el instanceof HTMLInputElement)) return;
      if (!/^(date|datetime-local|time|month)$/.test(el.type) || el.disabled || el.readOnly) return;
      if (typeof el.showPicker !== 'function') return;
      try {
        el.showPicker();
        e.preventDefault();
      } catch { /* left to the browser */ }
    });
  }
}
