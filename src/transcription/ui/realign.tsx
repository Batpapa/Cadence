import { signal } from '@preact/signals';
import { t } from '../../services/i18nService';
import { holdUpdateDuring } from '../../services/updateRequired';
import { appState } from '../../store';
import { showModal, closeModalOf, renderModalBody, alertModal, MODAL_W } from '../../components/modal';
import { transcribeAudio } from '../../session/scoreFollowClient';
import { stopCurrentAudio } from '../../components/audioPlayer';
import { failureText } from '../../session/ui/ScoreFollowView';
import { transcriptionModuleOf } from '../model';
import { realignDraft, realignCorrection } from '../actions';
import { Working } from './setup';

// ── Align the bars on a note (2026-11-28) ────────────────────────────────────
// The transcriber places the bars by the accents it hears, in one go over the
// whole tune: when it is half a bar off, it is off everywhere, and moving
// every bar line by hand is the whole score to rewrite (the user: "ça va
// arriver souvent"). The user taps the note a bar starts on.
//
// Since 2026-12-08 (decoder unification, step 5b; the user: "le transcripteur
// te fait un brouillon d'ABC, puis tu en fais ce que tu veux") nothing is
// transcribed again: the ABC on screen — the draft, a correction, an edit
// still being typed, written by any version of the transcriber — is aligned on
// the recording as the audio sync aligns a score, and its bar lines are laid
// out again through the note tapped, its notes as they are
// (transcribeAudio.ts alignBars). The draft aligned stays the draft; a
// correction aligned stays a correction, the draft untouched. The instant of
// the note tapped is kept in the settings: transcribing again keeps the bars
// so.

/** Lays the bars of `abc` — the ABC on screen for transcription `id` — out
 *  through its note of rank `rank`, timed on `audio` (its whole recording), the
 *  dialog saying how far it is — Cancel stops it, nothing written. `onDone`
 *  once the new ABC is stored. */
export function runRealign(id: string, audio: Blob, abc: string, rank: number, onDone: () => void): void {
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
  void holdUpdateDuring(async () => {
    try {
      const result = await transcribeAudio(audio, (x) => { ratio.value = x * 0.95; }, stop.signal, {
        from: r.from, to: r.to, realign: { draft: abc, symbol: rank },
      });
      if (stop.signal.aborted) return;
      done();
      if (typeof result === 'string') {
        alertModal(t('transcription.align.title'), result === 'unreadable' ? t('transcription.align.unreadable') : failureText(result));
        return;
      }
      // the draft on screen (nothing corrected, nothing typed over it) stays the draft
      const now = transcriptionModuleOf(appState.value)?.transcriptions[id];
      const onDraft = now !== undefined && now.abc === undefined && abc === now.draft;
      const stored = now !== undefined && await (onDraft ? realignDraft(id, result.abc, result.downbeat) : realignCorrection(id, result.abc, result.downbeat));
      if (!stored) {
        alertModal(t('transcription.align.title'), t('transcription.notFound'));
        return;
      }
      onDone();
      // no instant: the bars are a bar's length apart from the note tapped, whatever is played
      if (result.downbeat === undefined) alertModal(t('transcription.align.title'), t('transcription.align.untimed'));
    } catch (e) {
      if (stop.signal.aborted) return;
      console.warn('[transcription] bars not aligned', e);
      done();
      alertModal(t('transcription.align.title'), t('transcribe.failed'));
    }
  });
}
