// FIRST: the page is one folder down from the bundles, the worker and the WASM.
import '../thesessionEmbed/publicPath';
import '../styles.css';
import { render } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { setLanguage, tIn, type Lang } from '../services/i18nService';
import { welcomeLanguage, ensureCurrentUser, ensureCurrentProfile } from '../services/userService';
import { applyTheme } from '../services/themeService';
import { applyZoom } from '../services/zoomService';
import { watchSound } from '../services/audioSession';
import { initPWA } from '../services/pwaService';
import { emptyState } from '../services/migration';
import { openEphemeralUser, routeSignal, canGoBack, goBack, navigate, appState } from '../store';
import { runWithoutLibrary } from '../services/pageMode';
import { initTranscriptionDbForUser, deleteLocalTranscriptionData, transcriptionAudioKeys, deleteTranscriptionAudio, getTranscriptionAudio } from '../transcription/audioDb';
import { transcriptionsOf } from '../transcription/model';
import { deleteTranscriptions } from '../transcription/actions';
import { setup } from '../transcription/ui/state';
import { stageTranscriptions } from '../services/transcriptionHandoff';
import { ModalHost, alertModal } from '../components/modal';
import { closeTopOnEscape } from '../components/overlayStack';
import { TranscriptionsView } from '../views/transcriptions';
import { StandaloneShell } from './shell';

// ── Transcription/: the app's transcriber, for using once (2026-11-28) ───────
// TuneAnalyser/'s twin (analyser.tsx, which says the rest): the Transcription
// module itself, full page, for a user who lives in memory — no library
// behind it, so no card to add a score to: the score leaves as a .abc file
// (the module's own export button) or into the app, through the "sign in to
// keep them" link at the foot (handOver, below). No Drive either: its gear
// and the recording's Drive actions are not offered without a connection.
//
// The recordings go where the module always puts them, the local database of
// this page's own user. A take not transcribed yet is the one thing kept
// across a crash (the module's PendingTake, which comes back on its own); a
// page left normally drops everything, and the next visit starts empty.

initPWA();
// One player at a time (audioSession.ts).
watchSound();

const USER_ID = 'standalone-transcription';
/** The app, one folder up. */
const APP_URL = new URL('../', location.href).href;
const LEFT_NORMALLY = 'cadence_standalone_transcription_left';

async function boot(): Promise<void> {
  const lang = welcomeLanguage();
  setLanguage(lang);
  applyTheme();
  applyZoom();
  runWithoutLibrary();

  let leftNormally = false;
  try { leftNormally = localStorage.getItem(LEFT_NORMALLY) === '1'; localStorage.removeItem(LEFT_NORMALLY); } catch { /* no storage: nothing to keep either */ }
  if (leftNormally) await deleteLocalTranscriptionData(USER_ID);
  addEventListener('pagehide', e => {
    if (!e.persisted) { try { localStorage.setItem(LEFT_NORMALLY, '1'); } catch { /* see above */ } }
  });

  const user = emptyState();
  user.id = USER_ID;
  user.name = 'Cadence';
  user.language = lang;
  ensureCurrentUser(user);
  ensureCurrentProfile(user);
  initTranscriptionDbForUser(USER_ID);
  // After a crash: the finished transcriptions' records lived in memory and
  // are gone, so their recordings are of no use to anyone — only the take
  // not transcribed yet comes back (transcriptionAudioKeys leaves it out).
  if (!leftNormally) {
    try { for (const id of await transcriptionAudioKeys()) await deleteTranscriptionAudio(id); } catch { /* best-effort: the next normal leave drops them */ }
  }
  openEphemeralUser(user, { view: 'transcriptions' });

  closeTopOnEscape();

  render(<TranscriptionPage />, document.getElementById('app')!);
}

/** "Sign in to keep them": the transcriptions, their drafts, corrections and
 *  recordings, staged for the app (services/transcriptionHandoff.ts), which
 *  takes them into whichever user is opened next; then they leave this page
 *  and the app opens — analyser.tsx's handOver. One being set up (a take, a
 *  transcription running) would be lost by leaving: it has to finish first. */
async function handOver(lang: Lang, setHanding: (v: boolean) => void): Promise<void> {
  if (setup.value) {
    alertModal(tIn(lang, 'standalone.analyser.signIn'), tIn(lang, 'standalone.transcription.busy'));
    return;
  }
  setHanding(true);
  try {
    const records = transcriptionsOf(appState.value);
    if (records.length > 0) {
      await stageTranscriptions(await Promise.all(records.map(async record => ({
        record,
        audio: (await getTranscriptionAudio(record.id)) ?? null,
      }))));
      // Off the page too, not only out of its database: the browser's back
      // can bring this very page back from its cache, and must not offer them twice.
      for (const leftover of await deleteTranscriptions(records.map(r => r.id))) await leftover.clear();
    }
    location.href = APP_URL;
  } catch (e) {
    setHanding(false);
    alertModal(tIn(lang, 'standalone.analyser.signIn'), e instanceof Error ? e.message : String(e));
  }
}

function TranscriptionPage() {
  const [lang, setLang] = useState<Lang>(welcomeLanguage);
  // The module's strings are read through t(): mounted again in the new language.
  const [key, setKey] = useState(0);
  const [handing, setHanding] = useState(false);

  useEffect(() => {
    document.documentElement.lang = lang;
    document.title = `${tIn(lang, 'standalone.transcription.title')} — Cadence`;
  }, [lang]);

  const onLanguageChange = () => {
    setLang(welcomeLanguage());
    setKey(k => k + 1);
  };

  // The module's own routes only: its list (or a setup), a transcription.
  // A transcription that is no longer here — the browser's history bringing
  // the page back on one carried over to the app (seen 2026-11-28) — is the
  // list, not "no longer exists": nothing on this page outlives it.
  const route = routeSignal.value;
  const all = transcriptionsOf(appState.value);
  const params = route.view === 'transcriptions' && (!route.id || all.some(r => r.id === route.id))
    ? route : { view: 'transcriptions' as const };
  const hasTranscriptions = all.length > 0;

  return (
    <StandaloneShell
      lang={lang}
      onLanguageChange={onLanguageChange}
      onBack={params.id ? () => { if (canGoBack.value) goBack(); else navigate({ view: 'transcriptions' }); } : undefined}
      backLabel={tIn(lang, 'standalone.transcription.back')}
      // Once there is one, as the analyser's page says it.
      notice={hasTranscriptions && <>
        {tIn(lang, 'standalone.transcription.notSaved')}{' '}
        <a href={APP_URL} onClick={e => { e.preventDefault(); if (!handing) void handOver(lang, setHanding); }}>
          {tIn(lang, handing ? 'standalone.transcription.handingOver' : 'standalone.analyser.signIn')}
        </a>
      </>}
    >
      <TranscriptionsView key={key} {...params} />
      <ModalHost />
    </StandaloneShell>
  );
}

void boot();
