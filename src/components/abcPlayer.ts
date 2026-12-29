import { parseAbcBlock, meterCanSwing, NO_SWING } from '../services/abcService';
import { swingAudioParams } from '../services/jigSwing';
import { changesSignature, clickSections, noteSignatures, sectionsOf, swingSections, type ClickNote } from '../services/meterSections';
import { abcjsVolumeMultiplier } from '../services/playbackVolume';
import { outputLag } from '../services/audioOutputLag';
import { keepInstrument, METRONOME_PITCHES } from '../services/soundSamples';
import {
  playPlan, resumeInside, passOf, eventAt, isNote, touches, type PlayableSource, type TimingEvent,
} from '../services/abcTextPlayback';

// ── The score viewer's one player (2026-11-04, the user) ────────────────────
// The viewer had two: abcjs's own SynthController under the stave, which only
// existed once the stave was drawn, and one of ours under the ABC text, which
// the text face needed because of that. Each face had its own buttons, and
// the cursor was copied from one to the other when the tab changed. Showing
// both faces at once (the "both" face) made that untenable — and the user's
// verdict was that it should never have been tied to a view in the first
// place: the transport plays the TUNE, and each face only shows where it is.
//
// So this is the text face's player, out of the viewer and without a view:
// it plays a text, from a note, inside a passage, round the loop, and reports
// each note it reaches. The faces draw those notes; nothing here knows there
// is a stave or a box. It is built the way SynthController.go() builds its
// own (synth-controller.js) — a CreateSynth and a TimingCallbacks — from the
// text engraved off screen (renderAbc's "*" target: a hidden div, drawn and
// removed), since the timing of each note is only known once abcjs has laid
// the tune out. Built at each start: the text may have changed.
//
// What went with abcjs's controller is every workaround it needed: its play
// button waiting for good on a failed preparation outside a tap (Safari), its
// `isStarted` left true by a pause from outside, the queue of `setWarp`
// rebuilds that raced each other, the hidden tempo field it wrote into
// without a null check.

/** How far before a note to seek: abcjs picks the current event with a strict
 *  `milliseconds < currentTime`, and a seek goes out in seconds and comes back
 *  in milliseconds — when the round trip leaves it a hair higher, an exact
 *  seek steps past the note and selects the next one. A few milliseconds is
 *  far below the shortest note in this music (a sixteenth in a fast reel is
 *  about 80 ms). */
const SEEK_BACKOFF_MS = 10;

/** Beats per bar, as the click counts them. A compound metre is counted in
 *  dotted beats, not in its own denominator: a jig in 6/8 is TWO, not six,
 *  and clicking six would be unusable at any speed this music is played at.
 *  9/8 is three, 12/8 four; everything else counts its numerator. */
function beatsPerBar(meter: string): number {
  const m = /^(\d+)\s*\/\s*(\d+)/.exec(meter.trim());
  if (!m) return 4;
  const top = parseInt(m[1]!, 10);
  const bottom = parseInt(m[2]!, 10);
  if (!Number.isFinite(top) || top <= 0) return 4;
  if (bottom === 8 && top % 3 === 0 && top > 3) return top / 3;
  return top;
}

/** A `%%MIDI drum` pattern: one stroke per beat, the first one accented.
 *
 *  The spec is a run of `d`/`z` followed by one MIDI note per stroke and then
 *  one velocity per stroke. The two woodblocks are the pair every metronome
 *  sound in General MIDI is built from, and the first is louder so the bar has
 *  a shape to follow rather than a flat tick. */
function drumPattern(beats: number): string {
  const n = Math.max(1, Math.min(12, beats));
  const strokes = 'd'.repeat(n);
  const [accent, plain] = METRONOME_PITCHES;
  const notes = [accent, ...Array(n - 1).fill(plain)].join(' ');
  const volumes = ['95', ...Array(n - 1).fill('60')].join(' ');
  return `${strokes} ${notes} ${volumes}`;
}

export type PlayState = 'idle' | 'loading' | 'playing' | 'paused';

/** How the tune is to sound, read at every build. */
export interface PlaySettings {
  program: number | undefined;
  /** Semitones: the sound of the key the stave is transposed to. */
  transpose: number;
  metronome: boolean;
  swing: number;
  /** Of the written tempo. */
  tempoPercent: number;
}

