import type { EncodedPacket, EncodedPacketSink, Input, InputAudioTrack } from 'mediabunny';
import { openAudioInput } from './clipExtract';

// ── Live recordings with holes in their timestamps (2026-12-10) ──────────────
// When the device is overloaded, Chrome's MediaRecorder loses audio but keeps
// stamping its Opus packets with the wall clock: a user's 26:12 recording held
// only 25:52.7 of packets — ~950 holes, most of a few ms to 30 ms, a few of
// 150-300 ms, 19.6 s in all. The live detections are placed on the wall clock
// (ffWorker.ts, padToWallClock), and so are the bounds, the clips and the
// passages read from Drive, which all cut by timestamp. But Chrome's <audio>
// plays such a file's packets back to back (no Cues: it decodes from the start
// and counts what it decodes), so the sound drifted up to ~20 s ahead of the
// detections, and gappy stretches sounded "accelerated". Firefox and WebKit
// insert silence at the holes; only Chromium joins the packets.
//
// The repair, measured outside the repository on that recording: the file is
// remuxed WITHOUT re-encoding, each packet placed at max(its timestamp, the
// previous packet's end), and every hole filled with Opus packets reduced to
// their TOC byte — a frame of length 0, which RFC 6716 §3.2.1 makes a LOST
// frame: the decoder conceals it (prolongs the sound, fading). A real encoded
// silence was tried first and rejected: it resets the decoder's energy
// prediction, and the next music packet decoded badly (correlation 0.74
// against the untouched decoding, residual -1.7 dB on 98.7 % of them; with the
// lost frames: 0.97 / -12 dB, and identical from the 6th packet on). On the
// repaired file Chrome seeks and plays within ±12 ms of the timestamps
// everywhere (it was off by up to 19.6 s), ffmpeg decodes it without an error,
// the music packets are the same bytes in the same order, and the file grows
// by 0.45 % (mostly the Cues). 216 ms for the 26 minutes in desktop Chrome.
//
// Applied at the end of a live recording — its stop, or the recovery of one a
// crash interrupted (recovery.ts) — and to a WebM imported or re-analysed
// (importSession.ts keepRepaired), and only to a file that has holes: a file
// without any is never rewritten. Anything unexpected — another codec, a packet it cannot
// read, a result that fails the checks below — gives null, and the caller keeps
// the recording exactly as it would have without this module.

/** Opus is always 48 kHz inside: timestamps are worked in its samples. */
const SR = 48_000;
const MS = SR / 1000;

/** What counts as holes worth a repair: more than 50 ms missing in all, or
 *  any single hole (or overlap) of a 20 ms frame or more. A healthy Chrome
 *  recording only shows the ±1-3 ms jitter of its millisecond timestamps. */
const MISSING_MIN_S = 0.05;
const SINGLE_MIN_S = 0.02;

/** The checks the repaired file must pass: consecutive packets joined to
 *  within this, each music packet within it of where it belongs (plus the
 *  millisecond the muxer rounds to)… */
const JOIN_TOLERANCE = 10 * MS;
/** …and the file ending within this of where the original's packets end. */
const END_TOLERANCE = 20 * MS;

/** The repaired file is written in pages of this size (see PagedBytes). */
export const PAGE = 1 << 20;

/** The repaired file as the muxer writes it: fixed pages filled in place, for
 *  it comes back to patch what it wrote (sizes, the duration, the Cues). In
 *  place of one growing buffer (mediabunny's BufferTarget), which doubles as it
 *  grows and was then copied whole into the Blob: two to three times the
 *  file at the peak — ~120-170 MB an hour of stereo, at the very moment the
 *  app finalizes. Here the pages hold the file once, and each is given up as
 *  soon as it is in the Blob: about the file's size at the peak (2026-12-10,
 *  the user's request). */
export class PagedBytes {
  private readonly pages: (Uint8Array<ArrayBuffer> | undefined)[] = [];
  private size = 0;

  write(data: Uint8Array, position: number): void {
    let off = 0;
    while (off < data.length) {
      const at = position + off;
      const index = Math.floor(at / PAGE);
      const inPage = at - index * PAGE;
      const page = this.pages[index] ??= new Uint8Array(PAGE);
      const n = Math.min(data.length - off, PAGE - inPage);
      page.set(data.subarray(off, off + n), inPage);
      off += n;
    }
    this.size = Math.max(this.size, position + data.length);
  }

