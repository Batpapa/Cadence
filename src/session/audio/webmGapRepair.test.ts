import { describe, expect, it } from 'vitest';
import { detectGaps, fillersFor, lostFrame, opusPacketSamples, recordedMs, repairGaps, repairLiveRecording } from './webmGapRepair';
import { openAudioInput } from './clipExtract';
import { fetchRemotePassage } from './remotePassage';

// Small recordings in MediaRecorder's shape (Segment and Clusters of unknown
// size, no Cues, no Duration), built here with timestamps chosen to have holes,
// overlaps, or none. The Opus payloads are filler bytes: nothing here decodes
// them — the repair never does either. What a real decoder makes of the lost
// frames was measured in Chrome, outside the repository (see the module).

// ── A WebM as Chrome's MediaRecorder writes it ───────────────────────────────

const UNKNOWN = [0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff];
function size(n: number): number[] {
  if (n < 0x7f) return [0x80 | n];
  if (n < 0x3fff) return [0x40 | (n >> 8), n & 0xff];
  return [0x10, (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
}
function el(id: number[], data: number[] | Uint8Array): number[] {
  const d = Array.from(data);
  return [...id, ...size(d.length), ...d];
}
const uint = (n: number) => { const out: number[] = []; do { out.unshift(n & 0xff); n = Math.floor(n / 256); } while (n > 0); return out; };
const str = (s: string) => Array.from(new TextEncoder().encode(s));

/** A 60 ms Opus packet, CELT fullband, three frames of `frameBytes` each,
 *  numbered so that no two are alike. */
function music(n: number, stereo = true, frameBytes = 20): Uint8Array {
  const out = new Uint8Array(2 + 3 * frameBytes);
  out[0] = stereo ? 0xff : 0xfb;
  out[1] = 0x03;
  for (let i = 2; i < out.length; i++) out[i] = (n * 31 + i * 7) & 0xff;
  return out;
}

const OPUS_HEAD = (channels: number) => [...str('OpusHead'), 1, channels, 0x38, 0x01, 0x80, 0xbb, 0, 0, 0, 0, 0];

/** The file holding `packets` at the given millisecond timestamps. */
function webm(times: number[], { stereo = true, data }: { stereo?: boolean; data?: (k: number) => Uint8Array } = {}): Blob {
  const channels = stereo ? 2 : 1;
  const bytes: number[] = [
    ...el([0x1a, 0x45, 0xdf, 0xa3], [
      ...el([0x42, 0x86], [1]), ...el([0x42, 0xf7], [1]), ...el([0x42, 0xf2], [4]), ...el([0x42, 0xf3], [8]),
      ...el([0x42, 0x82], str('webm')), ...el([0x42, 0x87], [4]), ...el([0x42, 0x85], [2]),
    ]),
    0x18, 0x53, 0x80, 0x67, ...UNKNOWN,
    ...el([0x15, 0x49, 0xa9, 0x66], [...el([0x2a, 0xd7, 0xb1], uint(1_000_000)), ...el([0x4d, 0x80], str('Chrome')), ...el([0x57, 0x41], str('Chrome'))]),
    ...el([0x16, 0x54, 0xae, 0x6b], el([0xae], [
      ...el([0xd7], [1]), ...el([0x73, 0xc5], [1]), ...el([0x83], [2]),
      ...el([0x86], str('A_OPUS')), ...el([0x63, 0xa2], OPUS_HEAD(channels)),
      ...el([0xe1], [...el([0xb5], [0x47, 0x3b, 0x80, 0x00]), ...el([0x9f], [channels])]),
    ])),
  ];
  let clusterMs = -Infinity;
  times.forEach((ms, k) => {
    if (ms - clusterMs > 5000) {
      clusterMs = ms;
      bytes.push(0x1f, 0x43, 0xb6, 0x75, ...UNKNOWN, ...el([0xe7], uint(ms)));
    }
    const rel = ms - clusterMs;
    bytes.push(...el([0xa3], [0x81, (rel >> 8) & 0xff, rel & 0xff, 0x80, ...(data ?? (n => music(n, stereo)))(k)]));
  });
  return new Blob([Uint8Array.from(bytes)], { type: 'audio/webm;codecs=opus' });
}

/** Millisecond timestamps of `n` 60 ms packets, `step(k)` after the previous. */
function schedule(n: number, step: (k: number) => number): number[] {
  const out: number[] = [];
  let t = 0;
  for (let k = 0; k < n; k++) { out.push(t); t += step(k); }
  return out;
}

async function packetsOf(blob: Blob) {
  const { mb, input } = await openAudioInput(blob);
  try {
    const track = (await input.getPrimaryAudioTrack())!;
    const out: Array<{ t: number; data: Uint8Array }> = [];
    for await (const p of new mb.EncodedPacketSink(track).packets()) out.push({ t: p.timestamp, data: p.data });
    return { packets: out, duration: await input.computeDuration(), config: await track.getDecoderConfig() };
  } finally {
    input.dispose();
  }
}

/** Info's Duration (8-byte float, ms ticks): what Chrome shows and seeks by. */
function headerDuration(b: Uint8Array): number {
  for (let i = 0; i + 11 <= Math.min(b.length, 4096); i++) {
    if (b[i] === 0x44 && b[i + 1] === 0x89 && b[i + 2] === 0x88) return new DataView(b.buffer, b.byteOffset + i + 3, 8).getFloat64(0) / 1000;
  }
  return NaN;
}

const bytesOf = async (b: Blob) => new Uint8Array(await b.arrayBuffer());
function contains(hay: Uint8Array, needle: number[]): boolean {
  outer: for (let i = 0; i + needle.length <= hay.length; i++) {
    for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer;
    return true;
  }
  return false;
}

// A healthy recording: 60 ms packets on millisecond timestamps, ±1 ms of jitter.
const HEALTHY = schedule(1000, k => 60 + (k % 3 === 0 ? 1 : k % 3 === 1 ? -1 : 0));
// Holes: +5 ms every 4th packet, +40 ms every 9th, +300 ms every 200th — the
// mix of many small and a few large ones the real file showed.
const GAPPY = schedule(1000, k => 60 + (k % 4 === 3 ? 5 : 0) + (k % 9 === 8 ? 40 : 0) + (k % 200 === 199 ? 300 : 0));

// ── The pure parts ───────────────────────────────────────────────────────────

describe('opusPacketSamples', () => {
  it('reads the duration from the TOC byte, never the container', () => {
    expect(opusPacketSamples(Uint8Array.of(0xfc))).toBe(960);            // CELT FB 20 ms, one frame
    expect(opusPacketSamples(Uint8Array.of(0xff, 0x03))).toBe(2880);     // three of them
    expect(opusPacketSamples(Uint8Array.of(0xf4))).toBe(480);            // CELT FB 10 ms
    expect(opusPacketSamples(Uint8Array.of(0x18, 1, 2))).toBe(2880);     // SILK 60 ms
    expect(opusPacketSamples(Uint8Array.of(0xfd, 1, 2))).toBe(1920);     // code 1: two frames
    expect(opusPacketSamples(music(0))).toBe(2880);
  });

  it('refuses what is not a packet', () => {
    expect(opusPacketSamples(new Uint8Array(0))).toBe(0);
    expect(opusPacketSamples(Uint8Array.of(0xff))).toBe(0);              // code 3 without its count
    expect(opusPacketSamples(Uint8Array.of(0xff, 0x00))).toBe(0);        // no frame
    expect(opusPacketSamples(Uint8Array.of(0xff, 0x07))).toBe(0);        // 140 ms: over the limit
  });
});

describe('lostFrame', () => {
  it('is the TOC alone, with the stream\'s stereo flag', () => {
    expect(Array.from(lostFrame(960, true))).toEqual([0xfc]);
    expect(Array.from(lostFrame(2880, true))).toEqual([0xff, 0x03]);
    expect(Array.from(lostFrame(960, false))).toEqual([0xf8]);
    expect(Array.from(lostFrame(2880, false))).toEqual([0xfb, 0x03]);
    for (const f of [960, 2880]) expect(opusPacketSamples(lostFrame(f, true))).toBe(f);
  });
});

describe('fillersFor', () => {
  it('fills with 60 ms, then 20 ms to the nearest', () => {
    expect(fillersFor(0)).toEqual([]);
    expect(fillersFor(-500)).toEqual([]);
    expect(fillersFor(9 * 48)).toEqual([]);
    expect(fillersFor(300 * 48)).toEqual([2880, 2880, 2880, 2880, 2880]);
    expect(fillersFor(70 * 48)).toEqual([2880, 960]);
    expect(fillersFor(30 * 48)).toEqual([960, 960]);
  });

  it('never leaves more than 10 ms either way', () => {
    for (let gap = 0; gap < 48 * 1000; gap += 7) {
      const filled = fillersFor(gap).reduce((a, b) => a + b, 0);
      expect(Math.abs(gap - filled)).toBeLessThanOrEqual(480);
    }
  });
});

// ── Detection ────────────────────────────────────────────────────────────────

describe('detectGaps', () => {
  it('leaves a healthy recording alone — jitter is not a hole', async () => {
    const report = (await detectGaps(webm(HEALTHY)))!;
    expect(report.packets).toBe(1000);
    expect(report.hasGaps).toBe(false);
    expect(Math.abs(report.missingS)).toBeLessThan(0.01);
  });

  it('measures the holes from the packets\' own durations', async () => {
    const report = (await detectGaps(webm(GAPPY)))!;
    expect(report.hasGaps).toBe(true);
    expect(report.contentS).toBeCloseTo(60, 6);
    // 249 × 5 ms + 111 × 40 ms + 4 × 300 ms.
    expect(report.missingS).toBeCloseTo(6.885, 6);
    expect(report.spanS).toBeCloseTo(GAPPY[GAPPY.length - 1]! / 1000 + 0.06, 6);
    expect(report.maxHoleS).toBeCloseTo(0.305, 6);                     // 300 + 5 after packet 399
    expect(report.holes).toBe(115);                                      // 111 + 4 of 20 ms or more
  });

  it('counts a bunch of packets as one, too', async () => {
    // Four packets on the same millisecond, then the jump that makes up for them.
    const times = schedule(200, k => (k >= 100 && k < 103 ? 0 : k === 103 ? 240 : 60));
    const report = (await detectGaps(webm(times)))!;
    expect(report.maxOverlapS).toBeCloseTo(0.18, 3);
    expect(report.hasGaps).toBe(true);
  });

  it('answers null for what it does not repair', async () => {
    expect(await detectGaps(new Blob([new Uint8Array(4096).fill(7)]))).toBeNull();
    // A packet whose duration cannot be read.
    expect(await detectGaps(webm(HEALTHY.slice(0, 20), { data: k => (k === 10 ? Uint8Array.of(0xff) : music(k)) }))).toBeNull();
  });
});

// ── Repair ───────────────────────────────────────────────────────────────────

describe('repairGaps', () => {
  it('fills every hole without touching a music packet', async () => {
    const original = webm(GAPPY);
    const before = await packetsOf(original);
    const result = (await repairGaps(original))!;
    expect(result).not.toBeNull();
    const after = await packetsOf(result.blob);

    // Music: every packet, same bytes, same order; the rest are lost frames.
    const isFiller = (d: Uint8Array) => d.length <= 2 && (d[0]! & 0xf8) === 0xf8;
    const musicAfter = after.packets.filter(p => !isFiller(p.data));
    expect(musicAfter.map(p => Array.from(p.data))).toEqual(before.packets.map(p => Array.from(p.data)));
    expect(after.packets.length - musicAfter.length).toBe(result.report.lostFrames);
    for (const p of after.packets.filter(q => isFiller(q.data))) expect([[0xfc], [0xff, 0x03]]).toContainEqual(Array.from(p.data));

    // Contiguous: each packet starts where the previous ended (to the ms).
    for (let i = 1; i < after.packets.length; i++) {
      const prev = after.packets[i - 1]!;
      expect(Math.abs(after.packets[i]!.t - (prev.t + opusPacketSamples(prev.data) / 48_000))).toBeLessThan(0.0015);
    }
    // Each music packet within 10 ms of its timestamp (+ the ms the muxer rounds to).
    musicAfter.forEach((p, k) => expect(Math.abs(p.t - before.packets[k]!.t)).toBeLessThanOrEqual(0.011));

    // The timeline ends where the original's packets do, and says so.
    const end = GAPPY[GAPPY.length - 1]! / 1000 + 0.06;
    expect(Math.abs(result.report.durationS - end)).toBeLessThanOrEqual(0.02);
    // The Duration a player reads (mediabunny's own computeDuration stops at
    // the last packet's START: a SimpleBlock carries no duration).
    expect(Math.abs(headerDuration(await bytesOf(result.blob)) - end)).toBeLessThanOrEqual(0.02);
    // Same codec setup, OpusHead included.
    expect(after.config?.numberOfChannels).toBe(2);
    expect(Array.from(new Uint8Array(after.config!.description as ArrayBuffer))).toEqual(OPUS_HEAD(2));
    // Cues written, Segment of known size.
    const bytes = await bytesOf(result.blob);
    expect(contains(bytes, [0x1c, 0x53, 0xbb, 0x6b])).toBe(true);
    expect(contains(bytes.subarray(0, 64), [0x18, 0x53, 0x80, 0x67, ...UNKNOWN])).toBe(false);
  });

  it('gives a mono stream mono lost frames', async () => {
    const result = (await repairGaps(webm(GAPPY.slice(0, 100), { stereo: false })))!;
    const after = await packetsOf(result.blob);
    const fillers = after.packets.filter(p => p.data.length <= 2);
    expect(fillers.length).toBeGreaterThan(0);
    for (const p of fillers) expect([[0xf8], [0xfb, 0x03]]).toContainEqual(Array.from(p.data));
  });

  it('places overlapping packets after the previous one, and fills less after', async () => {
    const times = schedule(200, k => (k >= 100 && k < 103 ? 0 : k === 103 ? 240 + 60 : 60));
    const result = (await repairGaps(webm(times)))!;
    expect(result).not.toBeNull();
    const after = await packetsOf(result.blob);
    // The bunch takes the 180 ms its packets lacked out of the 240 ms jump:
    // 60 ms of hole, one long lost frame.
    expect(result.report.lostFrames).toBe(1);
    expect(after.packets.length).toBe(201);
  });

  it('reports each hole filled: where it begins on the timeline, and how long', async () => {
    // 60 ms packets: 300 ms missing after the 20th, 40 ms after the 60th, and
    // 5 ms after the 80th — under half a 20 ms frame, left as it is.
    const times = schedule(100, k => 60 + (k === 19 ? 300 : k === 59 ? 40 : k === 79 ? 5 : 0));
    const { report } = (await repairGaps(webm(times)))!;
    expect(report.holes).toHaveLength(2);
    expect(report.holes[0]!.at).toBeCloseTo(1.2, 6);
    expect(report.holes[0]!.lengthS).toBeCloseTo(0.3, 6);
    expect(report.holes[1]!.at).toBeCloseTo(3.9, 6);
    expect(report.holes[1]!.lengthS).toBeCloseTo(0.04, 6);
    expect(report.holes.reduce((s, h) => s + h.lengthS, 0)).toBeCloseTo(report.filledS, 6);
  });

  it('reports what an overlap leaves of a hole, on the timeline as placed', async () => {
    const times = schedule(200, k => (k >= 100 && k < 103 ? 0 : k === 103 ? 240 + 60 : 60));
    const { report } = (await repairGaps(webm(times)))!;
    // The bunch placed end to end up to 6.24 s, the next packet at 6.3 s.
    expect(report.holes).toHaveLength(1);
    expect(report.holes[0]!.at).toBeCloseTo(6.24, 6);
    expect(report.holes[0]!.lengthS).toBeCloseTo(0.06, 6);
  });

  it('refuses a file whose timeline runs past the recorder\'s duration', async () => {
    expect(await repairGaps(webm(GAPPY), { maxEndS: 60 })).toBeNull();
    expect(await repairGaps(webm(GAPPY), { maxEndS: 80 })).not.toBeNull();
  });

  it('refuses a file ending on bunched packets: never further than its timestamps', async () => {
    const times = [...schedule(100, () => 70), 7000, 7000, 7000];
    expect(await repairGaps(webm(times))).toBeNull();
  });

  it('refuses what is not an Opus WebM', async () => {
    expect(await repairGaps(new Blob([new Uint8Array(4096).fill(7)]))).toBeNull();
  });

  it('leaves passages readable from Drive by their clusters', async () => {
    const repaired = await bytesOf((await repairGaps(webm(GAPPY)))!.blob);
    const read = async (s: number, e: number) => repaired.slice(s, e);
    const clip = await fetchRemotePassage(read, { bytes: repaired.length, duration: 68 }, 30, 40);
    expect(clip?.extension).toBe('webm');
    const passage = await packetsOf(clip!.blob);
    expect(Math.abs(passage.duration - 10)).toBeLessThan(0.2);
  });
});

describe('repairLiveRecording', () => {
  it('repairs a recording with holes and nothing else', async () => {
    expect(await repairLiveRecording(webm(HEALTHY), 61_000)).toBeNull();
    const repaired = await repairLiveRecording(webm(GAPPY), 69_000);
    expect(repaired).not.toBeNull();
    expect(repaired!.type).toBe('audio/webm;codecs=opus');
  });

  it('tells the finishing modal when it repairs, and how far it is (2026-12-13)', async () => {
    const told: string[] = [];
    let last = 0;
    const progress = { repairing: () => told.push('repairing'), ratio: (r: number) => { last = r; } };
    await repairLiveRecording(webm(HEALTHY), 61_000, progress);
    expect(told).toEqual([]);
    await repairLiveRecording(webm(GAPPY), 69_000, progress);
    expect(told).toEqual(['repairing']);
    expect(last).toBeGreaterThan(0.5);
    expect(last).toBeLessThanOrEqual(1);
  });

  it('never throws: anything it cannot do leaves the recording to the usual path', async () => {
    expect(await repairLiveRecording(new Blob([Uint8Array.of(0x1a, 0x45, 0xdf, 0xa3, 0x42)]), 1000)).toBeNull();
    // The recorder's duration says the timeline ran through a pause.
    expect(await repairLiveRecording(webm(GAPPY), 30_000)).toBeNull();
  });
});

describe('recordedMs', () => {
  it('is the end of the last packet, the file cut anywhere', async () => {
    const file = webm(schedule(1000, () => 60));
    const whole = await recordedMs(file);
    expect(whole).toBeGreaterThan(59_900);
    expect(whole).toBeLessThan(60_100);
    const cut = await recordedMs(new Blob([file.slice(0, Math.floor(file.size / 2))], { type: file.type }));
    expect(cut).toBeGreaterThan(29_000);
    expect(cut).toBeLessThan(31_000);
  });

  it('is unknown for what cannot be read', async () => {
    expect(await recordedMs(new Blob(['not a recording'], { type: 'audio/webm' }))).toBeNull();
  });
});
