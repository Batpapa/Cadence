import { describe, it, expect } from 'vitest';
import { resolveCardRef, findBacklinks, findSetsContaining, cardsPlayingInSets, tagsWithTunes, setsMatchTuneTags, SETS_MATCH_TUNE_TAGS_BY_DEFAULT } from './cardRefService';
import type { Card, CardReferenceAttachment } from '../types';

function card(id: string, over: Partial<Card> = {}): Card {
  return {
    id, guid: `guid-${id}`, name: id, defaultImportance: 1, tags: [],
    content: { notes: '', attachments: [] },
    ...over,
  };
}
function ref(over: Partial<CardReferenceAttachment> = {}): CardReferenceAttachment {
  return { type: 'card', id: 'x', guid: 'guid-x', title: 'x', ...over };
}
const lib = (...cs: Card[]): Record<string, Card> => Object.fromEntries(cs.map(c => [c.id, c]));
const withRefs = (id: string, refs: CardReferenceAttachment[], over: Partial<Card> = {}) =>
  card(id, { ...over, content: { notes: '', attachments: refs } });

describe('resolveCardRef', () => {
  it('prefers the local id', () => {
    const cards = lib(card('a'), card('b'));
    expect(resolveCardRef(ref({ id: 'a', guid: 'guid-b' }), cards)?.id).toBe('a');
  });

  it('no longer looks a card up by its guid (2026-12-08, cardGuid.ts)', () => {
    const cards = lib(card('b'));
    expect(resolveCardRef(ref({ id: 'vanished', guid: 'guid-b' }), cards)).toBeNull();
  });

  it('falls back to the external id', () => {
    const cards = lib(card('b', { externalId: 'thesession:42' }));
    expect(resolveCardRef(ref({ id: 'vanished', guid: 'also-gone', externalId: 'thesession:42' }), cards)?.id).toBe('b');
  });

  it('returns null when nothing matches', () => {
    expect(resolveCardRef(ref({ id: 'nope', guid: 'nope' }), lib(card('a')))).toBeNull();
  });
});

describe('findBacklinks', () => {
  it('finds the cards whose reference resolves here', () => {
    const target = card('t');
    const cards = lib(target, withRefs('a', [ref({ id: 't', guid: 'guid-t' })]), card('b'));
    expect(findBacklinks('t', cards).map(c => c.id)).toEqual(['a']);
  });

  it('FOLLOWS RESOLUTION ORDER: a reference whose id wins is not a backlink of the card its guid happens to match', () => {
    // The reference sits on 'src', its id points at 'a', its guid at 'b'.
    // Clicking it opens 'a' — so only 'a' may list it, never 'b'.
    const cards = lib(
      card('a'), card('b'),
      withRefs('src', [ref({ id: 'a', guid: 'guid-b' })]),
    );
    expect(findBacklinks('a', cards).map(c => c.id)).toEqual(['src']);
    expect(findBacklinks('b', cards)).toEqual([]);
  });

  it('lists a card once even when it references the target several times', () => {
    const cards = lib(
      card('t'),
      withRefs('a', [ref({ id: 't', guid: 'guid-t' }), ref({ id: 't', guid: 'guid-t', title: 'again' })]),
    );
    expect(findBacklinks('t', cards).map(c => c.id)).toEqual(['a']);
  });

  it('excludes a card that references itself', () => {
    const cards = lib(withRefs('t', [ref({ id: 't', guid: 'guid-t' })]));
    expect(findBacklinks('t', cards)).toEqual([]);
  });

  it('ignores references that resolve to nothing', () => {
    const cards = lib(card('t'), withRefs('a', [ref({ id: 'gone', guid: 'gone-too' })]));
    expect(findBacklinks('t', cards)).toEqual([]);
  });

  it('ignores attachments that are not card references', () => {
    const cards = lib(
      card('t'),
      withRefs('a', [{ type: 'file', id: 'f1', name: 'tune.abc' } as never]),
    );
    expect(findBacklinks('t', cards)).toEqual([]);
  });

  it('counts a reference resolved through the external id fallback', () => {
    const cards = lib(card('t', { externalId: 'thesession:9' }), withRefs('a', [ref({ id: 'stale-id', externalId: 'thesession:9' })]));
    expect(findBacklinks('t', cards).map(c => c.id)).toEqual(['a']);
  });

  it('sorts by name so the list is stable', () => {
    const r = [ref({ id: 't', guid: 'guid-t' })];
    const cards = lib(
      card('t'),
      withRefs('c1', r, { name: 'Zulu' }),
      withRefs('c2', r, { name: 'Alpha' }),
      withRefs('c3', r, { name: 'Mike' }),
    );
    expect(findBacklinks('t', cards).map(c => c.name)).toEqual(['Alpha', 'Mike', 'Zulu']);
  });

  it('returns nothing for a card nobody references', () => {
    expect(findBacklinks('t', lib(card('t'), card('a')))).toEqual([]);
  });
});