  /** The bytes as a Blob, built a page at a time: a Blob made of a Blob and a
   *  page refers to the first rather than copying it, so each page can go once
   *  it is in. Never written (none expected): zeros. Usable once. */
  toBlob(type: string): Blob {
    let blob = new Blob([], { type });
    for (let i = 0; i * PAGE < this.size; i++) {
      const page = this.pages[i] ?? new Uint8Array(PAGE);
      blob = new Blob([blob, page.subarray(0, Math.min(PAGE, this.size - i * PAGE))], { type });
      this.pages[i] = undefined;
    }
    return blob;
  }
}

/** Packets read between two pauses for the page: ~15 s of a recording, a few
 *  ms of work on a desktop. A long recording on a phone takes seconds, and
 *  the screen must keep running meanwhile. */
const PACKETS_PER_TASK = 256;

/** Back to the event loop, by a message rather than a timer: a hidden page
 *  (stopped from the Android notification) clamps timers to a second or more,
 *  which would have turned these pauses into minutes. */
function nextTask(): Promise<void> {
  return new Promise(resolve => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => { channel.port1.close(); resolve(); };
    channel.port2.postMessage(null);
  });
}

/** The track's packets in decode order, read one after the other (2026-12-13).
 *  Not mediabunny's packets() iterator: it queues ahead as many packets as were
 *  read in the last second and takes each from the front of that array, so a
 *  fast reader made it quadratic — the repair of 4 hours with holes took 61 s
 *  on a desktop, a phone's stop minutes (incremental-decoder/calage/stop-bench,
 *  outside the repo). The same packets in the same order: packets() reads them
 *  with these very calls. */
export async function* paced(sink: EncodedPacketSink, reached?: (s: number) => void): AsyncGenerator<EncodedPacket> {
  let n = 0;
  for (let p = await sink.getFirstPacket(); p; p = await sink.getNextPacket(p)) {
    yield p;
    if (++n % PACKETS_PER_TASK === 0) {
      reached?.(p.timestamp);
      await nextTask();
    }
  }
}

/** Where a reading of the recording is, in seconds of it: told at each pause
 *  (the finishing modal's progress). */
export type Reached = (s: number) => void;

/** An Opus packet's duration in 48 kHz samples, read from its TOC byte (RFC
 *  6716 §3.1) — 0 when it is not a packet this can read. Never the container's
 *  duration: mediabunny gives a WebM packet the distance to the NEXT block,
 *  which is exactly what is wrong in these files. */
export function opusPacketSamples(data: Uint8Array): number {
  const toc = data[0];
  if (toc === undefined) return 0;
  const config = toc >> 3;
  const frame = config < 12 ? [480, 960, 1920, 2880][config & 3]!
    : config < 16 ? [480, 960][config & 1]!
    : [120, 240, 480, 960][config & 3]!;
  const code = toc & 3;
  let frames = code === 0 ? 1 : 2;
  if (code === 3) {
    if (data.length < 2) return 0;
    frames = data[1]! & 0x3f;
  }
  const samples = frames * frame;
  // A packet holds at most 120 ms.
  return samples > 0 && samples <= 120 * MS ? samples : 0;
}

/** A lost Opus frame of `samples` (20 or 60 ms): the TOC alone, CELT
 *  fullband — the configuration the measurements were made with — carrying
 *  the stereo flag of the stream's own packets, so the concealment does not
 *  switch the decoder's channel layout. 60 ms is three 20 ms frames of length
 *  0 (code 3, count byte 3); mixed durations in a stream are legal. */
export function lostFrame(samples: number, stereo: boolean): Uint8Array {
  const s = stereo ? 0x04 : 0;
  return samples === 60 * MS ? Uint8Array.of(0xf8 | s | 3, 0x03) : Uint8Array.of(0xf8 | s);
}

function isLostFrame(data: Uint8Array): boolean {
  if (data.length === 1) return (data[0]! & 0xfb) === 0xf8;
  return data.length === 2 && (data[0]! & 0xfb) === 0xfb && data[1] === 0x03;
}

/** The lost frames that fill a hole of `gap` samples: 60 ms ones, then 20 ms
 *  ones rounded to the nearest, so what is left is at most 10 ms either way —
 *  carried to the next hole, never accumulated (the cursor follows what was
 *  really placed). */
