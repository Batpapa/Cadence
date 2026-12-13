// FIRST: the page is one folder down from the bundles, the worker and the WASM.
import '../thesessionEmbed/publicPath';
import { probeAudioDuration } from '../session/audio/sources';
import { patchWebmDuration } from '../session/audio/webmDuration';
import { repairLiveRecording } from '../session/audio/webmGapRepair';
import { extractRange, openAudioInput } from '../session/audio/clipExtract';
import { pickRecorderMime, recorderBitrate } from '../session/audio/recorder';
import { decodeAudioSpan, transcribeAudio } from '../session/scoreFollowClient';

// ── Audio diagnostic (2026-12-13, temporary) ─────────────────────────────────
// A tester's Safari 18.6 (macOS Sequoia) and iPhone (iOS 27.2.1): the
// analyser's player says "error 4" and the transcriber "this recording cannot
// be read here", while Chrome on the same Mac reads everything. Safari before
// 26 is known to refuse WebM files its own recorder did not write as they are
// (2026-10-15, iOS 18.6 simulator); iOS 27 is not explained. This page runs,
// in the tester's browser, the app's own code on samples whose origin is
// known, then on a recording of theirs:
//   - what the browser plays through <audio> (the analyser's player, the
//     transcriber's duration probe), decodes through decodeAudioData, and
//     decodes in the worker (the transcriber's path);
//   - each file the app makes: Duration patched (patchWebmDuration), holes
//     repaired (repairLiveRecording), a passage cut (extractRange);
//   - the fallback considered: the same packets in an MP4 (.m4a), not
//     re-encoded — and whether its timeline stays the WebM's;
//   - this browser's own recorder;
//   - the transcription itself.
// Samples (samples/, made by ios-lab/make-diag-samples.mjs): Chromium's
// MediaRecorder, raw (what an Android phone records), the same with three
// holes, and an AAC control. Nothing leaves the page.

const STEP_TIMEOUT_MS = 60_000;

/** Above this, decodeAudioData is not tried: it decodes the whole file at
 *  once, and an hour of session would take the page down on a phone. */
const DECODE_ALL_MAX_BYTES = 20 * 1024 * 1024;

/** What the worker decodes of a file: a passage's worth, as the transcriber's
 *  setup asks for (not the hours of a session). */
const WORKER_SPAN_S = 60;

const SAMPLES = {
  rec: new URL('./samples/chrome-rec.webm', import.meta.url).href,
  gaps: new URL('./samples/chrome-gaps.webm', import.meta.url).href,
  aac: new URL('./samples/ref-aac.m4a', import.meta.url).href,
};

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const report = $<HTMLPreElement>('report');
const status = $<HTMLParagraphElement>('status');

function line(text = ''): void {
  report.textContent += text + '\n';
}

function errorText(e: unknown): string {
  if (e && typeof e === 'object' && 'name' in e && 'message' in e) return `${String(e.name)}: ${String(e.message)}`;
  return String(e);
}

function withTimeout<T>(p: Promise<T>, ms = STEP_TIMEOUT_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    p,
    new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`délai dépassé (${ms / 1000} s)`)), ms); }),
  ]).finally(() => clearTimeout(timer));
}

/** One check, its answer or its failure on one line. */
async function check(label: string, run: () => Promise<string>): Promise<void> {
  try {
    line(`  ${label} : ${await withTimeout(run())}`);
  } catch (e) {
    line(`  ${label} : ÉCHEC ${errorText(e)}`);
  }
}

const sec = (s: number | null | undefined) => (s === null || s === undefined || !Number.isFinite(s) ? String(s) : `${s.toFixed(3)} s`);

// ── Environment ──────────────────────────────────────────────────────────────