describe('findSetsContaining', () => {
  const tuneset = (id: string, refs: CardReferenceAttachment[], over: Partial<Card> = {}) =>
    card(id, { ...over, type: 'tuneset', tunes: refs });

  it('finds the sets whose tune list resolves here', () => {
    const cards = lib(card('t'), tuneset('s', [ref({ id: 't', guid: 'guid-t' })]), card('b'));
    expect(findSetsContaining('t', cards).map(c => c.id)).toEqual(['s']);
  });

  it('IGNORES a tunes list on a card that is not typed as a set', () => {
    // `type` decides, not the presence of the list — otherwise a card demoted
    // back to an ordinary one would keep claiming membership.
    const cards = lib(card('t'), card('s', { tunes: [ref({ id: 't', guid: 'guid-t' })] }));
    expect(findSetsContaining('t', cards)).toEqual([]);
  });

  it('is DISJOINT from findBacklinks — the two sections never show the same card', () => {
    const r = ref({ id: 't', guid: 'guid-t' });
    const cards = lib(
      card('t'),
      tuneset('s', [r]),                       // plays it
      withRefs('m', [r]),                      // merely mentions it
    );
    expect(findSetsContaining('t', cards).map(c => c.id)).toEqual(['s']);
    expect(findBacklinks('t', cards).map(c => c.id)).toEqual(['m']);
  });

  it('does not count a set that only MENTIONS the tune in its attachments', () => {
    const cards = lib(
      card('t'),
      card('s', { type: 'tuneset', tunes: [], content: { notes: '', attachments: [ref({ id: 't', guid: 'guid-t' })] } }),
    );
    expect(findSetsContaining('t', cards)).toEqual([]);
    expect(findBacklinks('t', cards).map(c => c.id)).toEqual(['s']);
  });

  it('follows the same resolution order as a reference click', () => {
    const cards = lib(
      card('a'), card('b'),
      tuneset('s', [ref({ id: 'a', guid: 'guid-b' })]),
    );
    expect(findSetsContaining('a', cards).map(c => c.id)).toEqual(['s']);
    expect(findSetsContaining('b', cards)).toEqual([]);
  });

  it('lists a set once even when it plays the tune twice', () => {
    const r = ref({ id: 't', guid: 'guid-t' });
    const cards = lib(card('t'), tuneset('s', [r, r]));
    expect(findSetsContaining('t', cards).map(c => c.id)).toEqual(['s']);
  });

  it('sorts by name, and survives a set with no tunes', () => {
    const r = ref({ id: 't', guid: 'guid-t' });
    const cards = lib(
      card('t'),
      tuneset('s1', [r], { name: 'Zulu' }),
      tuneset('s2', [r], { name: 'Alpha' }),
      card('s3', { type: 'tuneset' }),
    );
    expect(findSetsContaining('t', cards).map(c => c.name)).toEqual(['Alpha', 'Zulu']);
  });
});

