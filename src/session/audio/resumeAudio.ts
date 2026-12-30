import { extractClip } from './clipExtract';
import { joinableWith } from './joinAudio';
import { goesPast } from '../mergeAnalyses';
import type { Analysis } from '../model';

/** Why an analysis cannot be taken up again here: its recording is not of the
 *  kind this device makes (one file holds one kind), is not here any more, or
 *  does not have all of the analysis: another device went on with it, and what
 *  it recorded has not come yet. */
export class ResumeRefused extends Error {
  constructor(readonly why: 'format' | 'gone' | 'short') { super(`resume_${why}`); this.name = 'ResumeRefused'; }
}

/** How long `recording` is — that of `analysis` —, `sample` — a moment of what is about to be
 *  recorded — being such as can be joined to it. Refused otherwise, before
 *  anything is recorded. */
export async function recordingToResume(recording: Blob, analysis: Analysis, sample: Blob): Promise<number> {
  const lengthS = await joinableWith(recording, sample);
  if (lengthS === null) throw new ResumeRefused('format');
  if (goesPast(analysis, lengthS)) throw new ResumeRefused('short');
  return lengthS;
}

/** `recording` from `from` to its end, mono at `rate`: what the recognition
 *  hears again. Decoded by the page, in one piece — some minutes at most. */
export async function decodedEnd(recording: Blob, from: number, durationS: number, rate: number): Promise<Float32Array<ArrayBuffer>> {
  const { blob } = await extractClip(recording, from, durationS, 0);
  const decoded = await new OfflineAudioContext(1, 1, rate).decodeAudioData(await blob.arrayBuffer());
  const mono = decoded.getChannelData(0).slice();
  for (let c = 1; c < decoded.numberOfChannels; c++) {
    const plane = decoded.getChannelData(c);
    for (let i = 0; i < mono.length; i++) mono[i]! += plane[i]!;
  }
  if (decoded.numberOfChannels > 1) for (let i = 0; i < mono.length; i++) mono[i]! /= decoded.numberOfChannels;
  return mono;
}
