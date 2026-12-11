import { render } from 'preact';
import { signal, type Signal } from '@preact/signals';
import { BootScreenBody } from './bootScreen';
import { t, setLanguage, lastShownLanguage } from '../services/i18nService';
import { welcomeLanguage } from '../services/userService';
import { applyTheme } from '../services/themeService';
import { APP_BUILD, versionLabel } from '../services/updateService';
import { formatBytes } from '../utils';
import { isNative } from '../native/platform';
import { CONTACT_EMAIL } from '../config';
import { registerOverlay } from './overlayStack';
import { holdUpdate } from '../services/updateRequired';
import {
  readRenameJournal, runRename, resetRenameAttempts, finishRenameCleanup,
  RenameStuck, RenameNoSpace, RenameConflict, RenameItemFailed,
} from '../services/identityRename';

/**
 * The identity rename's screen (services/identityRename.ts), at a cold start
 * before any user is opened. It looks like the Android app's update screen —
 * the user's wish — and, unlike it, has no « Plus tard »: the rename is never
 * put off. When it cannot go on by itself, it says why and what can be done:
 * free some space, or, for an item that keeps failing, download the data and
 * write to the developer; « Réessayer » in both cases.
 */

type ScreenState =
  | { kind: 'running'; percent: number | null }
  | { kind: 'windows' }
  | { kind: 'space'; needed: number }
  | { kind: 'stuck'; error: string }
  | { kind: 'conflict'; error: string };

/** Once nothing is counted any more (the failure comes before any item: the
 *  user store unreadable…), this many in a row stop on the stuck screen. */
const MAX_UNCOUNTED_FAILURES = 5;
/** Between two tries after an ordinary failure: one that passes (a busy
 *  disk, a moment of memory pressure) is given time to, rather than three
 *  tries spent within a few milliseconds. */
const RETRY_PAUSE_MS = 2000;

