// "Unified" front-end bench (2026-12-06, the user): the followers fed with EXACTLY what the
// recogniser reads — transcriptor/'s decoder in its DEFAULTS regime, FolkFriend's cleaned class
// energies as its extra view (folkfriendView.ts: drone 469, stride 47, 5 classes kept), the
// decoded notes — on the followers' grid (one frame per 1024 samples at 48 kHz, 48 rows from
// MIDI 48). The recogniser is octave-free (pitch classes): a note's class is written in all four
// octaves, so the app's emissions (share on the pitch + 0.6 x an octave off) read the class share
// and its loudest row (match) the class — every follower runs unchanged.
//
// Kinds:
//  - 'notes' (default): each frame inside a decoded note = its class (1), rests = silence.
//  - 'ev': the decoder's per-frame class evidence instead of its decision (not built: see report).
// Live: the decoder run on the last `liveWindow` seconds every `liveStep` frames, each new frame
// given the class of the note under it in the latest decoding (the last note still open).
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyseAudio, decode, withView } from '../../../transcriptor/src/decoder.ts';
import { CLEAN_VIEW, classView } from '../../../transcriptor/src/folkfriendView.ts';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const { FolkFriendWASM } = require(path.resolve(here, '../../../../folkfriend-src/rust/pkg-node-align/folkfriend.js'));

const RATE = 48000, HOP = 1024, ROWS = 48, FPS = RATE / HOP;

let ff = null, ptr = 0;
/** FolkFriend's cleaned class view of `pcm`, as src/session/recognition/folkfriendView.ts. */
export function viewOf(pcm) {
  if (!ff) {
    ff = new FolkFriendWASM();
    ff.set_sample_rate(RATE);
    ff.enable_clean_features();
    ptr = ff.alloc_single_pcm_window();
  }
  ff.flush_pcm_buffer();
  for (let i = 0; i + HOP <= pcm.length; i += HOP) {
    ff.get_allocated_pcm_window(ptr).set(pcm.subarray(i, i + HOP));
    ff.feed_single_pcm_window(ptr);
  }
  return classView(ff.take_clean_features(CLEAN_VIEW.drone, false, CLEAN_VIEW.stride, 0));
}

/** The recogniser's notes of `pcm` (48 kHz): recognitionContour's decode(a), whole span. */
export function notesOf(pcm, { view = true } = {}) {
  const a = withView(analyseAudio(pcm, RATE, { gridSize: 0 }), view ? viewOf(pcm) : undefined);
  return { notes: decode(a), tuning: a.tuning };
}

/** Notes to frames x 48: each note's class in all four octaves over its frames. */
export function rollOf(notes, frames, { offset = 0, gap = 0 } = {}) {
  const out = new Float32Array(frames * ROWS);
  for (const n of notes) {
    const a = Math.max(0, Math.round(n.onset * FPS) - offset), b = Math.min(frames, Math.round(n.offset * FPS) - offset - gap);
    for (let t = a; t < b; t++) for (let o = 0; o < 4; o++) out[t * ROWS + n.cls + 12 * o] = 1;
  }
  return out;
}

/** Offline: the whole span decoded at once (what the Transcription module does). */
export function unifiedFeatures(pcm, opts = {}) {
  const frames = Math.floor(pcm.length / HOP);
  const { notes } = notesOf(pcm, opts);
  return rollOf(notes, frames);
}

/** Live, causal: frames x 48 where frame t only depends on samples up to the end of frame
 *  t + `delay` (the decoder sees `delay` frames past the frame it labels — the latency to
 *  compensate). Decoded every `step` frames on the last `window` seconds. Returns the roll and
 *  the decoder's time spent (ms). */
export function unifiedLive(pcm, { window = 4, step = 4, delay = 4, gap = 0 } = {}) {
  const frames = Math.floor(pcm.length / HOP);
  const out = new Float32Array(frames * ROWS);
  const W = Math.round(window * FPS);
  let ms = 0;
  // frames labelled so far: [0, done)
  let done = 0;
  for (let end = step; end <= frames + step; end += step) {
    const e = Math.min(end, frames);
    const s = Math.max(0, e - W);
    const label = Math.max(0, e - delay); // frames up to here get labelled now
    if (label <= done) continue;
    const t0 = performance.now();
    const seg = pcm.subarray(s * HOP, e * HOP);
    const { notes } = notesOf(seg);
    ms += performance.now() - t0;
    for (const n of notes) {
      const a = Math.max(done, s + Math.round(n.onset * FPS)), b = Math.min(label, s + Math.round(n.offset * FPS) - gap);
      for (let t = a; t < b; t++) for (let o = 0; o < 4; o++) out[t * ROWS + n.cls + 12 * o] = 1;
    }
    done = label;
    if (e === frames) break;
  }
  return { feats: out, ms };
}

export { FPS, HOP, RATE, ROWS };
