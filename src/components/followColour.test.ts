import { describe, it, expect } from 'vitest';
import { qualityColour, ALIGNMENT_SCALE, CARD_SCALE, LIVE_SCALE } from './followColour';
import {
  MATCH_GOOD, MATCH_USABLE, CARD_MATCH_GOOD, CARD_MATCH_USABLE, LIVE_MATCH_GOOD, LIVE_MATCH_USABLE,
} from '../session/scoreFollow';

const RED = 'var(--color-danger)';
const GREEN = 'var(--color-success)';

describe('qualityColour', () => {
  it('reads each scale off its own lines', () => {
    expect(ALIGNMENT_SCALE).toEqual({ good: MATCH_GOOD, usable: MATCH_USABLE });
    expect(LIVE_SCALE).toEqual({ good: LIVE_MATCH_GOOD, usable: LIVE_MATCH_USABLE });
    expect(CARD_SCALE).toEqual({ good: CARD_MATCH_GOOD, usable: CARD_MATCH_USABLE });
    expect(CARD_MATCH_USABLE).toBeLessThan(CARD_MATCH_GOOD);
    expect(CARD_MATCH_GOOD).toBeLessThanOrEqual(MATCH_GOOD);
  });

  it('keeps an alignment on its own scale by default', () => {
    expect(qualityColour(MATCH_GOOD)).toBe(GREEN);
    expect(qualityColour(MATCH_USABLE - 0.1)).toBe(RED);
    expect(qualityColour(MATCH_USABLE)).toMatch(/^color-mix/);
    expect(qualityColour(0.7, ALIGNMENT_SCALE)).toBe(qualityColour(0.7));
  });

  it('colours a card recording accepted at its own line, not red', () => {
    // 2026-12-08: followed from CARD_MATCH_USABLE on, it showed red on the
    // alignment scale (red up to 0.70) though it was accepted.
    expect(qualityColour(CARD_MATCH_USABLE)).toBe(RED);
    expect(qualityColour(CARD_MATCH_USABLE, CARD_SCALE)).toMatch(/^color-mix/);
    expect(qualityColour(CARD_MATCH_USABLE, CARD_SCALE)).toContain('var(--color-warn)');
  });

  it('turns a card recording green at its own good line', () => {
    expect(qualityColour(CARD_MATCH_GOOD, CARD_SCALE)).toBe(GREEN);
    expect(qualityColour(CARD_MATCH_GOOD - 0.04, CARD_SCALE)).not.toBe(GREEN);
    expect(qualityColour(CARD_MATCH_USABLE - 0.1, CARD_SCALE)).toBe(RED);
  });
});