describe('cardsPlayingInSets', () => {
  const tuneset = (id: string, refs: CardReferenceAttachment[], over: Partial<Card> = {}) =>
    card(id, { ...over, type: 'tuneset', tunes: refs });

  it('answers for the whole library at once, and agrees with the per-card twin', () => {
    const cards = lib(
      card('a'), card('b'), card('free'),
      tuneset('s1', [ref({ id: 'a', guid: 'guid-a' })]),
      tuneset('s2', [ref({ id: 'b', guid: 'guid-b' })]),
    );
    const bulk = cardsPlayingInSets(cards);
    expect([...bulk].sort()).toEqual(['a', 'b']);
    for (const id of Object.keys(cards)) {
      expect(bulk.has(id)).toBe(findSetsContaining(id, cards).length > 0);
    }
  });

  it('ignores a tunes list on a card that is not typed as a set', () => {
    const cards = lib(card('t'), card('s', { tunes: [ref({ id: 't', guid: 'guid-t' })] }));
    expect(cardsPlayingInSets(cards).size).toBe(0);
  });

  it('ignores a mere mention in the attachments', () => {
    const cards = lib(card('t'), withRefs('m', [ref({ id: 't', guid: 'guid-t' })]));
    expect(cardsPlayingInSets(cards).size).toBe(0);
  });

  it('resolves the same way a click does, not by matching any of the three keys', () => {
    // The reference's id wins over its guid, so 'a' plays here and 'b' does not
    // — the same answer the row's own click gives.
    const cards = lib(card('a'), card('b'), tuneset('s', [ref({ id: 'a', guid: 'guid-b' })]));
    expect([...cardsPlayingInSets(cards)]).toEqual(['a']);
  });

  it('never locks a card through its own set, and survives an empty one', () => {
    const cards = lib(
      tuneset('s', [ref({ id: 's', guid: 'guid-s' })]),   // only possible via an import
      card('e', { type: 'tuneset' }),
    );
    expect(cardsPlayingInSets(cards).size).toBe(0);
  });

  it('counts a card played by two sets once', () => {
    const r = ref({ id: 't', guid: 'guid-t' });
    const cards = lib(card('t'), tuneset('s1', [r]), tuneset('s2', [r]));
    expect([...cardsPlayingInSets(cards)]).toEqual(['t']);
  });

  it('leaves an unresolved reference out — there is no card to lock', () => {
    const cards = lib(tuneset('s', [ref({ id: 'gone', guid: 'also-gone' })]));
    expect(cardsPlayingInSets(cards).size).toBe(0);
  });
});

describe('tagsWithTunes', () => {
  const tuneset = (id: string, refs: CardReferenceAttachment[], over: Partial<Card> = {}) =>
    card(id, { ...over, type: 'tuneset', tunes: refs });

  it('adds the tunes\' tags to the set\'s own, once each', () => {
    const cards = lib(
      card('j', { type: 'tune', tags: ['jig', 'Am'] }),
      card('r', { type: 'tune', tags: ['reel', 'D'] }),
      card('r2', { type: 'tune', tags: ['reel', 'Em'] }),
      tuneset('s', [ref({ id: 'j' }), ref({ id: 'r' }), ref({ id: 'r2' })], { tags: ['jeudi'] }),
    );
    expect(tagsWithTunes(cards['s']!, cards).sort()).toEqual(['Am', 'D', 'Em', 'jeudi', 'jig', 'reel']);
  });

  it('leaves the set\'s own tags untouched — nothing is written', () => {
    const cards = lib(card('r', { type: 'tune', tags: ['reel'] }), tuneset('s', [ref({ id: 'r' })], { tags: ['jeudi'] }));
    tagsWithTunes(cards['s']!, cards);
    expect(cards['s']!.tags).toEqual(['jeudi']);
  });

  it('is a card\'s own tags for anything but a set, a stray tune list included', () => {
    const cards = lib(
      card('r', { type: 'tune', tags: ['reel'] }),
      card('x', { type: 'tune', tags: ['own'], tunes: [ref({ id: 'r' })] }),
    );
    expect(tagsWithTunes(cards['x']!, cards)).toEqual(['own']);
  });

  it('ignores a tune that no longer resolves, and the set itself', () => {
    const cards = lib(tuneset('s', [ref({ id: 'gone', guid: 'also-gone' }), ref({ id: 's', guid: 'guid-s' })], { tags: ['jeudi'] }));
    expect(tagsWithTunes(cards['s']!, cards)).toEqual(['jeudi']);
  });
});

describe('setsMatchTuneTags', () => {
  it('reads an absent setting as the default, and a stored refusal as a refusal', () => {
    expect(setsMatchTuneTags({})).toBe(SETS_MATCH_TUNE_TAGS_BY_DEFAULT);
    expect(SETS_MATCH_TUNE_TAGS_BY_DEFAULT).toBe(true);
    expect(setsMatchTuneTags({ setsMatchTuneTags: false })).toBe(false);
  });
});
