import type { Analysis } from './model';

// The pauses of a recording, as the decoder (recognition/pauseSplit.ts) and the
// sets (timelineModel.ts) read them.

/** A pause: where, in seconds of the recording, and how long it lasted. */
export interface RecordingPause { at: number; lengthS: number }

/** The pauses of an analysis whose length is known. */
export function knownPauses(a: Pick<Analysis, 'pauses' | 'pauseDurations'>): RecordingPause[] {
  return (a.pauses ?? []).flatMap((at, i) => {
    const lengthS = a.pauseDurations?.[i];
    return typeof lengthS === 'number' && lengthS > 0 ? [{ at, lengthS }] : [];
  });
}
