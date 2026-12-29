import { render } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { signal } from '@preact/signals';
import { BootScreenBody } from './bootScreen';
import { openPlayStore } from './installOffer';
import { tIn, lastShownLanguage, type Lang } from '../services/i18nService';
import { welcomeLanguage } from '../services/userService';
import { updateRequired, storeUpdateRequired, updateHeld, updateNotYetOut, updateScreenSuppressed } from '../services/updateRequired';
import { updateReady, applyUpdate, checkForUpdateNow } from '../services/updateService';
import { sessionRecordingSignal } from '../session/sessionStore';
import { settleLocalSaves } from '../store';
import { guardedModalOpen } from './modal';
import { holdInert } from './dialogLayer';

// ── The screen of an update this code may not go without ─────────────────────
// services/updateRequired.ts decides; this says it, above everything — the app,
// its modals, a guided tour, the welcome screen — and offers the one way out.
// In the boot screens' manner (bootScreen.tsx).
//
// Never over work its reload would lose: an analyser's recording or import
// (sessionRecordingSignal); a capture, a take not yet kept, a batch that must
// not stop halfway, the identity rename (updateHeld); an editor's dialog,
// which may hold a draft (guardedModalOpen) — it waits for their end, which
// Drive does not (it stopped at once): what they write stays on the device,
// in a format the update reads. Nor over the recovery screen, whose data
// download is the way out of a broken start. A walkthrough under way is ended:
// its blocker would take every click and key from this screen.
//
// Changes the device refused to write would go with the reload too: they are
// tried once more, and the screen says so if they still cannot be. It does not
// wait for them, a device left full would never leave this screen.
//
// One button, « Update », live once the new version is on the device: before
// that, the page reloaded offline would come back as it is. Tried again every
// minute until then. The Android app too old for the deployed version is sent
// to the store instead; no newer version deployed at all, it says so.

/** How often the update is looked for again while the screen waits for it. */
const RETRY_MS = 60_000;

/** Whether the device says it is online — what the screen says while the
 *  update cannot come down. */
const online = signal(typeof navigator === 'undefined' ? true : navigator.onLine);

/** In the language the app last showed: no user may be open yet. */
function language(): Lang {
  return lastShownLanguage() ?? welcomeLanguage();
}

/** Everything on the page but this screen, out of reach — keyboard included
 *  (a study's 1–4, a shortcut opening a palette) — while it shows. */
function inertAllBut(host: HTMLElement, on: boolean): void {
  if (!on) {
    // Only what this screen made inert: it is not this screen's to wake the rest.
    for (const release of madeInert.values()) release();
    madeInert.clear();
    return;
  }
  for (const el of Array.from(document.body.children)) {
    if (el === host || madeInert.has(el)) continue;
    madeInert.set(el, holdInert(el));
  }
}

const madeInert = new Map<Element, () => void>();

function UpdateRequiredScreen({ host }: { host: HTMLElement }) {
  const shown = updateRequired.value && !sessionRecordingSignal.value && !updateHeld.value && !guardedModalOpen.value && !updateScreenSuppressed.value;
  const store = storeUpdateRequired.value;
  const ready = !store && updateReady.value !== null;
  const notYet = !store && !ready && updateNotYetOut.value;
  const button = useRef<HTMLButtonElement>(null);
  /** The last changes could not be saved: updating now loses them. */
  const [unsaved, setUnsaved] = useState(false);
  const update = async () => { if (await settleLocalSaves()) applyUpdate(); else setUnsaved(true); };

  useEffect(() => {
    const on = () => { online.value = navigator.onLine; };
    window.addEventListener('online', on);
    window.addEventListener('offline', on);
    return () => { window.removeEventListener('online', on); window.removeEventListener('offline', on); };
  }, []);

  useEffect(() => {
    inertAllBut(host, shown);
    if (!shown) return;
    // A walkthrough under way would take every click and key from this
    // screen, its bubble above it (walkthrough/engine.ts): ended.
    void import('../walkthrough/engine').then(m => m.stopScenario());
    // What comes onto the page after — a menu, a toast, a bubble — out of
    // reach as well.
    const later = new MutationObserver(() => inertAllBut(host, true));
    later.observe(document.body, { childList: true });
    button.current?.focus({ preventScroll: true });
    // The app's own shortcuts listen on the document, which inert does not
    // reach: no key goes past the window while this shows. Stopping it leaves
    // the button's own Enter and Space, a default action, as they are.
    const swallow = (e: KeyboardEvent) => e.stopPropagation();
    for (const type of ['keydown', 'keyup', 'keypress'] as const) window.addEventListener(type, swallow, true);
    return () => {
      later.disconnect();
      inertAllBut(host, false);
      for (const type of ['keydown', 'keyup', 'keypress'] as const) window.removeEventListener(type, swallow, true);
    };
  }, [shown, ready, store]);

  // A check or a download that failed is otherwise tried again only on the
  // network's return, a return to the foreground — which a page showing this
  // never has — or half an hour later.
  useEffect(() => {
    if (!updateRequired.value || ready || store) return;
    const timer = setInterval(checkForUpdateNow, RETRY_MS);
    return () => clearInterval(timer);
  }, [updateRequired.value, ready, store]);

  if (!shown) return null;
  const lang = language();
  const tr = (key: string) => tIn(lang, key);

  const detail = store ? tr('updateRequired.store')
    : ready ? tr(unsaved ? 'saveFailure.leave.message' : 'updateRequired.ready')
    : notYet ? tr('updateRequired.notYetOut')
    : !online.value ? tr('updateRequired.offline')
    : tr('updateRequired.downloading');

  return (
    // Above the modals' z-[100] and a guided tour's (styles.css, 10001).
    <div class="fixed inset-0 z-[10100] bg-bg flex items-center justify-center overflow-y-auto py-8" role="alertdialog" aria-modal="true" aria-label={tr('updateRequired.title')}>
      <BootScreenBody title={tr('updateRequired.title')} detail={detail} looping={!ready && !store && !notYet && online.value}>
        {store && (
          <button ref={button} class="btn-primary text-sm mt-6" onClick={openPlayStore}>{tr('updateRequired.openStore')}</button>
        )}
        {ready && (
          <button ref={button} class="btn-primary text-sm mt-6" onClick={() => { void update(); }}>{tr(unsaved ? 'saveFailure.retryNow' : 'update.button')}</button>
        )}
        {ready && unsaved && (
          <button class="btn-ghost text-sm mt-2 text-danger" onClick={applyUpdate}>{tr('saveFailure.leave.update')}</button>
        )}
      </BootScreenBody>
    </div>
  );
}

/** Once, at the page's start (main.ts): drawn into a root of its own, so that
 *  whatever the app does with its own never takes it away. */
export function mountUpdateRequiredScreen(): void {
  const host = document.createElement('div');
  host.id = 'update-required';
  document.body.appendChild(host);
  render(<UpdateRequiredScreen host={host} />, host);
}
