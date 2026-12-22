import { describe, it, expect } from 'vitest';
import type { Detection } from '../../model';
import { effectOf, playingEffect } from './tuneEffects';

const det = (tuneId: string, end: number | null, title?: string) => ({ tuneId, end, title }) as Detection;

describe('effectOf', () => {
  it('knows the tunes by their TheSession id', () => {
    expect(effectOf(det('thesession:11656', null))).toBe('snow');
    expect(effectOf(det('thesession:440', null))).toBe('snow');
    expect(effectOf(det('thesession:10', null))).toBe('butterfly');
    expect(effectOf(det('thesession:441', null))).toBe('liner');
    expect(effectOf(det('thesession:55', null, 'Kesh, The'))).toBeNull();
  });

  it('knows a card of the user\'s own by its name', () => {
    expect(effectOf(det('card:abc', null, 'Butterfly, The'))).toBe('butterfly');
    expect(effectOf(det('card:abc', null, 'The Butterfly'))).toBe('butterfly');
    expect(effectOf(det('card:abc', null, 'Jingle Bells'))).toBe('snow');
    expect(effectOf(det('card:abc', null, 'John Ryan\'s Polka'))).toBe('liner');
    // Not any title that contains the word.
    expect(effectOf(det('card:abc', null, 'Butterfly Tree, The'))).toBeNull();
  });
});

describe('playingEffect', () => {
  it('follows the open detection only', () => {
    expect(playingEffect([det('thesession:10', 30), det('thesession:55', null)])).toBeNull();
    expect(playingEffect([det('thesession:55', 30), det('thesession:440', null)])).toBe('snow');
  });
});
