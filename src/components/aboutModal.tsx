import { useRef } from 'preact/hooks';
import { showModal, closeModal, renderModalBody, MODAL_W } from './modal';
import { useBrandColor } from './cadenceMark';
import { t } from '../services/i18nService';
import { CadenceLogo } from './icons';
import { ShareAppBody } from './shareAppModal';
import { APP_BUILD, commitUrl } from '../services/updateService';
import { isNative } from '../native/platform';
import { devMode, toggleDevMode } from '../services/devMode';
import { workUnderWay } from '../session/sessionStore';
import { CONTACT_EMAIL } from '../config';

// ── "About Cadence" ──────────────────────────────────────────────────────────
// Behind the logo, since the header redesign of 2026-10-23. It merges two
// places that each cost something: the share button, which testers read as
// "share what I have selected" rather than "pass Cadence on", and the About
// section of Settings, where nobody went looking. The logo had no job at all
// until then.

function AboutLine({ textKey, href, params }: { textKey: string; href?: string; params?: Record<string, string> }) {
  return (
    <p class="text-xs text-muted">
      {href ? <a href={href} target="_blank" rel="noopener" class="text-accent hover:underline">{t(textKey, params)}</a> : t(textKey, params)}
    </p>
  );
}

function offerRecoveryScreen(): void {
  const body = document.createElement('p');
  body.className = 'text-sm text-muted leading-relaxed';
  const work = workUnderWay();
  body.textContent = [t('native.recovery.message'), work && t(`settings.leave.${work}`)].filter(Boolean).join(' ');
  showModal(t('native.recovery.title'), body, [
    { label: t('common.cancel'), onClick: closeModal },
    { label: t('native.recovery.open'), primary: true, onClick: () => { location.href = './?mode=recovery'; } },
  ]);
}

/** The commit links to its page on GitHub: the one thing someone reporting a
 *  bug can send that names the exact code they ran. */
function VersionLine() {
  const url = commitUrl();
  const commit = APP_BUILD.commit + (APP_BUILD.dirty ? '-dev' : '');
  // The Android app has no address bar to type ?mode=recovery into: a long
  // press on this line is the way in, easy to talk someone through.
  const pressTimer = useRef(0);
  const press = isNative()
    ? {
        onPointerDown: () => { pressTimer.current = window.setTimeout(offerRecoveryScreen, 800); },
        onPointerUp: () => clearTimeout(pressTimer.current),
        onPointerLeave: () => clearTimeout(pressTimer.current),
        onPointerCancel: () => clearTimeout(pressTimer.current),
      }
    : {};
  // Seven taps in a row switch the developer mode — see devMode.ts. Not the
  // ones on the commit link, which leave for GitHub.
  const taps = useRef({ n: 0, at: 0 });
  const onClick = (e: MouseEvent) => {
    if ((e.target as Element).closest('a')) return;
    const now = performance.now();
    taps.current.n = now - taps.current.at < DEV_TAP_GAP_MS ? taps.current.n + 1 : 1;
    taps.current.at = now;
    if (taps.current.n < DEV_TAPS) return;
    taps.current.n = 0;
    toggleDevMode();
  };
  return (
    <p class={`text-xs text-muted tabular-nums ${isNative() ? 'select-none' : ''}`} {...press} onClick={onClick}>
      {t('settings.version', { version: APP_BUILD.version })}
      {' · '}
      {url ? <a href={url} target="_blank" rel="noopener" class="text-accent hover:underline">{commit}</a> : commit}
      {/* Said where it was switched on: the only sign, and the only way to
          know the next seven taps will switch it off. */}
      {devMode.value && <span class="text-warn">{' · '}{t('about.devMode')}</span>}
    </p>
  );
}

const DEV_TAPS = 7;
/** Longer than this between two taps and the count starts again. */
const DEV_TAP_GAP_MS = 1000;

function AboutBody() {
  const brand = useBrandColor();
  return (
    <div class="space-y-5">
      <div class="flex items-center gap-3">
        {/* The logo in its own colour on a neutral tile: the accent purple
            is the interface's (UI charter, 2026-11-11). */}
        <span class="w-11 h-11 rounded-lg bg-surface flex items-center justify-center shrink-0 select-none" style={{ color: brand }}>
          <CadenceLogo size={32} />
        </span>
        <div class="min-w-0 space-y-0.5">
          <AboutLine textKey="settings.aboutLine1" />
          <VersionLine />
        </div>
      </div>

      {/* The title is ShareAppBody's own: the choice of what to share sits on
          its line. */}
      <section>
        <ShareAppBody />
      </section>

      <section class="space-y-2">
        <div class="section-title">{t('about.info')}</div>
        <AboutLine textKey="settings.aboutLine2" params={{ email: CONTACT_EMAIL }} />
        <AboutLine textKey="settings.aboutLine3" href="https://github.com/Batpapa/Cadence" />
        {/* FolkFriend attribution (GPLv3) — required: Cadence's index search
            (transcriptor/rust/src/search/) is derived from FolkFriend's, whose module
            searched the index until 2026-12-09 (the audio is heard by Cadence's own
            decoder since 2026-12-08). The search's own source is Cadence's
            repository, linked above; the link to Cadence's fork of FolkFriend
            went with that module (no modified build of it is shipped any more). */}
        <p class="text-xs text-muted">
          {t('settings.aboutFolkFriend')}{' '}
          <a href="https://github.com/TomWyllie/folkfriend" target="_blank" rel="noopener" class="text-accent hover:underline">github.com/TomWyllie/folkfriend (GPLv3)</a>
        </p>
        {/* TheSession's data, republished with the site since 2026-12-18: its
            licence asks that whoever receives it, or what is made from it, be
            told the source and the licence. */}
        <p class="text-xs text-muted">
          {t('settings.aboutTuneData')}{' '}
          <a href="https://github.com/adactio/TheSession-data" target="_blank" rel="noopener" class="text-accent hover:underline">github.com/adactio/TheSession-data</a>
        </p>
        {/* Shipped as WASM modules, which carry no notice of their own: HEIC
            photos, recordings read piece by piece, ABC read for recognition. */}
        <p class="text-xs text-muted">
          {t('settings.aboutComponents')}{' '}
          <a href="https://github.com/catdad-experiments/libheif-js" target="_blank" rel="noopener" class="text-accent hover:underline">libheif (LGPL-3.0)</a>
          {' · '}
          <a href="https://github.com/ForeverSc/web-demuxer" target="_blank" rel="noopener" class="text-accent hover:underline">web-demuxer / FFmpeg (LGPL)</a>
          {' · '}
          <a href="https://github.com/sshlien/abcmidi" target="_blank" rel="noopener" class="text-accent hover:underline">abcMIDI (GPL-2.0-or-later)</a>
        </p>
        {/* Their only place once a user is open: the static footer of
            index.html shows on the user selector and recovery screens alone. */}
        <p class="text-xs text-muted">
          <a href="./privacy.html" rel="noopener" class="text-accent hover:underline">{t('settings.privacyPolicy')}</a>
          {' · '}
          <a href="./terms.html" rel="noopener" class="text-accent hover:underline">{t('settings.termsOfService')}</a>
        </p>
      </section>
    </div>
  );
}

export function showAboutModal(): void {
  const { el, cleanup } = renderModalBody(<AboutBody />);
  showModal(t('about.title'), el, [], { maxWidth: MODAL_W.s, onDismiss: cleanup });
}
