import type { AudioCodec, EncodedPacket, Input, InputAudioTrack } from 'mediabunny';
import { containerOf, openAudioInput, type Container } from './clipExtract';
import { PagedBytes, PAGE, detectGaps, opusPacketSamples, paced, repairGaps } from './webmGapRepair';

// ── Several recordings joined end to end (2026-12-29) ────────────────────────
// What merging analyses keeps (mergeAnalyses.ts): one file, its packets copied
// as they are — nothing decoded, nothing re-encoded, as a clip is cut
// (clipExtract.ts). What passed between two recordings is not in it: it is a
// pause of the merged analysis, like the pauses of one recording, which leave
// nothing in the file either (Analysis.pauses).
//
// Measured outside the repository on three real WebM recordings: 0.2 s, and past
// the first 60 ms after a join (the decoder settling) the very samples each
// file gives alone, mono and stereo mixed included.

/** Why recordings cannot be joined: 'format' when they are not of one kind — a
 *  file holds one container, one codec, one sample rate — or of one that cannot
 *  be written here; 'short' when one, the `index`th, does not have
 *  all of its analysis; 'check' when the file made does not read back as it should. */
export class JoinError extends Error {
  constructor(readonly why: 'format' | 'short' | 'check', readonly index = 0) { super(`join_${why}`); }
}

/** One of them, and how long its analysis says it is. */
export interface Recording {
  blob: Blob;
  durationS: number;
  /** Whether a recording that long has all of its analysis. */
  covers?: (lengthS: number) => boolean;
}

interface JoinedAudio {
  blob: Blob;
  /** Where second 0 of each recording is in the file. */
  starts: number[];
  durationS: number;
}

/** The end of the file made may be this far from what was put in it. */
const END_TOLERANCE_S = 0.25;

/** `blob`, as large as `bytes` and one more: a recording replaced is told by
 *  its size, the newer the larger (companionAudio.ts), and an MP4 in pieces, as
 *  Safari records, loses more by being put in one than some seconds add. The
 *  rest is a "free" box, which every reader skips. */
export function largerThan(blob: Blob, bytes: number): Blob {
  if (blob.size > bytes || !blob.type.includes('mp4')) return blob;
  const box = new Uint8Array(bytes + 1 - blob.size + 8);
  new DataView(box.buffer).setUint32(0, box.length);
  box.set(new TextEncoder().encode('free'), 4);
  return new Blob([blob, box], { type: blob.type });
}

function sameBytes(a: AllowSharedBufferSource | undefined, b: AllowSharedBufferSource | undefined): boolean {
  const bytes = (d: AllowSharedBufferSource | undefined) => (!d ? new Uint8Array() : ArrayBuffer.isView(d) ? new Uint8Array(d.buffer, d.byteOffset, d.byteLength) : new Uint8Array(d));
  const x = bytes(a), y = bytes(b);
  return x.length === y.length && x.every((v, i) => v === y[i]);
}

/** `blob`, a WebM's holes filled first (webmGapRepair.ts): Chrome plays the
 *  packets of such a file back to back, and all that follows it in the joined
 *  one would sound early by what it misses. One that cannot be repaired is
 *  heard `packed`, everywhere here: so is it joined. */
async function whole({ blob, durationS }: Recording): Promise<{ blob: Blob; packed: boolean }> {
  const gaps = await detectGaps(blob).catch(() => null);
  if (!gaps?.hasGaps) return { blob, packed: false };
  const repaired = await repairGaps(blob, { maxEndS: durationS + 1 }).catch(() => null);
  return { blob: repaired?.blob ?? blob, packed: !repaired };
}

/** What must be the same in recordings joined in one file. */
interface Kind { container: Container; track: InputAudioTrack; codec: AudioCodec; config: AudioDecoderConfig }

async function kindOf(mb: typeof import('mediabunny'), input: Input): Promise<Kind> {
  const container = containerOf(mb, await input.getFormat().catch(() => { throw new JoinError('format'); }));
  const track = await input.getPrimaryAudioTrack();
  const codec = await track?.getCodec(), config = await track?.getDecoderConfig();
  if (!container || !track || !codec || !config) throw new JoinError('format');
  return { container, track, codec, config };
}

function sameKind(a: Kind, b: Kind): boolean {
  return a.container.mimeType === b.container.mimeType && a.codec === b.codec && a.config.sampleRate === b.config.sampleRate
    // An Opus packet says itself whether it is mono or stereo; for any other
    // codec, the one header of the file must be right for all of them.
    && (a.codec === 'opus' || (a.config.numberOfChannels === b.config.numberOfChannels && sameBytes(a.config.description, b.config.description)));
}