async function environment(): Promise<void> {
  line('== Navigateur');
  line(`  ${navigator.userAgent}`);
  const standalone = matchMedia('(display-mode: standalone)').matches || (navigator as { standalone?: boolean }).standalone === true;
  line(`  app installée (standalone) : ${standalone}`);
  const a = document.createElement('audio');
  for (const type of ['audio/webm', 'audio/webm;codecs=opus', 'audio/mp4', 'audio/mp4;codecs=opus', 'audio/mp4;codecs=mp4a.40.2', 'audio/ogg;codecs=opus', 'audio/mpeg']) {
    line(`  canPlayType(${type}) = "${a.canPlayType(type)}"`);
  }
  if (typeof MediaRecorder === 'undefined') line('  MediaRecorder : absent');
  else {
    for (const type of ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/mp4;codecs=opus']) {
      line(`  MediaRecorder.isTypeSupported(${type}) = ${MediaRecorder.isTypeSupported(type)}`);
    }
    line(`  format choisi par Cadence pour enregistrer : ${pickRecorderMime() || '(celui du navigateur)'}`);
  }
  line(`  AudioDecoder (WebCodecs) : ${typeof AudioDecoder === 'undefined' ? 'absent' : 'présent'}`);
  if (typeof AudioDecoder !== 'undefined') {
    for (const codec of ['opus', 'mp4a.40.2']) {
      await check(`AudioDecoder ${codec}`, async () => {
        const r = await AudioDecoder.isConfigSupported({ codec, sampleRate: 48000, numberOfChannels: 1 });
        return r.supported ? 'pris en charge' : 'non pris en charge';
      });
    }
  }
}

// ── What is checked on each file ─────────────────────────────────────────────

/** <audio> on a blob URL, as the analyser's player: the duration it reads,
 *  half a second played (muted), a seek to 60 %. */
function playCheck(blob: Blob): Promise<string> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(blob);
    const a = new Audio();
    a.muted = true;
    a.preload = 'auto';
    let settled = false;
    const done = (text: string) => {
      if (settled) return;
      settled = true;
      a.pause();
      a.removeAttribute('src');
      a.load();
      URL.revokeObjectURL(url);
      resolve(text);
    };
    const timer = setTimeout(() => done(`aucune réponse (readyState ${a.readyState})`), 15_000);
    a.onerror = () => { clearTimeout(timer); done(`ERREUR ${a.error?.code ?? '?'} ${a.error?.message ?? ''}`.trim()); };
    a.onloadedmetadata = async () => {
      const parts = [`durée ${sec(a.duration)}`];
      try {
        await a.play();
        await new Promise(r => setTimeout(r, 600));
        parts.push(`lu jusqu'à ${sec(a.currentTime)}`);
        a.pause();
      } catch (e) {
        parts.push(`play() refusé (${errorText(e)})`);
      }
      const total = Number.isFinite(a.duration) ? a.duration : 5;
      const to = total * 0.6;
      try {
        await new Promise<void>((res, rej) => {
          const t = setTimeout(() => rej(new Error('pas de seeked')), 5000);
          a.onseeked = () => { clearTimeout(t); res(); };
          a.currentTime = to;
        });
        parts.push(`saut à ${to.toFixed(2)} → ${sec(a.currentTime)}`);
      } catch (e) {
        parts.push(`saut : ${errorText(e)}`);
      }
      clearTimeout(timer);
      done(parts.join(', '));
    };
    a.src = url;
  });
}

let offline: OfflineAudioContext | null = null;

async function decodeCheck(blob: Blob): Promise<string> {
  offline ??= new OfflineAudioContext(1, 1, 48000);
  const buf = await offline.decodeAudioData(await blob.arrayBuffer());
  return `durée ${sec(buf.duration)}, ${buf.sampleRate} Hz, ${buf.numberOfChannels} canal(aux)`;
}

async function demuxCheck(blob: Blob): Promise<string> {
  const { input } = await openAudioInput(blob);
  try {
    const format = await input.getFormat();
    const track = await input.getPrimaryAudioTrack();
    return `${format.name}, ${track?.codec ?? 'pas de piste audio'}, durée ${sec(await input.computeDuration())}`;
  } finally {
    input.dispose();
  }
}

async function workerCheck(blob: Blob): Promise<string> {
  const d = await decodeAudioSpan(blob, 0, WORKER_SPAN_S);
  if (!d) return 'ÉCHEC (illisible dans le worker)';
  return `${sec(d.pcm.length / d.rate)} décodées à ${d.rate} Hz`;
}

/** Every check on one file. */
async function battery(label: string, blob: Blob): Promise<void> {
  status.textContent = `Test : ${label}…`;
  line(`== ${label} — ${blob.type || '(sans type)'}, ${blob.size} octets`);
  await check('lecteur <audio>', () => playCheck(blob));
  await check('sonde de durée de Cadence', async () => sec(await probeAudioDuration(blob)));
  if (blob.size <= DECODE_ALL_MAX_BYTES) await check('decodeAudioData', () => decodeCheck(blob));
  else line('  decodeAudioData : non essayé (fichier trop gros pour tout décoder d\'un coup)');
  await check('lecture par mediabunny', () => demuxCheck(blob));
  await check('décodage dans le worker (transcripteur)', () => workerCheck(blob));
}

