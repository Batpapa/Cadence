import { describe, it, expect } from 'vitest';
import { setExternalId, parseSetExternalId, buildSetCards, type SetResult } from './theSessionService';
import type { Card, CardRef } from '../types';
import { externalSourceLink } from '../utils';

describe('a set is identified by (member, set), not by set alone', () => {
  it('round-trips', () => {
    expect(parseSetExternalId(setExternalId(1, 147730))).toEqual({ memberId: 1, setId: 147730 });
  });

  it('uses a DASH, never a second colon', () => {
    // Load-bearing: several places test startsWith('thesession:') and then
    // parseInt the rest. "thesession:set:147730" would pass that test and hand
    // them NaN; the dash form is correctly excluded from those tune-only paths.
    const id = setExternalId(1, 147730);
    expect(id).toBe('thesession-set:1-147730');
    expect(id.startsWith('thesession:')).toBe(false);
  });

  it('refuses anything that is not a set id', () => {
    expect(parseSetExternalId('thesession:1197')).toBeNull();
    expect(parseSetExternalId('irishtuneinfo:42')).toBeNull();
    expect(parseSetExternalId(undefined)).toBeNull();
    expect(parseSetExternalId('thesession-set:nonsense')).toBeNull();
    expect(parseSetExternalId('thesession-set:1')).toBeNull();
  });
});

describe('the set pin', () => {
  it('links to the member-scoped URL, the only one that resolves', () => {
    // thesession.org/sets/147730 is a 404 — the member is part of the address.
    const link = externalSourceLink(setExternalId(1, 147730));
    expect(link?.url).toBe('https://thesession.org/members/1/sets/147730');
  });

  it('shows the member-set pair whole — it IS the set address', () => {
    const link = externalSourceLink(setExternalId(1, 147730));
    expect(link?.id).toBe('1-147730');
  });

  it('spells the stored externalId out, verbatim, for the tooltip', () => {
    // Quotable as-is into a search or a bug report, which a prettied-up
    // "TheSession:147730" was not.
    expect(externalSourceLink(setExternalId(1, 147730))?.label).toBe('thesession-set:1-147730');
    expect(externalSourceLink('thesession:1197')?.label).toBe('thesession:1197');
    expect(externalSourceLink('irishtuneinfo:42')?.label).toBe('irishtuneinfo:42');
  });

  it('leaves a tune link exactly as it was', () => {
    const link = externalSourceLink('thesession:1197');
    expect(link?.url).toBe('https://thesession.org/tunes/1197');
    expect(link?.id).toBe('1197');
  });
});

describe('a refresh keeps how many times each tune goes round', () => {
  const tune = (n: number): Card => ({
    id: `c${n}`, name: `Tune ${n}`, externalId: `thesession:${n}`, type: 'tune',
    defaultImportance: 1, tags: [], content: { notes: '', attachments: [] },
  });
  const setOf = (...tuneIds: number[]): SetResult => ({
    id: 9, memberId: 1, name: 'Set', tags: [],
    settings: tuneIds.map(tuneId => ({ id: tuneId * 10, tuneId, name: `Tune ${tuneId}`, type: 'reel', key: 'Dmajor' })),
  });
  const refreshed = async (before: Array<[number, number?]>, set: SetResult) => {
    const tunes = before.map(([n, repeat]): CardRef => ({ id: `c${n}`, title: `Tune ${n}`, ...(repeat ? { repeat } : {}) }));
    const previous: Card = { ...tune(0), id: 'set', type: 'tuneset', externalId: setExternalId(1, 9), tunes };
    const { setCard } = await buildSetCards(set, { set: previous, c1: tune(1), c2: tune(2) }, 3);
    return setCard.tunes!.map(ref => [ref.id, ref.repeat]);
  };

  it('place by place, for a tune the set plays twice', async () => {
    expect(await refreshed([[1, 2], [1, 4]], setOf(1, 1))).toEqual([['c1', 2], ['c1', 4]]);
  });

  it('once stays once, though it is stored as nothing', async () => {
    expect(await refreshed([[1], [2, 2]], setOf(1, 2))).toEqual([['c1', undefined], ['c2', 2]]);
  });

  it('gives the user\'s number to a place the set has gained, and follows a new order', async () => {
    expect(await refreshed([[1, 2]], setOf(2, 1, 1))).toEqual([['c2', 3], ['c1', 2], ['c1', 3]]);
  });
});
