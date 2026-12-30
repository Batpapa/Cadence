import { describe, expect, it } from 'vitest';
import { joinableWith, joinRecordings, largerThan } from './joinAudio';
import { openAudioInput } from './clipExtract';

// Small recordings written here with mediabunny itself; the Opus payloads are
// filler bytes, which nothing here decodes. Real files of every format, and
// what a decoder makes of the joins, were checked outside the repository.

/** A 60 ms Opus packet, three frames of 20 ms, numbered. */
function packet(n: number, stereo: boolean): Uint8Array {
  const out = new Uint8Array(62).map((_, i) => (n * 31 + i * 7) & 0xff);
  out[0] = stereo ? 0xff : 0xfb;
  out[1] = 0x03;
  return out;
}

function opusHead(channels: number): Uint8Array {
  return Uint8Array.from([...new TextEncoder().encode('OpusHead'), 1, channels, 0x38, 0x01, 0x80, 0xbb, 0, 0, 0, 0, 0]);
}

async function webm(times: number[], first: number, stereo = true): Promise<Blob> {
  const mb = await import('mediabunny');
  const output = new mb.Output({ format: new mb.WebMOutputFormat(), target: new mb.BufferTarget() });
  const source = new mb.EncodedAudioPacketSource('opus');
  output.addAudioTrack(source);
  await output.start();
  const channels = stereo ? 2 : 1;
  for (const [k, t] of times.entries()) {
    await source.add(new mb.EncodedPacket(packet(first + k, stereo), 'key', t, 0.06), k ? undefined : {
      decoderConfig: { codec: 'opus', numberOfChannels: channels, sampleRate: 48000, description: opusHead(channels) },
    });
  }
  await output.finalize();
  return new Blob([output.target.buffer!], { type: 'audio/webm' });
}

function wav(samples: number, sampleRate = 8000): Blob {
  const bytes = new Uint8Array(44 + samples * 2), v = new DataView(bytes.buffer);
  const text = (at: number, s: string) => bytes.set(new TextEncoder().encode(s), at);
  text(0, 'RIFF'); v.setUint32(4, 36 + samples * 2, true); text(8, 'WAVEfmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  text(36, 'data'); v.setUint32(40, samples * 2, true);
  return new Blob([bytes], { type: 'audio/wav' });
}

async function packetsOf(blob: Blob): Promise<Array<{ t: number; data: Uint8Array }>> {
  const mb = await import('mediabunny');
  const { input } = await openAudioInput(blob);
  const out = [];
  for await (const p of new mb.EncodedPacketSink((await input.getPrimaryAudioTrack())!).packets()) out.push({ t: p.timestamp, data: p.data });
  input.dispose();
  return out;
}

const every60 = (n: number) => Array.from({ length: n }, (_, k) => k * 0.06);

describe('joinRecordings', () => {
  it('puts each recording where the one before ends, its packets untouched', async () => {
    const seen: number[] = [];
    const { blob, starts, durationS } = await joinRecordings([
      { blob: await webm(every60(10), 0), durationS: 0.6 },
      { blob: await webm(every60(20), 100), durationS: 1.2 },
      { blob: await webm(every60(5), 200), durationS: 0.3 },
    ], r => seen.push(r));
    expect(starts.map(s => +s.toFixed(3))).toEqual([0, 0.6, 1.8]);
    expect(durationS).toBeCloseTo(2.1, 3);
    expect(blob.type).toBe('audio/webm');
    const packets = await packetsOf(blob);
    expect(packets).toHaveLength(35);
    expect(packets[10]!.t).toBeCloseTo(0.6, 2);
    expect(packets[10]!.data).toEqual(packet(100, true));
    expect(packets[34]!.data).toEqual(packet(204, true));
    expect(seen.at(-1)).toBe(1);
    expect(seen).toEqual([...seen].sort((a, b) => a - b));
  });

  it('takes mono and stereo together, as two of Cadence\'s own recordings can be', async () => {
    const { durationS } = await joinRecordings([
      { blob: await webm(every60(5), 0, false), durationS: 0.3 },
      { blob: await webm(every60(5), 50), durationS: 0.3 },
    ]);
    expect(durationS).toBeCloseTo(0.6, 3);
  });

  it('fills the holes of a recording first, so that what follows is on time', async () => {
    // Half a second missing after the fifth packet.
    const holed = every60(20).map((t, k) => (k < 5 ? t : t + 0.5));
    const { starts } = await joinRecordings([
      { blob: await webm(holed, 0), durationS: 1.7 },
      { blob: await webm(every60(5), 50), durationS: 0.3 },
    ]);
    expect(starts[1]).toBeGreaterThan(1.68);
    expect(starts[1]).toBeLessThan(1.75);
  });

  it('joins uncompressed ones too', async () => {
    const { starts, durationS } = await joinRecordings([{ blob: wav(8000), durationS: 1 }, { blob: wav(4000), durationS: 0.5 }]);
    expect(starts).toEqual([0, 1]);
    expect(durationS).toBeCloseTo(1.5, 5);
  });

  it('refuses recordings of two kinds', async () => {
    const refused = { why: 'format' };
    await expect(joinRecordings([{ blob: wav(8000), durationS: 1 }, { blob: await webm(every60(5), 0), durationS: 0.3 }])).rejects.toMatchObject(refused);
    await expect(joinRecordings([{ blob: wav(8000), durationS: 1 }, { blob: wav(8000, 16000), durationS: 0.5 }])).rejects.toMatchObject(refused);
  });

  it('refuses one that does not have all of its analysis', async () => {
    await expect(joinRecordings([{ blob: wav(8000), durationS: 1 }, { blob: wav(8000), durationS: 20, covers: s => s > 10 }])).rejects.toMatchObject({ why: 'short', index: 1 });
  });

  it('keeps an MP4 larger than the one it replaces', async () => {
    const mp4 = new Blob([new Uint8Array(100)], { type: 'audio/mp4' });
    expect(largerThan(mp4, 99)).toBe(mp4);
    const padded = largerThan(mp4, 150);
    expect(padded.size).toBeGreaterThan(150);
    expect(padded.type).toBe('audio/mp4');
    const box = new DataView(await padded.slice(100).arrayBuffer());
    expect(box.getUint32(0)).toBe(padded.size - 100);
    expect(await padded.slice(104, 108).text()).toBe('free');
  });

  it('says beforehand whether what is about to be recorded can be joined', async () => {
    expect(await joinableWith(await webm(every60(20), 0), await webm(every60(5), 0, false))).toBeCloseTo(1.2, 0);
    expect(await joinableWith(wav(8000), wav(400))).toBeCloseTo(1, 5);
    expect(await joinableWith(wav(8000), await webm(every60(5), 0))).toBeNull();
    expect(await joinableWith(wav(8000), wav(400, 16000))).toBeNull();
    expect(await joinableWith(new Blob(['nothing']), wav(400))).toBeNull();
  });

  it('stops when told to', async () => {
    const blob = wav(8000);
    await expect(joinRecordings([{ blob, durationS: 1 }, { blob, durationS: 1 }], () => { throw new Error('stopped'); })).rejects.toThrow('stopped');
  });
});
