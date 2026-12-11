// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';

// The player loads its time-stretcher as text (a webpack alias): none here.
vi.mock('../../components/audioPlayer', () => ({ AudioPlayer: () => null, stopCurrentAudio: () => {} }));

import { alignedVerdict, scaleOf, type FollowTarget } from './ScoreFollowView';
import type { SessionFollow } from '../scoreFollowClient';
import { ALIGNMENT_SCALE, CARD_SCALE } from '../../components/followColour';
import { CARD_MATCH_GOOD, CARD_MATCH_USABLE, MATCH_USABLE } from '../scoreFollow';

/** An alignment of `match`, one whole pass of a 32-quaver score at 120 bpm
 *  over 8 s: covered in full for either target. */
function follow(match: number): SessionFollow {
  return {
    times: [0], indices: [0], end: 8, bpm: 120, transpose: 0, perFrame: 0, match,
    hits: [], counted: [], quavers: 32, from: 0, seconds: 8,
  } as unknown as SessionFollow;
}

const RECORDING: FollowTarget = { kind: 'recording' };
const PASSAGE: FollowTarget = { kind: 'passage', start: 0, end: 8 };

describe('alignedVerdict', () => {
  it('judges and colours a card recording on its own lines', () => {
    expect(scaleOf(RECORDING)).toBe(CARD_SCALE);
    expect(scaleOf(PASSAGE)).toBe(ALIGNMENT_SCALE);
  });

  it('follows a card recording from its own line, and says so on its scale', () => {
    const v = alignedVerdict(follow(CARD_MATCH_USABLE), RECORDING);
    expect(v.kind).toBe('aligned');
    expect(v.kind !== 'aligning' && v.scale).toBe(CARD_SCALE);
    // The same share on a detection's passage: refused, on the alignment's scale.
    const p = alignedVerdict(follow(CARD_MATCH_USABLE), PASSAGE);
    expect(p.kind).toBe('none');
    expect(p.kind !== 'aligning' && p.scale).toBe(ALIGNMENT_SCALE);
    expect(CARD_MATCH_USABLE).toBeLessThan(MATCH_USABLE);
  });

  it('calls a card recording good from its own good line', () => {
    const good = alignedVerdict(follow(CARD_MATCH_GOOD), RECORDING);
    const fair = alignedVerdict(follow(CARD_MATCH_GOOD - 0.01), RECORDING);
    expect(good.kind).toBe('aligned');
    expect(fair.kind).toBe('aligned');
    expect(good.title).not.toBe(fair.title);
  });
});