function mailto(error: string): string {
  const subject = t('identityRename.mailSubject');
  const body = `${t('identityRename.mailBody')}\n\n${error}\n${versionLabel()}\n${navigator.userAgent}`;
  return `mailto:${CONTACT_EMAIL}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
}

/** Write to the developer, download the data: whenever the rename cannot go
 *  on by itself. */
function HelpLinks({ error }: { error: string }) {
  return (
    <>
      <a class="btn-ghost text-sm text-center" href={mailto(error)}>{t('identityRename.stuck.mail')}</a>
      <a class="btn-ghost text-sm text-center" href="./?mode=recovery">{t('identityRename.stuck.download')}</a>
    </>
  );
}

function Screen({ state, onRetry }: { state: Signal<ScreenState>; onRetry: () => void }) {
  const s = state.value;
  return (
    <div class="fixed inset-0 bg-bg flex items-center justify-center overflow-y-auto py-8">
      {s.kind === 'running' && (
        <BootScreenBody title={t('identityRename.title')} detail={t('identityRename.wait')} percent={s.percent} />
      )}
      {s.kind === 'windows' && (
        <BootScreenBody title={t('identityRename.title')} detail={t('identityRename.otherWindows')} />
      )}
      {s.kind === 'space' && (
        <BootScreenBody looping={false} title={t('identityRename.space.title')}
          detail={s.needed > 0 ? t('identityRename.space.detail', { size: formatBytes(s.needed) }) : t('identityRename.space.detailUnknown')}>
          <div class="mt-6 flex flex-col gap-2 w-full">
            <button class="btn-primary text-sm" onClick={onRetry}>{t('identityRename.retry')}</button>
            <HelpLinks error={`identity_rename_no_space: ${s.needed}`} />
          </div>
        </BootScreenBody>
      )}
      {(s.kind === 'stuck' || s.kind === 'conflict') && (
        <BootScreenBody looping={false} title={t('identityRename.stuck.title')}
          detail={t(s.kind === 'stuck' ? 'identityRename.stuck.detail' : 'identityRename.conflict.detail', { email: CONTACT_EMAIL })}>
          <pre class="mt-4 w-full text-left text-xs text-muted whitespace-pre-wrap break-all select-text bg-surface rounded p-2">{s.error}</pre>
          <div class="mt-6 flex flex-col gap-2 w-full">
            <HelpLinks error={s.error} />
            {s.kind === 'stuck' && <button class="btn-ghost text-sm" onClick={onRetry}>{t('identityRename.retry')}</button>}
          </div>
        </BootScreenBody>
      )}
    </div>
  );
}

/** Runs the rename the journal asks for, if any, behind its screen. Resolves
 *  at once when there is none (the old databases of an earlier one are
 *  cleaned up in the background), or when there was nothing left to rename.
 *  Once committed, it RELOADS the page rather than resolve: the user is then
 *  opened by a fresh page, which reads the moved recordings from their stored
 *  files (identityRename.ts says why). Never resolves while it cannot go on:
 *  the screen stays. */
export async function runIdentityRenameAtBoot(root: HTMLElement): Promise<void> {
  // The lines index.html painted for this screen, between two of its reloads:
  // gone in the same task as the screen is drawn (no frame without either),
  // or at once when there is nothing to rename after all. The class going
  // tells index.html not to paint them if it has not yet.
  const dropBootLines = () => {
    document.documentElement.classList.remove('identity-renaming');
    document.getElementById('identity-rename-boot')?.remove();
  };
  const journal = readRenameJournal();
  if (!journal) { dropBootLines(); void finishRenameCleanup(); return; }

  setLanguage(lastShownLanguage() ?? welcomeLanguage());
  applyTheme();
  // The Android app rolls a new web bundle back when it has not said within
  // ten seconds that it started (native/otaUpdate.ts). A long rename is no
  // failed start — and a roll-back in the middle of it is the one thing that
  // must not happen.
  if (isNative()) void import('../native/otaUpdate').then(m => m.markAppReady());

  // Counted as an overlay that refuses to close: the Android app's back
  // gesture does nothing, and its pull-to-refresh is off (native/appShell.ts)
  // — each reload in the middle of an item would count a failed try.
  const unregister = registerOverlay(() => false);
  // Nor a required update's reload (services/updateRequired.ts), for the same
  // reason: it waits for the rename's end.
  const releaseUpdate = holdUpdate();
  // On the web, closing the tab is asked to be confirmed — while something
  // runs; not over a screen that waits for the person (its links leave).
  const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ''; };
  const warning = (on: boolean) => {
    if (on) window.addEventListener('beforeunload', warn); else window.removeEventListener('beforeunload', warn);
  };
  // The journal unwritable (storage full): the next round lands on the
  // stuck screen again, which is where this belongs.
  const reset = () => { try { resetRenameAttempts(); } catch { /* see above */ } };

  const state = signal<ScreenState>({ kind: 'running', percent: null });
  let retried: () => void = () => {};
  const html = document.documentElement;
  const hadAppOpen = html.classList.contains('app-open');
  html.classList.add('app-open');
  dropBootLines();
  render(<Screen state={state} onRetry={() => retried()} />, root);
  const waitForRetry = () => new Promise<void>(resolve => { retried = resolve; });

  let uncounted = 0;
  let outcome: Awaited<ReturnType<typeof runRename>>;
  try {
  for (;;) {
    try {
      warning(true);
      state.value = { kind: 'running', percent: null };
      outcome = await runRename({
        build: APP_BUILD.build,
        onProgress: (done, total) => { state.value = { kind: 'running', percent: total ? Math.round(done / total * 100) : null }; },
        onWaitingForOtherWindows: () => { state.value = { kind: 'windows' }; },
      });
      break;
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      if (e instanceof RenameNoSpace || e instanceof RenameStuck || e instanceof RenameConflict || uncounted + 1 >= MAX_UNCOUNTED_FAILURES) warning(false);
      if (e instanceof RenameNoSpace) {
        // The browser refusing a write says no figure: needed 0.
        state.value = { kind: 'space', needed: e.needed > 0 ? e.needed - e.free : 0 };
        await waitForRetry();
      } else if (e instanceof RenameStuck) {
        state.value = { kind: 'stuck', error: message };
        await waitForRetry();
        reset();
        uncounted = 0;
      } else if (e instanceof RenameItemFailed) {
        // Its next try from a fresh page (identityRename.ts says why). Each
        // round moves on: the item's count advances (three, and the stuck
        // screen), or a dead one is dropped at its second sighting.
        warning(false);
        await new Promise(r => setTimeout(r, RETRY_PAUSE_MS));
        location.reload();
        await new Promise<never>(() => { /* the page is going */ });
      } else if (e instanceof RenameConflict) {
        state.value = { kind: 'conflict', error: message };
        await new Promise<never>(() => { /* for a person to settle, never by itself */ });
      } else if (++uncounted >= MAX_UNCOUNTED_FAILURES) {
        state.value = { kind: 'stuck', error: message };
        await waitForRetry();
        reset();
        uncounted = 0;
      } else {
        // Counted against its item: the next round tries again after a pause,
        // and stops on the stuck screen once it has tried enough.
        await new Promise(r => setTimeout(r, RETRY_PAUSE_MS));
      }
    }
  }
  } finally {
    warning(false);
    unregister();
    releaseUpdate();
  }

  if (outcome === 'done') {
    location.reload();
    await new Promise<never>(() => { /* the page is going */ });
  }
  render(null, root);
  if (!hadAppOpen) html.classList.remove('app-open');
}