/** A note on one of its times round the repeats: what a start and a jump
 *  name. `char` is where it starts in the source abcjs reads. */
export interface Place { char: number; pass: number }

/** A performance being played: its text and its notes in time. */
export interface PlayerRun {
  ps: PlayableSource;
  /** One event per note per time round, as abcjs's timer has them. */
  timings: TimingEvent[];
  /** The note sounding — or paused on, or sought to. */
  last: TimingEvent | null;
}

/** What the player asks of whoever owns it, and tells it. */
export interface AbcPlayerHost {
  /** The text to play, as abcjs is to read it — read at each build. */
  source: () => PlayableSource;
  settings: () => PlaySettings;
  /** The passage, as characters of the source; null for the whole tune. Read
   *  at every note: the bounds may move while it plays. */
  region: () => { from: number; to: number } | null;
  looping: () => boolean;
  onState: (state: PlayState) => void;
  /** A note reached, or sought to while paused. */
  onNote: (ev: TimingEvent, run: PlayerRun) => void;
  /** Just before the sound is prepared — inside the tap that asked, which
   *  is when a browser lets audio start. */
  beforeBuild?: () => void;
  /** A play asked for that could not start — already stopped. Not a sound
   *  made ahead: nobody asked for that one. */
  onError?: (err: unknown) => void;
}

export interface AbcPlayer {
  state: () => PlayState;
  run: () => PlayerRun | null;
  /** Builds and plays: from `from` when it is inside the passage, else from
   *  the passage's start. */
  start: (from: Place | null) => void;
  pause: () => void;
  resume: () => void;
  /** To a note — playing on from it, or paused on it. Only inside the
   *  passage: false when it did not go. */
  jump: (to: Place) => boolean;
  /** Back to the start of the passage, playing or not, without stopping. */
  rewind: () => void;
  stop: () => void;
  /** A setting changed: the same note, the same time round, rebuilt. */
  retime: () => void;
  /** Stopped: the sound made now, for the text and the settings as they
   *  are, so that play starts at once. Nothing while something plays, and
   *  nothing when the sound already made is of this very text. */
  prepare: () => void;
  /** The dialog going: stopped, and nothing kept. */
  dispose: () => void;
}

interface Run extends PlayerRun {
  id: number;
  /** What it was built from — see keyOf. */
  key: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  synth: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  timer: any;
  /** The furthest character played inside the passage — see resumeInside. */
  playedTo: number;
}

interface Resume { at: Place; playedTo: number; paused: boolean }

/** A performance made ahead: being made, or ready. `taken` once a start has
 *  claimed it, so that its coming back does not throw it away. */
interface Prepared { key: string; build: Promise<Run>; run: Run | null; taken: boolean }

/** What a performance is made of: the text abcjs plays and how it sounds. Two
 *  runs of one key are the same sound — the one already made is played again
 *  rather than made anew. */
const keyOf = (ps: PlayableSource, s: PlaySettings): string => `${JSON.stringify(s)}\n${ps.source}`;

