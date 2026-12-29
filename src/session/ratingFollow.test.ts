import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { AppContext } from '../types';
import type { Detection } from './model';

// An analysis is common to every profile; its ratings are each profile's. One
// given under another profile than the one in use was left behind by every
// edit of the analysis (2026-12-29).

interface Work { profileId: string; cardId: string; history: Array<{ id?: string; ts: number; rating: string }> }
const st = vi.hoisted(() => ({ state: null as unknown as { currentProfileId: string; profileIds: string[]; cards: Record<string, unknown>; cardWorks: Record<string, Work> } }));
const mutate = vi.hoisted(() => async (fn: (s: unknown) => void) => { const next = structuredClone(st.state); fn(next); st.state = next; });
vi.mock('../store', () => ({ getContext: () => ({ user: st.state, mutate }) }));

const { isRated, repinSettledRatings, settleDominatedRatings } = await import('./ratingFollow');
const { repinReviewEntry, absorbReviewEntry, dropReviewEntry, repinSessionDate } = await import('./ui/reviewRetarget');
const { repinSetReview } = await import('./ui/tunesetShared');
const { detectionReviewId, reviewEntryTs, clockOf } = await import('./reviewLink');

const session = { id: 's', name: 's', date: '2026-12-01T20:00:00.000Z', duration: 300 };
const clock = clockOf(session)!;
const ts = (end: number) => reviewEntryTs(clock, end);
const rid = (id: string) => detectionReviewId('s', id);
const det = (id: string, end: number, over: Partial<Detection> = {}) =>
  ({ id, tuneId: 'thesession:1', settingId: 'thesession:1', start: 0, end, finalized: true, ...over }) as Detection;
const ctx = { mutate } as unknown as AppContext;
const history = (profile: string) => st.state.cardWorks[`${profile}:c`]!.history.map(e => [e.id, e.ts, e.rating]);
const rate = (profile: string, ...entries: Array<[string, number, string]>) => {
  st.state.cardWorks[`${profile}:c`] = { profileId: profile, cardId: 'c', history: entries.map(([id, at, rating]) => ({ id: rid(id), ts: at, rating })) };
};

beforeEach(() => {
  st.state = {
    currentProfileId: 'fiddle', profileIds: ['flute', 'fiddle'], cardWorks: {},
    cards: { c: { id: 'c', name: 'The Kesh', externalId: 'thesession:1', content: { attachments: [] } } },
  };
  rate('flute', ['a', ts(60), 'good']);
});

describe('a rating given under another profile', () => {
  it('counts as one', () => {
    expect(isRated('s', det('a', 60))).toBe(true);
    expect(isRated('s', det('b', 60))).toBe(false);
  });

  it('follows the bounds, the date, and what a recording settles', async () => {
    expect(await repinReviewEntry(ctx, session, det('a', 80), { start: 0, end: 60 })).toBe(true);
    expect(history('flute')).toEqual([[rid('a'), ts(80), 'good']]);
    await repinSettledRatings(session, [det('a', 90)]);
    expect(history('flute')).toEqual([[rid('a'), ts(90), 'good']]);
    const later = { ...session, date: '2026-12-01T21:00:00.000Z' };
    await repinSessionDate(ctx, later, [det('a', 90)], session.date);
    expect(history('flute')).toEqual([[rid('a'), ts(90) + 3_600_000, 'good']]);
  });

  it('goes with its detection', async () => {
    expect(await dropReviewEntry(ctx, session, det('a', 60))).toBe(true);
    expect(history('flute')).toEqual([]);
  });

  it('of the detection a merge takes away: each profile keeps the survivor\'s own, or gets it', async () => {
    rate('fiddle', ['a', ts(60), 'again'], ['b', ts(100), 'easy']);
    await absorbReviewEntry(ctx, session, det('a', 60), 60, det('b', 100));
    expect(history('flute')).toEqual([[rid('b'), ts(100), 'good']]);
    expect(history('fiddle')).toEqual([[rid('b'), ts(100), 'easy']]);
  });

  it('of a confirmation another took over: moved, or gone with another tune', async () => {
    await settleDominatedRatings(session, [{ loser: det('a', 60), winner: det('b', 100) }]);
    expect(history('flute')).toEqual([[rid('b'), ts(100), 'good']]);
    await settleDominatedRatings(session, [{ loser: det('b', 100), winner: det('d', 100, { tuneId: 'thesession:2' }) }]);
    expect(history('flute')).toEqual([]);
  });

  it('of a set follows the set', async () => {
    expect(await repinSetReview(ctx, 'c', rid('a'), { clock, end: 60 }, { clock, end: 70 })).toBe(true);
    expect(history('flute')).toEqual([[rid('a'), ts(70), 'good']]);
  });
});