export function fillersFor(gap: number): number[] {
  if (!(gap > 0)) return [];
  const long = Math.floor(gap / (60 * MS));
  const short = Math.round((gap - long * 60 * MS) / (20 * MS));
  return [...Array<number>(long).fill(60 * MS), ...Array<number>(short).fill(20 * MS)];
}

/** What the packets' timestamps say about a recording. */
export interface GapReport {
  packets: number;
  /** Seconds of audio the packets hold. */
  contentS: number;
  /** Seconds from the first packet's timestamp to the end of the last. */
  spanS: number;
  /** spanS − contentS: what is missing, on balance. */
  missingS: number;
  /** Holes of 20 ms or more. */
  holes: number;
  maxHoleS: number;
  /** The most a packet started before the previous one had ended. */
  maxOverlapS: number;
  hasGaps: boolean;
}

interface Opened { input: Input; track: InputAudioTrack }

/** The one audio track of a WebM in Opus — the only shape repaired. */
async function openOpusWebm(blob: Blob): Promise<Opened | null> {
  const { mb, input } = await openAudioInput(blob);
  let track: InputAudioTrack | null = null;
  try {
    if (await input.getFormat() === mb.WEBM && (await input.getTracks()).length === 1) {
      track = await input.getPrimaryAudioTrack();
      if (track && await track.getCodec() !== 'opus') track = null;
    }
  } catch {
    track = null;
  }
  if (track) return { input, track };
  input.dispose();
  return null;
}

/** The holes in a recording's timestamps, from the packets alone — nothing is
 *  decoded (56-115 ms for the 26 minutes above). Null when it is not a WebM
 *  in Opus, or holds a packet whose duration cannot be read. */
export async function detectGaps(blob: Blob, reached?: Reached): Promise<GapReport | null> {
  const opened = await openOpusWebm(blob);
  if (!opened) return null;
  const mb = await import('mediabunny');
  try {
    let packets = 0, content = 0, first = 0, end = 0, cursor = 0;
    let holes = 0, maxHole = 0, maxOverlap = 0;
    for await (const p of paced(new mb.EncodedPacketSink(opened.track), reached)) {
      const t = Math.round(p.timestamp * SR);
      const d = opusPacketSamples(p.data);
      if (!d) return null;
      if (packets === 0) { first = t; cursor = t; end = t; }
      const gap = t - cursor;
      if (gap >= SINGLE_MIN_S * SR) holes++;
      maxHole = Math.max(maxHole, gap);
      maxOverlap = Math.max(maxOverlap, -gap);
      cursor = Math.max(cursor, t) + d;
      end = Math.max(end, t + d);
      content += d;
      packets++;
    }
    if (packets === 0) return null;
    const missing = end - first - content;
    return {
      packets,
      contentS: content / SR,
      spanS: (end - first) / SR,
      missingS: missing / SR,
      holes,
      maxHoleS: maxHole / SR,
      maxOverlapS: maxOverlap / SR,
      hasGaps: missing > MISSING_MIN_S * SR || maxHole >= SINGLE_MIN_S * SR || maxOverlap >= SINGLE_MIN_S * SR,
    };
  } finally {
    opened.input.dispose();
  }
}

/** Where the recording ends on its own timeline, in ms: the end of its last
 *  packet, read without decoding. Null when the file cannot be read. For a
 *  recording put back together after a crash, whose header has no duration. */
export async function recordedMs(blob: Blob): Promise<number | null> {
  const { input } = await openAudioInput(blob);
  try {
    const endS = await (await input.getPrimaryAudioTrack())?.computeDuration();
    return endS && Number.isFinite(endS) ? endS * 1000 : null;
  } catch {
    return null;
  } finally {
    input.dispose();
  }
}

/** A hole the repair filled: where it begins on the repaired file's timeline
 *  — the packets' own timestamps — and how long the lost frames put there
 *  last, in seconds. An overlap is not reported: the repair resolves it as a
 *  player does, the packet after the previous one. */
export interface FilledHole { at: number; lengthS: number }

export interface RepairReport {
  musicPackets: number;
  lostFrames: number;
  /** Seconds of lost frames added. */
  filledS: number;
  /** Each hole filled, in timeline order. */
  holes: FilledHole[];
  /** The repaired file's length, in seconds of its timeline. */
  durationS: number;
  ms: number;
}

