import { expect, it } from 'vitest';
import { sessionKeyOf } from './settings';

it('reads the key however ABC lets it be written', () => {
  const keyOf = (k: string) => sessionKeyOf(`X: 1\n${k}\nGAB`);
  expect(['K: Gmaj', 'K:Amin', 'K: Ador', 'K: Dmix', 'K: F#min', 'K: Bbmaj'].map(keyOf))
    .toEqual(['Gmajor', 'Aminor', 'Adorian', 'Dmixolydian', 'F#minor', 'Bbmajor']);
  expect(['K: G', 'K:Em', 'K: E minor', 'K: D major', 'K: D Mixolydian', 'K:DMix', 'K: Bbm', 'K: C lydian', 'K: A aeolian'].map(keyOf))
    .toEqual(['Gmajor', 'Eminor', 'Eminor', 'Dmajor', 'Dmixolydian', 'Dmixolydian', 'Bbminor', 'Clydian', 'Aminor']);
  expect(['K: G clef=treble', 'K: Em clef=bass', 'K: G % the key'].map(keyOf)).toEqual(['Gmajor', 'Eminor', 'Gmajor']);
  expect(['K:', 'K: none', 'K: HP', 'K: D exp ^f', 'K: Gwhat'].map(keyOf)).toEqual([null, null, null, null, null]);
  expect(sessionKeyOf('X: 1\nGAB')).toBeNull();
});
