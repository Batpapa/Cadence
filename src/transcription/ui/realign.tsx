import { signal } from '@preact/signals';
import { t } from '../../services/i18nService';
import { appState } from '../../store';
import { showModal, closeModalOf, renderModalBody, alertModal, MODAL_W } from '../../components/modal';
import { transcribeAudio } from '../../session/scoreFollowClient';
import { stopCurrentAudio } from '../../components/audioPlayer';
import { failureText } from '../../session/ui/ScoreFollowView';
import { transcriptionModuleOf } from '../model';
import { transcribeSettingsOf } from '../settings';
import { realignDraft, wholeTune } from '../actions';
import { Working } from './setup';

// ── Align the bars on a note (2026-11-28) ────────────────────────────────────
// The transcriber places the bars by the accents it hears, in one go over the
// whole tune: when it is half a bar off, it is off everywhere, and moving
// every bar line by hand is the whole score to rewrite (the user: "ça va
// arriver souvent"). The user taps the note a bar starts on; the recording is
// transcribed again — the same notes, heard once — and the bars laid out
// through that note (transcribeAudio.ts's realign, transcription.ts's
// barStarts). The instant is kept in the settings: transcribing again keeps
// the bars so.
//
// On the draft only: a note is found back on the transcriber's grid by its
// rank in what the transcriber wrote, which a correction no longer is. The
// screen asks to drop the corrections first (screen.tsx).

/** Transcribes `id` again with its bars through the note of rank `rank` in
 *  its draft, from `audio` (its whole recording), the dialog saying how far it
 *  is — Cancel stops it, nothing written. `onDone` once the new draft is
 *  stored. */
export function runRealign(id: string, audio: Blob, rank: number, onDone: () => void): void {
  const r = transcriptionModuleOf(appState.value)?.transcriptions[id];
  if (!r) return;
  // the recording under the score stops: it would play on under the dialog
  stopCurrentAudio();
  const ratio = signal(0);
  const stop = new AbortController();
  const { el, cleanup } = renderModalBody(<Working name={r.name} ratio={ratio} />);
  const done = () => { closeModalOf(el); cleanup(); };
  showModal(t('transcription.align.title'), el, [
    { label: t('common.cancel'), onClick: () => { stop.abort(); done(); } },
  ], { maxWidth: MODAL_W.m, dismissable: false });
  void (async () => {
    try {
      const result = await transcribeAudio(audio, (x) => { ratio.value = x * 0.95; }, stop.signal, {
        from: r.from, to: r.to, settings: transcribeSettingsOf(r.settings),
        realign: { draft: r.draft, symbol: rank },
      });
      if (stop.signal.aborted) return;
      done();
      if (typeof result === 'string') {
        alertModal(t('transcription.align.title'), result === 'changed' ? t('transcription.align.changed') : failureText(result));
        return;
      }
      if (result.downbeat === undefined) { alertModal(t('transcription.align.title'), t('transcribe.failed')); return; }
      const now = transcriptionModuleOf(appState.value)?.transcriptions[id];
      if (!now || !(await realignDraft(id, wholeTune(result.abc, now.name), result.downbeat))) {
        alertModal(t('transcription.align.title'), t('transcription.notFound'));
        return;
      }
      onDone();
    } catch (e) {
      if (stop.signal.aborted) return;
      console.warn('[transcription] bars not aligned', e);
      done();
      alertModal(t('transcription.align.title'), t('transcribe.failed'));
    }
  })();
}