/** How long `recording` is, when what `sample` is a moment of can be joined to
 *  it; null when it cannot. */
export async function joinableWith(recording: Blob, sample: Blob): Promise<number | null> {
  const opened: Input[] = [];
  try {
    const { mb, input } = await openAudioInput(recording);
    opened.push(input);
    const kind = await kindOf(mb, input);
    const other = (await openAudioInput(sample)).input;
    opened.push(other);
    return sameKind(kind, await kindOf(mb, other)) ? await input.computeDuration() : null;
  } catch (e) {
    if (e instanceof JoinError) return null;
    throw e;
  } finally {
    for (const input of opened) input.dispose();
  }
}

/** `recordings`, in this order, as one file of the same kind. Throws JoinError,
 *  or whatever `onProgress` throws to stop it. */
export async function joinRecordings(recordings: readonly Recording[], onProgress?: (ratio: number) => void): Promise<JoinedAudio> {
  const opened: Array<Awaited<ReturnType<typeof openAudioInput>>['input']> = [];
  const mb = await import('mediabunny');
  try {
    const parts = [];
    for (const recording of recordings) {
      const { blob, packed } = await whole(recording);
      const { input } = await openAudioInput(blob);
      opened.push(input);
      parts.push({ ...await kindOf(mb, input), packed });
    }
    const [first] = parts;
    if (!first) throw new JoinError('format');
    const opus = first.codec === 'opus';
    if (!parts.every(p => sameKind(first, p))) throw new JoinError('format');
    // The header, then: the stereo one as soon as there is one.
    const decoderConfig = parts.reduce((a, p) => (p.config.numberOfChannels > a.config.numberOfChannels ? p : a)).config;

    const lengths: number[] = [];
    for (const input of opened) lengths.push(Math.max(0.001, await input.computeDuration()));
    // One heard packed is shorter, and nothing is missing of it.
    const short = parts.findIndex((p, i) => !p.packed && recordings[i]!.covers?.(lengths[i]!) === false);
    if (short >= 0) throw new JoinError('short', short);
    const total = lengths.reduce((a, b) => a + b, 0);

    const bytes = new PagedBytes();
    const target = new mb.StreamTarget(
      new WritableStream({ write: chunk => { bytes.write(chunk.data, chunk.position); } }),
      { chunked: true, chunkSize: PAGE },
    );
    const output = new mb.Output({ format: first.container.makeFormat(), target });
    const source = new mb.EncodedAudioPacketSource(first.codec);
    output.addAudioTrack(source);
    const starts: number[] = [];
    let cursor = 0;
    try {
      await output.start();
      let written = false;
      for (const [i, part] of parts.entries()) {
        const before = lengths.slice(0, i).reduce((a, b) => a + b, 0);
        const reached = (s: number) => onProgress?.(Math.min(1, (before + Math.max(0, s)) / total));
        reached(0);
        let base: number | null = null;
        for await (const p of paced(new mb.EncodedPacketSink(part.track), reached) as AsyncGenerator<EncodedPacket>) {
          // Second 0 right where the previous one ends — or as much later as its
          // first packet starts before it (an MP4's encoder delay).
          base ??= cursor + Math.max(0, -p.timestamp);
          const at = part.packed ? cursor : Math.max(cursor, base + p.timestamp);
          // A WebM gives a packet the distance to the next one, and none to its last.
          const length = (opus && opusPacketSamples(p.data) / 48_000) || p.duration;
          await source.add(new mb.EncodedPacket(p.data, p.type, at, length), written ? undefined : { decoderConfig });
          written = true;
          cursor = at + length;
        }
        if (base === null) throw new JoinError('format');   // nothing in it
        starts.push(base);
      }
      await output.finalize();
    } catch (e) {
      if (output.state !== 'finalized' && output.state !== 'canceled') await output.cancel().catch(() => {});
      throw e;
    }

    const blob = bytes.toBlob(first.container.mimeType);
    const { input } = await openAudioInput(blob);
    try {
      if (!(Math.abs(await input.computeDuration() - cursor) < END_TOLERANCE_S)) throw new JoinError('check');
    } finally {
      input.dispose();
    }
    onProgress?.(1);
    return { blob, starts, durationS: cursor };
  } finally {
    for (const input of opened) input.dispose();
  }
}
