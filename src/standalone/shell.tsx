import type { ComponentChildren } from 'preact';
import { tIn, type Lang } from '../services/i18nService';
import { CadenceLogo, ArrowLeftIcon, InstallIcon } from '../components/icons';
import { WelcomePrefs } from '../components/welcomePrefs';
import { installAction } from '../components/installOffer';
import { isNative } from '../native/platform';
import './shell.css';

// ── The standalone pages' frame (2026-10-26) ─────────────────────────────────
// TuneAnalyser/, Trending/ and Transcription/ (2026-11-28): the app's modules
// with nothing to sign in to and nothing kept — for using once, from a link. All under the same
// header: Cadence's mark leading to the app, the install offer, and the
// language, theme and zoom — no module name (the module says it, and the tab's title), no second
// link to the app (the mark is one). Each page then shows the app's own module,
// across the whole width (shell.css).

/** The app, from a page one folder down. */
const APP_URL = new URL('../', location.href).href;

// The Android app's pull-to-refresh, left on by the welcome screen this page
// was opened from: the gesture lives around the WebView and outlasts the page.
// Nothing here tells it what is scrolled down (native/appShell.ts), so it would
// take every pull back up a list for itself. Back needs nothing: Capacitor
// drops the app's listener with its page and walks the history by itself.
if (isNative()) {
  void import('../native/pullToRefresh')
    .then(m => m.PullToRefresh.setEnabled({ enabled: false }))
    .catch(() => { /* an app without the plugin: no gesture to turn off */ });
}

/** `onLanguageChange`: the language picked in the header (WelcomePrefs has
 *  already switched to it), for the page to redraw in it. */
export function StandaloneShell({ lang, onLanguageChange, onBack, backLabel, notice, scroll, children }: {
  lang: Lang;
  onLanguageChange: () => void;
  /** Shown as an arrow before the mark, when there is somewhere to go back to
   *  inside the page (an analysis, back to the list of them). */
  onBack?: () => void;
  /** What the arrow says, when it is not "back to the analyses". */
  backLabel?: string;
  /** A line at the foot of the screen, on every screen of the page. */
  notice?: ComponentChildren;
  /** The page scrolls as a whole (Trending), rather than inside (the analyser). */
  scroll?: boolean;
  children: ComponentChildren;
}) {
  const install = installAction();
  return (
    <div class="sa-page">
      <header class="sa-header">
        {onBack && (
          <button type="button" class="sa-back" title={backLabel ?? tIn(lang, 'standalone.back')} aria-label={backLabel ?? tIn(lang, 'standalone.back')} onClick={onBack}>
            <ArrowLeftIcon size={20} />
          </button>
        )}
        <a class="sa-brand" href={APP_URL} title={tIn(lang, 'standalone.openApp')}>
          {/* The mark in its brand colour, as on the welcome screen: the cyan,
              a teal on the light themes (shell.css). Cropped (glyph) so that
              it reads at header size. */}
          <span class="sa-mark"><CadenceLogo size={34} glyph /></span>
          <span>Cadence</span>
        </a>
        <div class="sa-actions">
          {/* The welcome screen's offer too (2026-10-26): someone landing here
              from a link is meeting Cadence, and the step up — the Play app on
              Android, the web app elsewhere — is the app itself, not this
              page. Only when there is something to install. */}
          {install && (
            // The icon alone on a phone: beside the mark and the three
            // settings, the label would not fit. The icon is one text-xs line
            // tall (16 px), so the button keeps its height without the label.
            <button type="button" class="btn-ghost text-xs inline-flex items-center gap-1.5 text-accent" title={tIn(lang, 'settings.install')} aria-label={tIn(lang, 'settings.install')} onClick={install}>
              <span class="h-4 flex items-center shrink-0"><InstallIcon size={14} /></span><span class="hidden sm:inline">{tIn(lang, 'settings.install')}</span>
            </button>
          )}
          {/* The welcome screen's own: language, theme, zoom — device
              settings, shared with the app as the origin is. */}
          <WelcomePrefs onLanguageChange={onLanguageChange} />
        </div>
      </header>
      <main class={`sa-main${scroll ? ' scroll' : ''}${notice ? ' above-notice' : ''}`}>{children}</main>
      {/* Pinned under the page, outside what scrolls: in view on every
          screen, an open analysis included (2026-10-26). */}
      {notice && <div class="sa-notice">{notice}</div>}
    </div>
  );
}