export function createAbcPlayer(abcjs: typeof import('abcjs'), host: AbcPlayerHost): AbcPlayer {
  let run: Run | null = null;
  // ── The sound made ahead (2026-11-04, the user) ──
  // abcjs renders a whole tune into one buffer before the first note, which
  // takes a moment — a long set, more than one. abcjs's own controller paid
  // it when the score was drawn; this player paid it at the press, the
  // spinner turning. It is paid ahead again: once the viewer has a tune, and
  // whenever the tune or how it sounds changes while nothing plays. And a
  // run stopped, or replaced, is kept: played again from anywhere, it is the
  // same sound.
  //
  // Made outside any tap, it can finish only once the browser lets the audio
  // context run: abcjs's `prime` ends by resuming a suspended context
  // (create-synth.js), which waits for the first gesture on the page. A press
  // made meanwhile takes the preparation as it stands and waits for it — the
  // press is that gesture (`unlockAbcjsAudio`, before every play). And one
  // that fails — Safari refusing outside a tap — is simply made again at the
  // press, as it always was.
  let prepared: Prepared | null = null;
  /** Bumped by every start and every stop, so a preparation that comes back
   *  after either is dropped rather than started. */
  let runId = 0;
  let state: PlayState = 'idle';
  /** The place the run being prepared was asked to start from. A setting
   *  changed again before it is ready restarts the preparation from that
   *  same place, not from the cursor (the key changed press after press,
   *  2026-10-20: each press while loading sent it back to the caret). */
  let loading: { from: Place | null; resume: Resume | null } | null = null;

  const setState = (next: PlayState) => {
    state = next;
    host.onState(next);
  };

  /** The passage, read again at each use, or the whole tune without one. */
  const region = (): { from: number; to: number } => host.region() ?? { from: 0, to: Infinity };
  /** The first note of the passage in time. */
  const regionStart = (r: Run): TimingEvent | null => {
    const { from, to } = region();
    return playPlan(r.timings, from, to)?.start ?? null;
  };
  /** The event of a place, if it is inside the passage. */
  const eventOf = (r: Run, to: Place): TimingEvent | null => {
    const ev = eventAt(r.timings, to.char, to.pass) ?? playPlan(r.timings, to.char, null)?.start ?? null;
    const { from, to: end } = region();
    return ev && touches(ev, from, end) ? ev : null;
  };

  /** The run moved to a note — a hair before it. `rearm` restarts the timer's
   *  own loop, which has ended once the tune is played out. */
  const seek = (r: Run, ev: TimingEvent, rearm = false) => {
    const at = Math.max(0, ev.milliseconds - SEEK_BACKOFF_MS) / 1000;
    if (state === 'paused') {
      r.synth.seek(at, 'seconds');
      r.timer.setProgress(at, 'seconds');
      return;
    }
    // Stopped, sought, started: abcjs's own seek restarts the sound only
    // while it thinks it is running, which it may no longer think at the
    // end of the buffer.
    try { r.synth.stop(); } catch { /* not started */ }
    r.synth.seek(at, 'seconds');
    r.synth.start();
    if (rearm) { r.timer.reset(); r.timer.start(at, 'seconds'); } else r.timer.setProgress(at, 'seconds');
  };

  /** The end of the passage: round again with the loop, else stop. */
  const endRun = (r: Run, rearm: boolean) => {
    if (!host.looping()) { stop(); return; }
    r.playedTo = -1;
    const start = regionStart(r);
    if (start) seek(r, start, rearm);
    else stop();
  };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const onEvent = (r: Run, ev: any): 'continue' | undefined => {
    if (r.id !== runId) return undefined;
    if (!ev) {
      // Played out. "continue" keeps the timer from stopping itself over
      // the restart (abc_timing_callbacks' shouldStop).
      endRun(r, true);
      return host.looping() ? 'continue' : undefined;
    }
    const tev = ev as TimingEvent;
    const { from, to } = region();
    if (isNote(tev) && !touches(tev, from, to)) {
      const next = resumeInside(r.timings, tev.milliseconds, r.playedTo, from, to);
      if (next) seek(r, next);
      else endRun(r, false);
      return undefined;
    }
    r.playedTo = Math.max(r.playedTo, ...(tev.startCharArray ?? []));
    r.last = tev;
    showWhenHeard(r, tev);
    return undefined;
  };

  /** A note the timer has reached, shown when it is HEARD. The timer runs
   *  with the sound as it is started, and the passage's end, the loop and the
   *  seeks are rightly its; but the device outputs that sound later — 43 to
   *  51 ms measured in Chrome, play after play, and more on a first play or a
   *  phone — and the cursor ran that far ahead of the music (2026-11-28, the
   *  user). So only the showing waits (audioOutputLag.ts); `last` is the
   *  sound's, for a pause, a resume, a retime. */
  const showWhenHeard = (r: Run, tev: TimingEvent) => {
    let lag = 0;
    try { lag = outputLag(abcjs.synth.activeAudioContext()); } catch { /* no context */ }
    if (lag < 0.005) { host.onNote(tev, r); return; }
    const id = r.id;
    // Stopped, paused, started again meanwhile: not shown — a pause shows
    // where the sound is (pause below).
    window.setTimeout(() => { if (id === runId && r.id === id && state === 'playing') host.onNote(tev, r); }, lag * 1000);
  };

  /** A performance made: the text engraved off screen, its sound rendered,
   *  its timer built — not started, and no one's yet (`id`). */
  const build = async (ps: PlayableSource, s: PlaySettings, key: string): Promise<Run> => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const visualObj: any = abcjs.renderAbc('*', ps.source, {})[0];
    if (!visualObj) throw new Error('no tune');
    const audioParams: Record<string, unknown> = { soundFontVolumeMultiplier: abcjsVolumeMultiplier() };
    if (s.program !== undefined) audioParams.program = s.program;
    // The stave draws the transposition as `visualTranspose`, which
    // abc_midi_sequencer subtracts back out on the way to MIDI; this
    // engraving has none, so the sound is moved here, by the same amount.
    if (s.transpose !== 0) audioParams.midiTranspose = s.transpose;
    const meter = parseAbcBlock(ps.source).meter;
    const beats = beatsPerBar(meter);
    if (s.metronome) { audioParams.drum = drumPattern(beats); audioParams.drumBars = 1; }
    const fraction = visualObj.getMeterFraction();
    const signatures = noteSignatures(visualObj);
    if (changesSignature(signatures)) {
      // A set of jigs and reels: each stretch its own swing and its own click.
      // Called once the timer below has its events (`prime`).
      audioParams.sequenceCallback = (tracks: ClickNote[][]) => {
        const perMs = fraction.num / fraction.den / millisecondsPerMeasure;
        const sections = sectionsOf(signatures, r.timings, perMs, visualObj.getPickupLength());
        const click = s.metronome ? tracks.find(tr => tr[0]?.instrument === 'percussion') : undefined;
        swingSections(tracks.filter(tr => tr !== click), s.swing, sections);
        if (click) clickSections(click, beats, sections, m => beatsPerBar(`${m.num}/${m.den}`));
      };
    } else if (s.swing !== NO_SWING && meterCanSwing(meter)) {
      // abcjs's `swing` in a reel, our own note-map pass in a jig — see
      // swingAudioParams. Both read the metre and the pickup from abcjs's
      // own parse, the one the notes are timed from.
      Object.assign(audioParams, swingAudioParams(s.swing, fraction, visualObj.getPickupLength()));
    }
    // As SynthController.go() does it, at the chosen speed — but the sound
    // made at the ROUNDED tempo too, the only one abcjs's timer takes: at 85 %
    // the cursor was 1,3 s off at the end of three reels played three times.
    const beatsPerMeasure = visualObj.getBeatsPerMeasure();
    const qpm = Math.max(1, Math.round(beatsPerMeasure / (visualObj.millisecondsPerMeasure() * 100 / s.tempoPercent) * 60000));
    const millisecondsPerMeasure = beatsPerMeasure / qpm * 60000;
    const synth = new abcjs.synth.CreateSynth();
    const r: Run = { id: -1, key, synth, timer: null, ps, timings: [], playedTo: -1, last: null };
    await synth.init({ visualObj, options: audioParams, millisecondsPerMeasure });
    r.timer = new abcjs.TimingCallbacks(visualObj, {
      qpm,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      eventCallback: (ev: any) => onEvent(r, ev),
    });
    r.timings = r.timer.noteTimings as TimingEvent[];
    await synth.prime();
    return r;
  };

  /** Silenced: its sound and its timer stopped. */
  const silence = (r: Run) => {
    try { r.timer.stop(); } catch { /* already stopped */ }
    try { r.synth.stop(); } catch { /* never started */ }
  };

  /** The sound made ahead let go of — once it is made, if it is not yet. */
  const discardPrepared = () => {
    const p = prepared;
    prepared = null;
    if (p?.run) silence(p.run);
  };

  /** A run no longer played, kept to be played again: it is the sound of a
   *  text and settings that may well be the next ones asked for. */
  const keep = (r: Run) => {
    r.id = -1;
    if (prepared?.key === r.key) return;
    discardPrepared();
    prepared = { key: r.key, build: Promise.resolve(r), run: r, taken: false };
  };

  /** The run on its way out, silenced and kept — not a stop: the state is
   *  left to whoever replaces it. */
  const halt = () => {
    const r = run;
    run = null;
    if (!r) return;
    silence(r);
    keep(r);
  };

  const prepare = () => {
    if (state !== 'idle') return;
    const ps = host.source();
    const s = host.settings();
    const key = keyOf(ps, s);
    if (prepared?.key === key) return;
    discardPrepared();
    const entry: Prepared = { key, build: null as unknown as Promise<Run>, run: null, taken: false };
    entry.build = build(ps, s, key).then((r) => {
      // Let go of meanwhile — another text, another setting: silenced.
      if (prepared !== entry && !entry.taken) silence(r);
      else entry.run = r;
      return r;
    });
    // A failure is the press's to retry; nothing to say here.
    entry.build.catch(() => { if (prepared === entry) prepared = null; });
    prepared = entry;
  };

  const start = (from: Place | null, resume: Resume | null = null) => {
    // One tune at a time: a run already there — paused, typically, and
    // started again from where the cursor was moved to — goes.
    halt();
    const id = ++runId;
    loading = { from, resume };
    const ps = host.source();
    const s = host.settings();
    const key = keyOf(ps, s);
    setState('loading');
    host.beforeBuild?.();
    // The sound made ahead, when it is of this very text and these settings
    // — ready, or still being made; else made now.
    const ahead = prepared?.key === key ? prepared : null;
    if (ahead) ahead.taken = true;
    else discardPrepared();
    prepared = null;
    void (async () => {
      try {
        let r = ahead ? await ahead.build.catch(() => null) : null;
        if (id === runId && !r) r = await build(ps, s, key);
        if (!r) return;
        // Stopped or started again meanwhile: kept for the next time.
        if (id !== runId) { keep(r); return; }
        r.id = id;
        r.playedTo = resume ? resume.playedTo : -1;
        r.last = null;
        const startAt = regionStart(r);
        if (!startAt) { keep(r); stop(); return; }
        const place = resume?.at ?? from;
        const at = (place && eventOf(r, place)) ?? startAt;
        run = r;
        loading = null;
        // The note it starts on, shown before the first one sounds.
        r.last = at;
        const seekTo = Math.max(0, at.milliseconds - SEEK_BACKOFF_MS) / 1000;
        r.synth.seek(seekTo, 'seconds');
        if (resume?.paused) {
          setState('paused');
          r.timer.setProgress(seekTo, 'seconds');
          host.onNote(at, r);
          return;
        }
        host.onNote(at, r);
        setState('playing');
        r.synth.start();
        r.timer.start(seekTo, 'seconds');
        void keepInstrument(abcjs, s.program);
      } catch (err) {
        if (id !== runId) return;
        console.warn('[abc] could not play the tune', err);
        stop();
        host.onError?.(err);
      }
    })();
  };

  const pause = () => {
    if (state !== 'playing' || !run) return;
    try { run.synth.pause(); run.timer.pause(); } catch { /* ended */ }
    setState('paused');
    // The cursor, shown a moment behind the sound (showWhenHeard), to where
    // the sound stopped — where play resumes.
    if (run.last) host.onNote(run.last, run);
  };

  const resume = () => {
    if (state !== 'paused' || !run) return;
    run.synth.start();
    run.timer.start();
    setState('playing');
  };

  const jump = (to: Place): boolean => {
    const r = run;
    if (!r || (state !== 'playing' && state !== 'paused')) return false;
    const ev = eventOf(r, to);
    if (!ev) return false;
    r.playedTo = -1;
    r.last = ev;
    seek(r, ev);
    // Paused, the timer's own report of a seek is not to be counted on: the
    // note is told here.
    if (state === 'paused') host.onNote(ev, r);
    return true;
  };

  const rewind = () => {
    const r = run;
    if (!r || state === 'loading') return;
    r.playedTo = -1;
    const at = regionStart(r);
    if (!at) return;
    r.last = at;
    seek(r, at);
    if (state === 'paused') host.onNote(at, r);
  };

  function stop(): void {
    runId++;
    loading = null;
    halt();
    if (state !== 'idle') setState('idle');
  }

  const retime = () => {
    if (state === 'idle') return;
    const r = run;
    if (state === 'loading' || !r) {
      // Started again, which drops the preparation under way: not stopped
      // first, which would tell the faces the music had stopped.
      start(loading?.from ?? null, loading?.resume ?? null);
      return;
    }
    const at = r.last ?? regionStart(r);
    const next: Resume = {
      at: { char: at?.startCharArray?.[0] ?? 0, pass: at ? passOf(r.timings, at) : 0 },
      playedTo: r.playedTo,
      paused: state === 'paused',
    };
    start(null, next);
  };

  const dispose = () => {
    stop();
    discardPrepared();
  };

  return {
    state: () => state,
    run: () => run,
    start: (from) => start(from),
    pause, resume, jump, rewind, stop, retime, prepare, dispose,
  };
}