/** The recording remuxed with its holes filled (see the top of this file), or
 *  null when it is not one this repairs or the result fails its checks.
 *
 *  `maxEndS`: the timeline must not run past it. The live caller passes the
 *  recorder's own duration, pauses excluded: a file whose timestamps ran on
 *  through a pause would otherwise have the pause filled in — Chrome joins
 *  the two sides of a pause in the file, as liveSession.ts counts on, but this
 *  is checked, not assumed. */
export async function repairGaps(
  blob: Blob, opts: { maxEndS?: number; reached?: (s: number, pass: 0 | 1) => void } = {},
): Promise<{ blob: Blob; report: RepairReport } | null> {
  const reached = opts.reached;
  const started = performance.now();
  const opened = await openOpusWebm(blob);
  if (!opened) return null;
  const mb = await import('mediabunny');
  // Lost frames to put before music packet k, by k: what the check reads back.
  const fills = new Map<number, number>();
  const holes: FilledHole[] = [];
  let music = 0, filled = 0, cursor = 0;
  let decoderConfig: AudioDecoderConfig | null = null;
  const bytes = new PagedBytes();
  const target = new mb.StreamTarget(
    new WritableStream({ write: chunk => { bytes.write(chunk.data, chunk.position); } }),
    { chunked: true, chunkSize: PAGE },
  );
  let output: InstanceType<typeof mb.Output> | null = null;
  try {
    decoderConfig = await opened.track.getDecoderConfig();
    if (!decoderConfig) return null;
    output = new mb.Output({ format: new mb.WebMOutputFormat(), target });
    const source = new mb.EncodedAudioPacketSource('opus');
    output.addAudioTrack(source);
    await output.start();
    let firstAdd = true;
    const add = async (data: Uint8Array, at: number, samples: number) => {
      await source.add(new mb.EncodedPacket(data, 'key', at / SR, samples / SR), firstAdd ? { decoderConfig: decoderConfig! } : undefined);
      firstAdd = false;
    };
    for await (const p of paced(new mb.EncodedPacketSink(opened.track), reached && (s => reached(s, 0)))) {
      const t = Math.round(p.timestamp * SR);
      const d = opusPacketSamples(p.data);
      if (!d) { await output.cancel(); return null; }
      if (music === 0) {
        // A negative start cannot be written to WebM as it is.
        if (t < 0) { await output.cancel(); return null; }
        cursor = t;
      }
      const fillers = fillersFor(t - cursor);
      const holeAt = cursor;
      for (const f of fillers) {
        await add(lostFrame(f, (p.data[0]! & 0x04) !== 0), cursor, f);
        cursor += f;
        filled += f;
      }
      if (fillers.length) {
        fills.set(music, fillers.length);
        holes.push({ at: holeAt / SR, lengthS: (cursor - holeAt) / SR });
      }
      await add(p.data, cursor, d);
      cursor += d;
      music++;
    }
    if (music === 0) { await output.cancel(); return null; }
    await output.finalize();
  } catch (e) {
    // A cancel thrown from `reached` (importSession.ts), or a read that
    // failed: the writer let go of, not left started until collected.
    if (output && output.state !== 'finalized' && output.state !== 'canceled') await output.cancel().catch(() => {});
    throw e;
  } finally {
    opened.input.dispose();
  }
  if (!decoderConfig) return null;
  // Written as WebM whatever the input was labelled: a recording brought down
  // from Drive may come as application/octet-stream (importSession.ts).
  const repaired = bytes.toBlob(/webm/i.test(blob.type) ? blob.type : 'audio/webm');
  const endS = await checkedEnd(blob, repaired, fills, decoderConfig, reached && (s => reached(s, 1)));
  if (endS === null || (opts.maxEndS !== undefined && endS > opts.maxEndS)) return null;
  return {
    blob: repaired,
    report: {
      musicPackets: music,
      lostFrames: [...fills.values()].reduce((a, b) => a + b, 0),
      filledS: filled / SR,
      holes,
      durationS: endS,
      ms: Math.round(performance.now() - started),
    },
  };
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function bytesOf(d: AllowSharedBufferSource | undefined): Uint8Array | null {
  if (!d) return null;
  return ArrayBuffer.isView(d) ? new Uint8Array(d.buffer, d.byteOffset, d.byteLength) : new Uint8Array(d);
}

/** Reads the repaired file back against the original, and returns where its
 *  timeline ends (seconds) — or null at the first thing out of place:
 *   • the same codec setup (sample rate, channels, OpusHead byte for byte);
 *   • every original packet there, in order, byte for byte, and nothing else
 *     but the lost frames planned before each;
 *   • consecutive packets joined (within JOIN_TOLERANCE: no hole left);
 *   • each music packet within JOIN_TOLERANCE + 1 ms of max(its timestamp,
 *     the previous packet's end), recomputed here from the original;
 *   • the end within END_TOLERANCE of where the original's packets end.
 *  An original that ends on bunched packets fails the last one — it then
 *  stays as it was: nothing is placed further than its timestamps say. */
async function checkedEnd(
  original: Blob, repaired: Blob, fills: Map<number, number>, config: AudioDecoderConfig, reached?: Reached,
): Promise<number | null> {
  const mb = await import('mediabunny');
  const a = await openOpusWebm(original);
  const b = await openOpusWebm(repaired);
  try {
    if (!a || !b) return null;
    const out = await b.track.getDecoderConfig();
    const head = bytesOf(config.description), outHead = bytesOf(out?.description);
    if (!out || out.sampleRate !== config.sampleRate || out.numberOfChannels !== config.numberOfChannels) return null;
    if (!head !== !outHead || (head && outHead && !sameBytes(head, outHead))) return null;

    const originals = paced(new mb.EncodedPacketSink(a.track));
    let k = 0, pending = fills.get(0) ?? 0;
    let prevEnd: number | null = null, placed = 0, originalEnd = 0, first = true;
    for await (const p of paced(new mb.EncodedPacketSink(b.track), reached)) {
      const t = Math.round(p.timestamp * SR);
      const d = opusPacketSamples(p.data);
      if (!d) return null;
      if (prevEnd !== null && Math.abs(t - prevEnd) > JOIN_TOLERANCE) return null;
      prevEnd = t + d;
      if (pending > 0) {
        if (!isLostFrame(p.data)) return null;
        pending--;
        continue;
      }
      const next = await originals.next();
      if (next.done || !sameBytes(p.data, next.value.data)) return null;
      const ot = Math.round(next.value.timestamp * SR);
      const od = opusPacketSamples(next.value.data);
      if (first) {
        if (t !== ot) return null;
        placed = ot;
        first = false;
      }
      placed = Math.max(placed, ot);
      if (Math.abs(t - placed) > JOIN_TOLERANCE + MS) return null;
      placed += od;
      originalEnd = Math.max(originalEnd, ot + od);
      k++;
      pending = fills.get(k) ?? 0;
    }
    if (pending > 0 || first || prevEnd === null) return null;
    if (!(await originals.next()).done) return null;
    if (Math.abs(prevEnd - originalEnd) > END_TOLERANCE) return null;
    return prevEnd / SR;
  } finally {
    a?.input.dispose();
    b?.input.dispose();
  }
}

/** How the end of a live recording goes, for the finishing modal: the repair
 *  begun (holes found), and the share of the step in hand done. */
export interface RepairProgress { repairing(): void; ratio(r: number): void }

/** The end of a live recording: the file repaired when its timestamps have
 *  holes, or null — no holes, not a WebM in Opus, a check failed, anything
 *  thrown — for the caller to finish it exactly as before. Never throws.
 *  `durationMs`: the recorder's, pauses excluded (see repairGaps). */
export async function repairLiveRecording(whole: Blob, durationMs: number, progress?: RepairProgress): Promise<Blob | null> {
  const D = Math.max(1, durationMs / 1000);
  try {
    const gaps = await detectGaps(whole, progress && (s => progress.ratio(s / D)));
    if (!gaps?.hasGaps) return null;
    progress?.repairing();
    // A second of slack on the recorder's own clock: it starts before the
    // first packet and stops after the last, but the two clocks are not one.
    // (The repair reads the recording twice: once to write it, once to check it.)
    const result = await repairGaps(whole, {
      maxEndS: durationMs / 1000 + 1,
      ...(progress ? { reached: (s: number, pass: 0 | 1) => progress.ratio((pass + s / D) / 2) } : {}),
    });
    console.debug(`[rec] holes: ${gaps.missingS.toFixed(3)} s missing, ${gaps.holes} of 20 ms or more, max ${gaps.maxHoleS.toFixed(3)} s`
      + (result ? ` — repaired: ${result.report.lostFrames} lost frames, ${result.report.durationS.toFixed(3)} s, ${result.report.ms} ms` : ' — not repaired'));
    return result?.blob ?? null;
  } catch (e) {
    console.debug('[rec] hole repair failed, recording kept as recorded', e);
    return null;
  }
}