// ── The files the app makes ──────────────────────────────────────────────────

/** The fallback considered: the same packets in an MP4, not re-encoded, the
 *  timeline kept. */
async function toM4a(blob: Blob): Promise<Blob> {
  const { mb, input } = await openAudioInput(blob);
  try {
    const target = new mb.BufferTarget();
    const output = new mb.Output({ format: new mb.Mp4OutputFormat({ fastStart: 'in-memory' }), target });
    const conversion = await mb.Conversion.init({
      input, output, video: { discard: true }, copy: { mode: 'forced' }, showWarnings: false,
    });
    if (!conversion.isValid) throw new Error(`copie impossible : ${conversion.discardedTracks.map(t => t.reason).join(', ')}`);
    await conversion.execute();
    if (!target.buffer) throw new Error('rien écrit');
    return new Blob([target.buffer], { type: 'audio/mp4' });
  } finally {
    input.dispose();
  }
}

/** A step that makes a file, then the battery on it — or the step's failure. */
async function made(label: string, make: () => Promise<Blob | null>): Promise<Blob | null> {
  let blob: Blob | null;
  const started = performance.now();
  try {
    blob = await withTimeout(make(), 300_000);
  } catch (e) {
    line(`== ${label} : fabrication ÉCHEC ${errorText(e)}`);
    return null;
  }
  if (!blob) { line(`== ${label} : rien fabriqué (null)`); return null; }
  await battery(`${label} [fabriqué en ${((performance.now() - started) / 1000).toFixed(2)} s]`, blob);
  return blob;
}

async function fetchSample(url: string, type: string): Promise<Blob> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return new Blob([await res.arrayBuffer()], { type });
}

async function transcription(label: string, blob: Blob): Promise<void> {
  status.textContent = `Transcription : ${label}…`;
  await check(`transcription (${label})`, async () => {
    const r = await transcribeAudio(blob, undefined, undefined, { from: 0, to: 9 });
    if (typeof r === 'string') return `ÉCHEC (${r})`;
    const notes = r.abc.split('\n').filter(l => l && !/^[A-Z]:/.test(l)).join(' ').trim();
    return `OK, ${notes.length} caractères de notes`;
  });
}

// ── This browser's own recorder ──────────────────────────────────────────────

/** 4 s of a tone recorded by this browser as Cadence records (its format, its
 *  bitrate, 1 s chunks), through a stream of the page's own — no microphone.
 *  `ctx` made and resumed in the tap. */
async function ownRecording(ctx: AudioContext): Promise<{ blob: Blob; ms: number } | null> {
  if (typeof MediaRecorder === 'undefined') return null;
  const dest = ctx.createMediaStreamDestination();
  dest.channelCount = 1;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  gain.gain.value = 0.2;
  osc.frequency.value = 440;
  osc.connect(gain).connect(dest);
  osc.start();
  const mime = pickRecorderMime();
  const rec = new MediaRecorder(dest.stream, { ...(mime ? { mimeType: mime } : {}), audioBitsPerSecond: recorderBitrate(mime) });
  const chunks: Blob[] = [];
  rec.ondataavailable = (e) => { if (e.data.size > 0) chunks.push(e.data); };
  const stopped = new Promise<void>(r => { rec.onstop = () => r(); });
  const started = Date.now();
  rec.start(1000);
  await new Promise(r => setTimeout(r, 4000));
  rec.stop();
  await withTimeout(stopped, 5000);
  osc.stop();
  return { blob: new Blob(chunks, { type: rec.mimeType || mime || 'audio/webm' }), ms: Date.now() - started };
}

// ── The run ──────────────────────────────────────────────────────────────────

const runBtn = $<HTMLButtonElement>('run');
const fileBtn = $<HTMLButtonElement>('file');
const picker = $<HTMLInputElement>('picker');

function busy(on: boolean): void {
  runBtn.disabled = on;
  fileBtn.disabled = on;
  $('actions').hidden = on || !report.textContent;
  if (!on) status.textContent = 'Terminé. Copier ou partager le rapport ci-dessous.';
}

