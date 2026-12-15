import type { AudioCodec, EncodedPacket, InputAudioTrack, OutputFormat } from 'mediabunny';
import { opusPacketSamples } from './webmGapRepair';

// ── Decoding where the worker cannot: the page's decodeAudioData (2026-12-15) ─
// The follow worker (recognition/scoreFollowWorker.ts) decodes through
// mediabunny's AudioSampleSink, which needs WebCodecs' AudioDecoder. Safari
// has it since 26 only, Firefox for Android not at all (MDN's compatibility
// data): a tester's Safari 18.6 got 'no_audio' on every recording, AAC
// included — no transcription, no bounds, no card sync, no tempo. Web Audio's
// decodeAudioData is everywhere, but not in a worker (no AudioContext there):
// so the worker reads the stretch's packets itself (no decoder needed for
// that), copies them into small files, and the page decodes each
// (scoreFollowClient.ts, decodeOnPage). Only when the track cannot be decoded
// in the worker: everywhere else nothing of this runs.
//
// A file of a stretch at a time, never the whole recording: CHUNK_S of sound
// each, the memory of a few of them at most. Each file starts PREROLL_S early,
// so that the decoder is past its first frames — the state an Opus or AAC
// decoder builds up — when the stretch wanted begins; what the preroll gave is
// then cut away. Cut from the END: the decoded file is aligned on its last
// sample, which every decoder gives (the first ones are what they disagree
// on: an Opus pre-skip dropped or not, an AAC priming, an MP3's delay).
//
// The packets are laid end to end in the file, their own lengths apart: a
// recording's timestamp holes (webmGapRepair.ts) are not in it, so no decoder
// fills them with silence of its own — the stretch comes out end to end, as
// the worker's decoder gives it (and the caller's withLostSound puts the
// silence back when asked). An Opus packet's length is read off its own
// header (a WebM block's duration is the gap to the next one, hole
// included); an AAC or MP3 packet's is a frame (FRAME_UNIT).
//
// Measured (2026-12-15, a diagnostic page since removed — src/diagnostic/ in
// the history — forced in Chrome, Firefox and Safari 27 where both paths
// exist; files of one second, joins on purpose): against the worker's own
// decoder on the same stretch, the same first sample, the same length, and
// the same samples past 200 ms (0.0001 Opus, 0.0000 AAC) — before that it is
// the worker's decoder that differs, started cold on its first packet where
// this has its preroll; against the whole file decoded at once, 0.0002 at
// most across every join. In Safari 18.6 for real (the tester's Mac, no
// AudioDecoder): the same, though its AAC decoder drops a 2112-sample
// priming from each file, which the cut from the end takes up.

/** Sound decoded per file, seconds. */
const CHUNK_S = 30;
/** Sound decoded before each stretch and cut away, seconds: Opus wants 80 ms
 *  of it after a jump (RFC 7845 §4.6), AAC a frame or two. */
const PREROLL_S = 0.2;

/** `file` decoded, mono, at `rate` when the browser can — by the page. */
export type PageDecode = (file: Blob, rate: number) => Promise<{ pcm: Float32Array; rate: number }>;

/** A stretch decoded: mono samples from `timestamp` (seconds of the recording). */
export interface MonoChunk { pcm: Float32Array; rate: number; timestamp: number }

/** The stretch could not be decoded this way either. */
export class PageDecodeFailed extends Error {}

type Mediabunny = typeof import('mediabunny');

/** The file a codec's packets go into for decodeAudioData: one every browser
 *  that decodes the codec at all reads it in. Opus in a WebM — never an MP4,
 *  which Safari 18.6 does not decode (the diagnostic page, 2026-12-13). */
function fileFor(mb: Mediabunny, codec: AudioCodec): { format: OutputFormat; mime: string } | null {
  if (codec === 'opus') return { format: new mb.WebMOutputFormat(), mime: 'audio/webm' };
  if (codec === 'aac') return { format: new mb.Mp4OutputFormat(), mime: 'audio/mp4' };
  if (codec === 'mp3') return { format: new mb.Mp3OutputFormat(), mime: 'audio/mpeg' };
  if (codec === 'flac') return { format: new mb.FlacOutputFormat(), mime: 'audio/flac' };
  if (codec === 'vorbis') return { format: new mb.OggOutputFormat(), mime: 'audio/ogg' };
  if (codec.startsWith('pcm-')) return { format: new mb.WavOutputFormat(), mime: 'audio/wav' };
  return null;
}

