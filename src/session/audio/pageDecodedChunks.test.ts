import { describe, expect, it } from 'vitest';
import { pageDecodedChunks, PageDecodeFailed, type PageDecode } from './pageDecodedChunks';
import { openAudioInput } from './clipExtract';

// A WebM in MediaRecorder's shape (webmGapRepair.test.ts's, cut down): 60 ms
// Opus packets, mono, each NUMBERED in its payload. Nothing decodes Opus here:
// the "decoder" below reads the numbers back, a packet's length of samples
// each, and drops or adds samples at the start as real decoders do (an Opus
// pre-skip, an MP3's delay). What comes out of pageDecodedChunks must then be
// the wanted packets' numbers end to end, whatever the chunks and the preroll.

const UNKNOWN = [0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff];
function size(n: number): number[] {
  if (n < 0x7f) return [0x80 | n];
  if (n < 0x3fff) return [0x40 | (n >> 8), n & 0xff];
  return [0x10, (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
}
const el = (id: number[], data: number[]) => [...id, ...size(data.length), ...data];
const uint = (n: number) => { const out: number[] = []; do { out.unshift(n & 0xff); n = Math.floor(n / 256); } while (n > 0); return out; };
const str = (s: string) => Array.from(new TextEncoder().encode(s));

/** A 60 ms packet (CELT fullband, mono, three 20 ms frames) carrying `n`. */
const packet = (n: number) => [0xfb, 0x03, n & 0xff, n >> 8, 0, 0];
const OPUS_HEAD = [...str('OpusHead'), 1, 1, 0x38, 0x01, 0x80, 0xbb, 0, 0, 0, 0, 0];

/** Packet k at times[k] ms. */
function webm(times: number[]): Blob {
  const bytes: number[] = [
    ...el([0x1a, 0x45, 0xdf, 0xa3], [...el([0x42, 0x82], str('webm')), ...el([0x42, 0x87], [4]), ...el([0x42, 0x85], [2])]),
    0x18, 0x53, 0x80, 0x67, ...UNKNOWN,
    ...el([0x15, 0x49, 0xa9, 0x66], el([0x2a, 0xd7, 0xb1], uint(1_000_000))),
    ...el([0x16, 0x54, 0xae, 0x6b], el([0xae], [
      ...el([0xd7], [1]), ...el([0x73, 0xc5], [1]), ...el([0x83], [2]),
      ...el([0x86], str('A_OPUS')), ...el([0x63, 0xa2], OPUS_HEAD),
      ...el([0xe1], [...el([0xb5], [0x47, 0x3b, 0x80, 0x00]), ...el([0x9f], [1])]),
    ])),
  ];
  let clusterMs = -Infinity;
  times.forEach((ms, k) => {
    if (ms - clusterMs > 5000) {
      clusterMs = ms;
      bytes.push(0x1f, 0x43, 0xb6, 0x75, ...UNKNOWN, ...el([0xe7], uint(ms)));
    }
    const rel = ms - clusterMs;
    bytes.push(...el([0xa3], [0x81, (rel >> 8) & 0xff, rel & 0xff, 0x80, ...packet(k)]));
  });
  return new Blob([Uint8Array.from(bytes)], { type: 'audio/webm' });
}

const SAMPLES = 2880;

/** The numbers of a file's packets, SAMPLES each, `shift` samples dropped at
 *  the start (or that many zeros added when negative). */
function numbering(shift: number): PageDecode {
  return async (file) => {
    const { mb, input } = await openAudioInput(file);
    try {
      const track = (await input.getPrimaryAudioTrack())!;
      const sink = new mb.EncodedPacketSink(track);
      const out: number[] = [];
      let last = -Infinity;
      for (let p = await sink.getFirstPacket(); p; p = await sink.getNextPacket(p)) {
        // laid end to end in the file: no hole, whatever the recording had
        expect(p.timestamp).toBeGreaterThan(last);
        last = p.timestamp;
        const n = p.data[2]! | (p.data[3]! << 8);
        for (let i = 0; i < SAMPLES; i++) out.push(n);
      }
      const pcm = shift >= 0 ? out.slice(shift) : [...new Array<number>(-shift).fill(0), ...out];
      return { pcm: Float32Array.from(pcm), rate: 48000 };
    } finally {
      input.dispose();
    }
  };
}

/** An MP4 of numbered AAC packets (AAC-LC, 48 kHz, mono) at `times` seconds. */
async function aacFile(times: number[]): Promise<Blob> {
  const mb = await import('mediabunny');
  const target = new mb.BufferTarget();
  const output = new mb.Output({ format: new mb.Mp4OutputFormat(), target });
  const source = new mb.EncodedAudioPacketSource('aac');
  output.addAudioTrack(source);
  await output.start();
  const config = { codec: 'mp4a.40.2', sampleRate: 48000, numberOfChannels: 1, description: Uint8Array.from([0x11, 0x88]) };
  for (let k = 0; k < times.length; k++) {
    const next = times[k + 1] ?? times[k]! + 1024 / 48000;
    const packet = new mb.EncodedPacket(Uint8Array.from([k & 0xff, k >> 8, 1, 2]), 'key', times[k]!, next - times[k]!);
    await source.add(packet, k === 0 ? { decoderConfig: config } : undefined);
  }
  await output.finalize();
  return new Blob([target.buffer!], { type: 'audio/mp4' });
}

/** An AAC decoder: 1024 samples a packet, carrying its number, `priming`
 *  of them dropped at the start. */
function framesOf1024(priming: number): PageDecode {
  return async (file) => {
    const { mb, input } = await openAudioInput(file);
    try {
      const sink = new mb.EncodedPacketSink((await input.getPrimaryAudioTrack())!);
      const out: number[] = [];
      for (let p = await sink.getFirstPacket(); p; p = await sink.getNextPacket(p)) {
        const n = p.data[0]! | (p.data[1]! << 8);
        for (let i = 0; i < 1024; i++) out.push(n);
      }
      return { pcm: Float32Array.from(out.slice(priming)), rate: 48000 };
    } finally {
      input.dispose();
    }
  };
}

async function decodeAll(blob: Blob, from: number, to: number, decode: PageDecode, chunkS = 1) {
  const { mb, input } = await openAudioInput(blob);
  try {
    const track = (await input.getPrimaryAudioTrack())!;
    const parts: number[] = [];
    let first: number | null = null;
    let chunks = 0;
    for await (const c of pageDecodedChunks(mb, track, from, to, decode, { chunkS })) {
      first ??= c.timestamp;
      parts.push(...c.pcm);
      chunks++;
    }
    return { pcm: parts, first, chunks };
  } finally {
    input.dispose();
  }
}

/** What the wanted packets k0..k1-1 give, end to end. */
const expected = (k0: number, k1: number) => Array.from({ length: (k1 - k0) * SAMPLES }, (_, i) => k0 + Math.floor(i / SAMPLES));

const steady = Array.from({ length: 120 }, (_, k) => k * 60);

describe('pageDecodedChunks', () => {
  it('gives the stretch from the packet holding `from`, chunk after chunk, whatever the decoder drops at the start', async () => {
    for (const shift of [0, 312, -500]) {
      // 1.03 s is inside packet 17 (1.02-1.08); packet 83 starts at 4.98, the last before 5 s
      const { pcm, first, chunks } = await decodeAll(webm(steady), 1.03, 5, numbering(shift));
      expect(first).toBeCloseTo(1.02, 6);
      expect(chunks).toBe(4);
      expect(pcm).toEqual(expected(17, 84));
    }
  });

  it('lays a recording with holes end to end, as the worker decoder does', async () => {
    // 300 ms missing after packet 29, 120 ms after packet 59
    const holes = steady.map((ms, k) => ms + (k >= 30 ? 300 : 0) + (k >= 60 ? 120 : 0));
    const { pcm, first } = await decodeAll(webm(holes), 1.5, 4.5, numbering(312));
    // 1.5 s is packet 25's start; packet 68 starts at 4.08 + 0.42 = 4.5 s, excluded
    expect(first).toBeCloseTo(1.5, 6);
    const last = holes.findIndex(ms => ms >= 4500);
    expect(pcm).toEqual(expected(25, last));
  });

  it('starts at the first packet when there is nothing before it to warm up on', async () => {
    const { pcm, first } = await decodeAll(webm(steady), 0, 2, numbering(0));
    expect(first).toBe(0);
    expect(pcm).toEqual(expected(0, 34));
  });

  it('counts an AAC packet as one frame, whatever its container says it lasts', async () => {
    // ffmpeg's AAC of a MediaRecorder WebM said 928 to 1120 samples a packet
    // (2026-12-15); every one decodes to 1024
    const said = [1024, 976, 1072, 1024, 928, 1120];
    const times: number[] = [];
    let t = 0;
    for (let k = 0; k < 150; k++) { times.push(t); t += said[k % said.length]! / 48000; }
    const blob = await aacFile(times);
    for (const priming of [0, 1024, 2112]) {
      const { pcm, first } = await decodeAll(blob, 1.03, 2.9, framesOf1024(priming));
      const k0 = times.findIndex((s, k) => s + (said[k % said.length]! / 48000) > 1.03);
      const k1 = times.findIndex(s => s >= 2.9);
      expect(first).toBeCloseTo(times[k0]!, 9);
      expect(pcm).toEqual(Array.from({ length: (k1 - k0) * 1024 }, (_, i) => k0 + Math.floor(i / 1024)));
    }
  });

  it('says so when the page cannot decode', async () => {
    const failing: PageDecode = () => Promise.reject(new Error('EncodingError'));
    await expect(decodeAll(webm(steady), 0, 2, failing)).rejects.toBeInstanceOf(PageDecodeFailed);
  });
});