runBtn.addEventListener('click', () => {
  // Made and resumed in the tap, before anything is awaited: Safari lets a
  // context start only there.
  let ctx: AudioContext | null = null;
  try { ctx = new AudioContext(); void ctx.resume(); } catch { /* reported below */ }
  busy(true);
  report.textContent = '';
  void (async () => {
    line(`Diagnostic audio Cadence — ${new Date().toISOString()}`);
    await environment();

    const rec = await fetchSample(SAMPLES.rec, 'audio/webm');
    await battery('A. WebM enregistré par Chrome, brut', rec);
    await made('B. A avec la durée corrigée (comme une analyse en direct)', () => patchWebmDuration([rec], 'audio/webm', 9480));
    await made('C. passage de A découpé (comme « Transcrire » sur un morceau)', async () => (await extractRange(rec, 2, 7)).blob);
    await made('D. A copié en .m4a (repli envisagé)', () => toM4a(rec));

    const gaps = await fetchSample(SAMPLES.gaps, 'audio/webm');
    line('');
    line('(E à G : A avec 3 trous, 0,30 + 0,12 + 0,54 s ; la durée doit rester ~9,48 s)');
    await battery('E. WebM à trous', gaps);
    await made('F. E réparé (comme à la fin d\'un direct)', () => repairLiveRecording(gaps, 9480));
    await made('G. E copié en .m4a', () => toM4a(gaps));

    await battery('H. AAC de contrôle', await fetchSample(SAMPLES.aac, 'audio/mp4'));

    line('');
    status.textContent = 'Enregistrement de 4 s par ce navigateur…';
    let own: { blob: Blob; ms: number } | null = null;
    try {
      if (!ctx) throw new Error('AudioContext impossible');
      own = await ownRecording(ctx);
      if (!own) line('== I. enregistreur de ce navigateur : MediaRecorder absent');
    } catch (e) {
      line(`== I. enregistreur de ce navigateur : ÉCHEC ${errorText(e)}`);
    }
    if (own) {
      await battery(`I. enregistré par ce navigateur, brut (${(own.ms / 1000).toFixed(1)} s)`, own.blob);
      const ownBlob = own.blob;
      const ms = own.ms;
      if (ownBlob.type.includes('webm')) await made('J. I avec la durée corrigée', () => patchWebmDuration([ownBlob], ownBlob.type, ms));
      await made('K. I copié en .m4a', () => toM4a(ownBlob));
    }
    void ctx?.close().catch(() => { /* already gone */ });

    line('');
    line('== Transcription (notes de A)');
    await transcription('A, WebM', rec);
    await transcription('H, AAC', await fetchSample(SAMPLES.aac, 'audio/mp4'));
  })().catch(e => line(`ARRÊT : ${errorText(e)}`)).finally(() => busy(false));
});

fileBtn.addEventListener('click', () => picker.click());
picker.addEventListener('change', () => {
  const file = picker.files?.[0];
  picker.value = '';
  if (!file) return;
  busy(true);
  void (async () => {
    line('');
    line(`== Fichier choisi : ${file.name}`);
    await battery(`X. ${file.name}`, file);
    let total: number | null = null;
    try {
      const { input } = await openAudioInput(file);
      try { total = await input.computeDuration(); } finally { input.dispose(); }
    } catch { /* said by the battery */ }
    const from = total ? Math.min(30, total * 0.25) : 0;
    await made(`Y. passage de X découpé (${from.toFixed(0)} à ${(from + 5).toFixed(0)} s)`, async () => (await extractRange(file, from, from + 5)).blob);
    await made('Z. X copié en .m4a', () => toM4a(file));
  })().catch(e => line(`ARRÊT : ${errorText(e)}`)).finally(() => busy(false));
});

$('copy').addEventListener('click', () => {
  void navigator.clipboard.writeText(report.textContent ?? '').then(
    () => { status.textContent = 'Rapport copié.'; },
    () => { status.textContent = 'Copie refusée : sélectionner le texte à la main.'; },
  );
});

$('share').addEventListener('click', () => {
  const text = report.textContent ?? '';
  if (navigator.share) void navigator.share({ title: 'Diagnostic audio Cadence', text }).catch(() => { /* closed */ });
  else status.textContent = 'Partage indisponible ici : utiliser « Copier le rapport ».';
});
