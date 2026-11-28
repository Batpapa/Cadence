import { t } from '../../services/i18nService';
import { navigate } from '../../store';
import { alertModal, confirmModal, closeAllModals, showModal, closeModalOf, MODAL_W } from '../../components/modal';
import { probeAudioDuration } from '../../session/audio/sources';
import { fmtLongTime } from '../../session/ui/sessionUiShared';
import { setup, startSetup } from './state';

// ── Transcribing a passage found elsewhere (2026-11-28) ──────────────────────
// The way into the module from what already holds a recording: a card's audio
// file (its player's region), a detection in an analysis, a silence between
// two (the user: "Transcrire" on each). The passage is copied out with a few
// seconds either side — never the whole session an hour-long analysis is
// (the user: the passage, not the session) — and the module's setup opens on
// it, the passage chosen, to be adjusted, named and transcribed as any other.
// Nothing is stored until it is transcribed.
//
// The card it came from goes along (TranscriptionRecord.fromCardId): "Add to
// a card" offers it first.

/** Seconds kept either side of the passage: room to move its bounds in the
 *  setup — a detection's are a second or so off (the bound editor's ±2 s
 *  listening, BoundEditor.tsx), and a tune's first notes are often before it. */
const MARGIN_S = 5;

export interface TranscribeRequest {
  /** The recording the passage is in — or how to have it, called once the
   *  dialog is up: a card's file is decoded from base64, which takes a moment
   *  on a phone with nothing on screen otherwise (the review of 2026-11-28). */
  audio: Blob | (() => Blob | Promise<Blob | undefined>);
  /** The passage, in seconds of the recording. */
  start: number;
  end: number;
  /** What the recording is called where it comes from — shown as the
   *  transcription's origin, with the stretch copied out of it. */
  label: string;
  /** The transcription's name to start from. */
  name: string;
  /** The card it comes from, if any. */
  fromCardId?: string;
}

/** One at a time: a second tap while the first is copying would open the
 *  setup twice. */
let running = false;

/** A word while the passage is copied out: seconds on a long recording read
 *  from a phone's storage. */
function showPreparing(): HTMLElement {
  const el = document.createElement('p');
  el.className = 'text-sm text-muted';
  el.textContent = t('transcription.from.preparing');
  showModal(t('transcribe.title'), el, [], { maxWidth: MODAL_W.s, dismissable: false });
  return el;
}

/** The cut's failure in words: the clip window's (extractClipModal.tsx) for a
 *  format that cannot be copied as it is, the error's own else. */
function failureText(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  return msg.startsWith('clip_format_unsupported') || msg.startsWith('clip_cannot_copy') ? t('audioPlayer.clip.unsupported') : msg;
}

/** Copies the passage out and opens the module's setup on it, the dialogs
 *  open over the page (a card's player) closed first. A setup already open in
 *  the module is asked about before it is replaced — a take made there is
 *  kept all the same, and comes back after (state.ts, PendingTake). */
export function transcribeFrom(req: TranscribeRequest): void {
  if (running) return;
  const open = setup.value;
  if (!open) { void run(req); return; }
  const take = !open.redo && (open.source.source === 'mic' || open.source.source === 'device');
  confirmModal(
    t('transcription.from.replaceTitle'),
    t(open.redo ? 'transcription.from.replaceRedo' : take ? 'transcription.from.replaceTake' : 'transcription.from.replace', { name: open.name }),
    t('transcription.from.replaceOk'),
    () => { void run(req); },
    { destructive: false },
  );
}

async function run(req: TranscribeRequest): Promise<void> {
  if (running) return;
  running = true;
  const preparing = showPreparing();
  try {
    // the dialog painted before anything heavy runs
    await new Promise(r => requestAnimationFrame(() => setTimeout(r, 0)));
    const whole = typeof req.audio === 'function' ? await req.audio() : req.audio;
    if (!whole) throw new Error(t('sessions.clip.unavailable'));
    let audio: Blob = whole;
    let from = req.start;
    let to = req.end;
    let label = req.label;
    let excerpt = false;
    // Cut unless the passage is most of the recording. A length the browser
    // cannot tell is no reason to take the whole of it: the cut stops at the
    // recording's end on its own (clipExtract.ts).
    const total = await probeAudioDuration(whole);
    if (!total || req.start > MARGIN_S || req.end < total - MARGIN_S) {
      const { extractRange } = await import('../../session/audio/clipExtract');
      const s0 = Math.max(0, req.start - MARGIN_S);
      const clip = await extractRange(whole, s0, total ? Math.min(total, req.end + MARGIN_S) : req.end + MARGIN_S);
      audio = clip.blob;
      from = req.start - s0;
      to = Math.min(req.end - s0, clip.duration);
      // the stretch copied, said with the recording's name: the setup
      // counts from its start, and the copy's length beside the name ("0:58")
      // would read as the whole recording's — hence `excerpt`, which leaves
      // the length out there. The silence's name's format, past an hour too.
      label = `${req.label} · ${fmtLongTime(s0)}–${fmtLongTime(s0 + clip.duration)}`;
      excerpt = true;
    }
    const started = await startSetup(audio, label, 'file', null, { from, to, name: req.name, fromCardId: req.fromCardId, excerpt });
    closeModalOf(preparing);
    if (!started) return;
    closeAllModals();
    navigate({ view: 'transcriptions' });
  } catch (e) {
    closeModalOf(preparing);
    console.warn('[transcription] passage not copied out', e);
    alertModal(t('transcribe.title'), t('transcription.from.failed', { error: failureText(e) }));
  } finally {
    running = false;
  }
}