/** What a packet of these codecs decodes to is a whole number of these
 *  samples, whatever its container says (AAC 1024, HE-AAC 2048; MP3 1152, or
 *  576 at the lower rates). A container's durations need not add up: ffmpeg's
 *  AAC of a MediaRecorder WebM gives its packets 928 to 1120 (the diagnostic's
 *  control file, 2026-12-15), and a stretch cut by them came out tens of
 *  samples off, a different number each — measured in Chrome, forced. */
const FRAME_UNIT: Partial<Record<AudioCodec, number>> = { aac: 1024, mp3: 576 };

/** The last packets of `list` holding `seconds` of sound, or all of them. */
function tail(list: EncodedPacket[], length: (p: EncodedPacket) => number, seconds: number): EncodedPacket[] {
  let sum = 0;
  let k = list.length;
  while (k > 0 && sum < seconds) sum += length(list[--k]!);
  return list.slice(k);
}

/** [from, to) of `track` decoded by `decode`, a stretch at a time: the packet
 *  holding `from` on, as the worker's own decoder gives it. Throws
 *  PageDecodeFailed when it cannot be. */
export async function* pageDecodedChunks(
  mb: Mediabunny, track: InputAudioTrack, from: number, to: number, decode: PageDecode,
  { chunkS = CHUNK_S, prerollS = PREROLL_S }: { chunkS?: number; prerollS?: number } = {},
): AsyncGenerator<MonoChunk> {
  const codec = await track.getCodec();
  const config = await track.getDecoderConfig();
  const file = codec && fileFor(mb, codec);
  if (!codec || !config || !file) throw new PageDecodeFailed(`no file for ${codec ?? 'an unknown codec'}`);
  const length = codec === 'opus'
    ? (p: EncodedPacket) => (opusPacketSamples(p.data) || Math.round(p.duration * 48000)) / 48000
    : (p: EncodedPacket) => p.duration;

  const one = async (pre: EncodedPacket[], body: EncodedPacket[]): Promise<MonoChunk> => {
    const target = new mb.BufferTarget();
    const output = new mb.Output({ format: fileFor(mb, codec)!.format, target });
    const source = new mb.EncodedAudioPacketSource(codec);
    output.addAudioTrack(source);
    await output.start();
    const all = [...pre, ...body];
    const unit = FRAME_UNIT[codec];
    // A frame's codec: every packet written a frame long, the frame the
    // container's lengths come nearest to — what the file says then is what
    // it holds, and Chrome, which goes by it, cut its AAC 24 samples off
    // where it did not (the diagnostic, forced, 2026-12-15).
    const frameS = unit
      ? Math.max(1, Math.round((all.reduce((s, p) => s + length(p), 0) / all.length) * track.sampleRate / unit)) * unit / track.sampleRate
      : 0;
    let at = 0;
    let first = true;
    for (const p of all) {
      const d = frameS || length(p);
      await source.add(p.clone({ timestamp: at, duration: d }), first ? { decoderConfig: config } : undefined);
      first = false;
      at += d;
    }
    await output.finalize();
    if (!target.buffer) throw new PageDecodeFailed('nothing written');
    let decoded: { pcm: Float32Array; rate: number };
    try {
      decoded = await decode(new Blob([target.buffer], { type: file.mime }), track.sampleRate);
    } catch (e) {
      throw new PageDecodeFailed(e instanceof Error ? e.message : String(e));
    }
    let want: number;
    if (unit) {
      // One frame a packet, its size read off what the decoder gave: a
      // priming dropped or not (2112 samples at most) rounds away over the
      // file's packets. Counted at the recording's rate, which the page may
      // have resampled from.
      const scale = track.sampleRate / decoded.rate;
      const frame = Math.max(1, Math.round((decoded.pcm.length * scale) / (pre.length + body.length) / unit)) * unit;
      want = Math.round((body.length * frame) / scale);
    } else {
      want = Math.round(body.reduce((s, p) => s + length(p), 0) * decoded.rate);
    }
    const start = Math.max(0, decoded.pcm.length - want);
    return { pcm: decoded.pcm.subarray(start), rate: decoded.rate, timestamp: body[0]!.timestamp };
  };

  const sink = new mb.EncodedPacketSink(track);
  let p = (await sink.getPacket(Math.max(0, from - prerollS))) ?? (await sink.getFirstPacket());
  let held: EncodedPacket[] = [];
  let body: EncodedPacket[] = [];
  let bodyS = 0;
  for (; p && p.timestamp < to; p = await sink.getNextPacket(p)) {
    if (p.timestamp + length(p) <= from) {
      held = tail([...held, p], length, prerollS);
      continue;
    }
    body.push(p);
    bodyS += length(p);
    if (bodyS >= chunkS) {
      yield await one(held, body);
      held = tail(body, length, prerollS);
      body = [];
      bodyS = 0;
    }
  }
  if (body.length) yield await one(held, body);
}
