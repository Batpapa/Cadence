import { describe, it, expect, vi, afterEach } from 'vitest';
import { cardAvailability, deckAvailability, deckEase, deckStability, fsrsRetrievability, replayFSRS, reviewStatesOf } from './knowledgeService';
import { pickStochastic } from './deckService';
import { emptyState } from './migration';
import type { AppState, Card, Deck, SessionEntry, SessionRating } from '../types';

const DAY = 86400000;

/** Four cards in one deck; `days` is when each was rated Good, from now. */
function library(...days: number[]): { user: AppState; deck: Deck } {
  const user = emptyState();
  user.currentProfileId = 'p';
  days.forEach((d, i) => {
    const id = 'c' + i;
    user.cards[id] = { id, name: id, tags: [], defaultImportance: 1, content: { attachments: [] } } as unknown as Card;
    user.cardWorks['p:' + id] = { profileId: 'p', cardId: id, history: [{ ts: Date.now() + d * DAY, rating: 'good' }] };
  });
  return { user, deck: { id: 'd', name: 'D', entries: days.map((_, i) => ({ cardId: 'c' + i })) } };
}

describe('a review dated in the future', () => {
  // More than 100 %, then NaN, for the card and for every deck holding it.
  it('counts as one just made', () => {
    const { user, deck } = library(-2, -5, 365, -1);
    expect(cardAvailability(user, user.cardWorks['p:c2'])).toBe(1);
    const k = deckAvailability(user, 'p', deck, user.cards, user.cardWorks);
    expect(k).toBeGreaterThan(0);
    expect(k).toBeLessThan(1);
  });

  // On a NaN weight, every draw gave the deck's last card.
  it('leaves the weighted draw to the whole deck', () => {
    const { user, deck } = library(-20, -20, 365, -20);
    const drawn = new Set(Array.from({ length: 200 }, () =>
      pickStochastic(user, 'p', deck, user.cards, user.cardWorks, true, false)?.cardId));
    expect(drawn).toEqual(new Set(['c0', 'c1', 'c3']));
  });
});

describe('the replays kept for the screens', () => {
  afterEach(() => { vi.useRealTimers(); });

  /** What a deck shows, asked with the kept replays and without. */
  const figures = (user: AppState, deck: Deck) => [undefined, reviewStatesOf(user)].map(stateOf => [
    deckAvailability(user, 'p', deck, user.cards, user.cardWorks, true, stateOf),
    deckEase('p', deck, user.cards, user.cardWorks, true, stateOf),
    deckStability('p', deck, user.cards, user.cardWorks, true, stateOf),
  ]);

  it('give the figures of a replay, on the day and later on', () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 28) });
    const { user, deck } = library(-2, -5, -30);
    user.cards.never = { id: 'never', defaultImportance: 3 } as unknown as Card;
    deck.entries.push({ cardId: 'never' });
    const [plain, kept] = figures(user, deck);
    expect(kept).toEqual(plain);
    vi.setSystemTime(Date.UTC(2027, 0, 20));
    const [plainLater, keptLater] = figures(user, deck);
    expect(keptLater).toEqual(plainLater);
    expect(keptLater![0]).toBeLessThan(kept![0]!);
  });

  // As mutate does it: the change is made on a copy, which becomes the state.
  it('start over with the next state', () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 28) });
    const { user, deck } = library(-2, -5, -30);
    figures(user, deck);
    const next = structuredClone(user);
    next.cardWorks['p:c0']!.history.push({ ts: Date.now(), rating: 'again' });
    const [plain, kept] = figures(next, deck);
    expect(kept).toEqual(plain);
    expect(kept).not.toEqual(figures(user, deck)[1]);
  });
});

describe('an ordinary history', () => {
  it('is read as before: the forgetting curve, untouched from the review on', () => {
    for (const days of [0, 0.01, 1, 3.7, 30, 4000]) {
      for (const stability of [0.1, 3.1262, 74.8, 36500]) {
        expect(fsrsRetrievability(days, stability, 1.3)).toBe(Math.pow(1 + (19 / 81) * days / (stability / 1.3), -0.5));
      }
    }
  });

  it('replays the same whatever order its reviews were stored in', () => {
    const ratings: SessionRating[] = ['good', 'again', 'hard', 'easy', 'good'];
    const history = ratings.map((rating, i) => ({ ts: i * i * 3 * DAY, rating }));
    expect(replayFSRS([...history].reverse())).toEqual(replayFSRS(history));
  });
});

// ── The dates everyone sees ──────────────────────────────────────────────────
// Every card's state is replayed from its history at each display: a change in
// the formula moves the due dates of every card of every user at once. These
// figures are the ones in use, not a published version's (knowledgeService.ts
// says how they differ, and why they were kept): a test that fails here is
// that move, to be decided and announced, not a figure to refresh.

const reviewed = (...reviews: Array<[day: number, rating: SessionRating]>): SessionEntry[] =>
  reviews.map(([day, rating]) => ({ ts: day * DAY, rating }) as SessionEntry);

describe('replayFSRS', () => {
  it.each([
    ['one good', reviewed([0, 'good']), 3.126, 5.315],
    ['good, then good again', reviewed([0, 'good'], [3, 'good'], [12, 'good'], [45, 'good']), 82.005, 5.315],
    ['a failure on the way', reviewed([0, 'good'], [3, 'again'], [4, 'good'], [10, 'good'], [30, 'hard']), 23.672, 5.916],
    ['a hard start, then good', reviewed([0, 'again'], [1, 'again'], [2, 'again'], [3, 'good'], [6, 'good'], [15, 'good']), 24.667, 5.508],
    ['easy all along', reviewed([0, 'easy'], [15, 'easy'], [90, 'easy']), 514.938, 4.136],
    ['failed after a year away', reviewed([0, 'good'], [365, 'again']), 5.187, 6.312],
  ])('%s', (_name, h, stability, difficulty) => {
    const s = replayFSRS(h)!;
    expect(s.stability).toBeCloseTo(stability, 2);
    expect(s.difficulty).toBeCloseTo(difficulty, 2);
  });
});
