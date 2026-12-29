import type { User, Card, DeckEntry, Deck, CardWork, SessionRating, SessionEntry, AppState } from '../types';

// ── FSRS ─────────────────────────────────────────────────────────────────────
// Reference: https://github.com/open-spaced-repetition/awesome-fsrs/wiki/The-Algorithm
//
// Close to FSRS-5 (its weights, its initial difficulty), and NOT any published
// version to the letter. Its one real departure: difficulty goes back towards
// its average by W[5] (53 % at each review) where every published version uses
// W[7] (less than 6 %), so a card's bad start is forgotten in about three
// reviews.
//
// Kept on purpose, after measuring (2026-12-29): a real library's 298 cards
// were replayed, each of 698 reviews at a day or more predicted before it was
// read. W[7] alone, W[7] with FSRS-5's damping, FSRS-4.5 and FSRS-5 as
// published: none predicts better, and on cards already failed all of them do
// worse (log loss +0.008 to +0.033 after one bad grade, +0.02 to +0.11 after
// three), because they make those cards harder still when they were in fact
// remembered. A change moves everyone's dates at once — half the cards by one
// to three weeks — since every state is replayed from the history: not without
// a measurement that says it is worth it, on more than one person's reviews.

const W = [
  0.4072, 1.1829, 3.1262, 15.4722, // w[0-3]  initial stability by grade (1=Again…4=Easy)
  7.2102, 0.5316, 1.0651,           // w[4-6]  difficulty init & update
  0.0589,                           // w[7]    published mean reversion, not used here (see above)
  1.5330, 0.1544, 1.0070,           // w[8-10] stability-after-recall
  1.9395, 0.1100, 0.2900, 2.2700,  // w[11-14] stability-after-forgetting
  0.2500, 2.9898,                   // w[15-16] hard penalty / easy bonus
] as const;

/** Power-law forgetting curve exponent. */
const DECAY = -0.5;
/** Derived so that R(S) = 0.9 exactly. */
const FACTOR = 19 / 81;

/** FSRS grade from rating (1=Again, 2=Hard, 3=Good, 4=Easy). */
function gradeFromRating(rating: SessionRating): 1 | 2 | 3 | 4 {
  if (rating === 'again') return 1;
  if (rating === 'hard')  return 2;
  if (rating === 'good')  return 3;
  return 4; // 'easy'
}

function initStability(grade: number): number {
  return W[grade - 1]!;
}

function initDifficulty(grade: number): number {
  return Math.max(1, Math.min(10, W[4]! - Math.exp(W[5]! * (grade - 1)) + 1));
}

function nextDifficulty(D: number, grade: number): number {
  const D0good = initDifficulty(3);
  const raw = D - W[6]! * (grade - 3);
  return Math.max(1, Math.min(10, W[5]! * D0good + (1 - W[5]!) * raw));
}

function stabilityAfterRecall(D: number, S: number, R: number, grade: number): number {
  const hardPenalty = grade === 2 ? W[15]! : 1;
  const easyBonus   = grade === 4 ? W[16]! : 1;
  return S * (
    Math.exp(W[8]!) *
    (11 - D) *
    Math.pow(S, -W[9]!) *
    (Math.exp(W[10]! * (1 - R)) - 1) *
    hardPenalty * easyBonus
    + 1
  );
}

function stabilityAfterForgetting(D: number, S: number, R: number): number {
  return W[11]! *
    Math.pow(D, -W[12]!) *
    (Math.pow(S + 1, W[13]!) - 1) *
    Math.exp(W[14]! * (1 - R));
}

/**
 * Retrievability R ∈ (0, 1]: probability of recall after elapsedDays given stability S.
 * forgettingRate > 1 means the user forgets faster (equivalent to S_eff = S / forgettingRate).
 * Pass forgettingRate = 1 (default) for raw FSRS — used inside applyFSRS so state updates
 * are not biased by the user coefficient.
 *
 * A review dated ahead of now (a clock set wrong on one of the devices) counts
 * as just made: a negative time gave more than 100 %, then NaN from about 4.3
 * times the stability on, and one NaN spoilt the deck's average and its
 * weighted draw, which only ever gave the last card (2026-12-28).
 */
export function fsrsRetrievability(elapsedDays: number, stability: number, forgettingRate = 1): number {
  return Math.pow(1 + FACTOR * Math.max(0, elapsedDays) / (stability / forgettingRate), DECAY);
}

/** Days from a fresh review (R=1) until R drops to availabilityThreshold, accounting for forgettingRate. */
export function retentionWindowDays(stability: number, availabilityThreshold: number, forgettingRate = 1): number {
  return (stability / forgettingRate) * (Math.pow(availabilityThreshold, 1 / DECAY) - 1) / FACTOR;
}

/** Apply a FSRS rating, returning updated stability (days) and difficulty (1–10). */
export function applyFSRS(
  stability: number | undefined,
  difficulty: number | undefined,
  lastTs: number | undefined,
  rating: SessionRating,
  nowTs = Date.now()
): { stability: number; difficulty: number } {
  const grade = gradeFromRating(rating);

  // First-ever review: initialise from grade
  if (stability === undefined || lastTs === undefined) {
    return {
      stability:  initStability(grade),
      difficulty: difficulty ?? initDifficulty(grade),
    };
  }

  const elapsedDays = Math.max(0, (nowTs - lastTs) / 86400000);
  const R    = fsrsRetrievability(elapsedDays, stability);
  const D    = difficulty ?? initDifficulty(3);
  const Dnew = nextDifficulty(D, grade);
  const Sraw = grade === 1
    ? stabilityAfterForgetting(D, stability, R)
    : stabilityAfterRecall(D, stability, R, grade);

  return {
    stability:  Math.max(0.1, Math.min(36500, Sraw)),
    difficulty: Dnew,
  };
}

// ── Card & deck knowledge ─────────────────────────────────────────────────────

export function effectiveImportance(card: Card, entry: DeckEntry): number {
  return entry.importance ?? card.defaultImportance;
}

/**
 * Builds a filtered + re-weighted entry list for the given context.
 * - contextDeckId = null/undefined → Défaut: all entries kept, importance = card.defaultImportance
 * - contextDeckId = deckId: only entries whose card is in that deck (and importance > 0);
 *   importance = contextDeck.entry.importance ?? card.defaultImportance
 */
export function buildContextualEntries(
  deck: Deck,
  contextDeckId: string | null | undefined,
  user: AppState,
): DeckEntry[] {
  if (!contextDeckId) {
    return deck.entries.map(e => {
      const card = user.cards[e.cardId];
      return { cardId: e.cardId, importance: card?.defaultImportance ?? 1 };
    });
  }
  const contextDeck = user.decks[contextDeckId];
  if (!contextDeck) {
    return deck.entries.map(e => {
      const card = user.cards[e.cardId];
      return { cardId: e.cardId, importance: card?.defaultImportance ?? 1 };
    });
  }
  const contextMap = new Map(contextDeck.entries.map(e => [e.cardId, e]));
  const result: DeckEntry[] = [];
  for (const e of deck.entries) {
    const ctxEntry = contextMap.get(e.cardId);
    if (!ctxEntry) continue; // not in context deck → excluded
    const card = user.cards[e.cardId];
    const imp = ctxEntry.importance ?? card?.defaultImportance ?? 1;
    if (imp <= 0) continue; // importance 0 → excluded
    result.push({ cardId: e.cardId, importance: imp });
  }
  return result;
}

/** Replay the full review history to compute current FSRS state on-the-fly. */
export function replayFSRS(history: SessionEntry[]): { stability: number; difficulty: number; lastTs: number } | undefined {
  const sorted = [...history].filter(e => e.rating).sort((a, b) => a.ts - b.ts);
  if (sorted.length === 0) return undefined;
  let stability: number | undefined;
  let difficulty: number | undefined;
  let lastTs: number | undefined;
  for (const entry of sorted) {
    const result = applyFSRS(stability, difficulty, lastTs, entry.rating, entry.ts);
    stability = result.stability;
    difficulty = result.difficulty;
    lastTs = entry.ts;
  }
  return { stability: stability!, difficulty: difficulty!, lastTs: lastTs! };
}

export type ReviewStateOf = (cardWork: CardWork | undefined) => ReturnType<typeof replayFSRS>;

const replayOf: ReviewStateOf = (work) => work ? replayFSRS(work.history) : undefined;

const _reviewStates = new WeakMap<AppState, ReviewStateOf>();

/** Each card's FSRS state, replayed once for as long as `user` is the current
 *  library — for the SCREENS, which ask it of the same cards over and over:
 *  the sidebar alone replayed every card of every deck twice, at every page
 *  and every letter typed in the library's search (35 ms on a PC for 1200
 *  cards of 45 reviews, 2026-12-28).
 *
 *  Nothing here can go stale. A replay reads the reviews and never the clock:
 *  the recall itself is worked out from it each time (availabilityOfState).
 *  And any change — an edit, a sync, a restored copy — is a new AppState
 *  (store.ts, commitState, the one place that sets it), which starts from
 *  nothing. That is also the one rule: hand it `appState.value`, never the
 *  draft inside a `mutate`, which may still change after being read. */
export function reviewStatesOf(user: AppState): ReviewStateOf {
  const known = _reviewStates.get(user);
  if (known) return known;
  const states = new Map<CardWork, ReturnType<typeof replayFSRS>>();
  const stateOf: ReviewStateOf = (work) => {
    if (!work) return undefined;
    if (!states.has(work)) states.set(work, replayOf(work));
    return states.get(work);
  };
  _reviewStates.set(user, stateOf);
  return stateOf;
}

/** Retrievability of a card right now, scaled by user.forgettingRate. */
export function cardAvailability(user: User, cardWork: CardWork | undefined): number {
  if (!cardWork || cardWork.history.length === 0) return 0;
  return availabilityOfState(user, replayFSRS(cardWork.history));
}

/** `cardAvailability` from a state already replayed (replayFSRS) — for a list
 *  that needs the state itself too, and would otherwise replay every history
 *  twice per row. */
export function availabilityOfState(user: User, fsrs: ReturnType<typeof replayFSRS>): number {
  if (!fsrs) return 0;
  const elapsedDays = (Date.now() - fsrs.lastTs) / 86400000;
  return fsrsRetrievability(elapsedDays, fsrs.stability, user.forgettingRate ?? 1);
}

/** True when the card's current retrievability meets the user's availability threshold. */
export function isAvailable(user: User, cardWork: CardWork | undefined, stateOf = replayOf): boolean {
  return availabilityOfState(user, stateOf(cardWork)) >= user.availabilityThreshold;
}

/** Weighted availability (avg R) of a full deck (0–1). `stateOf`: a screen's
 *  kept replays (reviewStatesOf), here as in the other questions that take it. */
export function deckAvailability(
  user: User,
  profileId: string,
  deck: Deck,
  cards: Record<string, Card>,
  cardWorks: Record<string, CardWork>,
  weighted = true,
  stateOf = replayOf,
): number {
  let totalWeight = 0;
  let total = 0;
  for (const entry of deck.entries) {
    const card = cards[entry.cardId]; if (!card) continue;
    const w = weighted ? effectiveImportance(card, entry) : 1;
    const work = cardWorks[`${profileId}:${entry.cardId}`];
    totalWeight += w;
    total += w * availabilityOfState(user, stateOf(work));
  }
  return totalWeight === 0 ? 0 : total / totalWeight;
}

/** Weighted average stability (days) of a full deck. Only counts reviewed cards. */
export function deckStability(
  profileId: string,
  deck: Deck,
  cards: Record<string, Card>,
  cardWorks: Record<string, CardWork>,
  weighted = true,
  stateOf = replayOf,
): number {
  let totalWeight = 0;
  let total = 0;
  for (const entry of deck.entries) {
    const card = cards[entry.cardId]; if (!card) continue;
    const work = cardWorks[`${profileId}:${entry.cardId}`];
    const fsrs = stateOf(work);
    if (!fsrs) continue;
    const w = weighted ? effectiveImportance(card, entry) : 1;
    totalWeight += w;
    total += w * fsrs.stability;
  }
  return totalWeight === 0 ? 0 : total / totalWeight;
}

/** Weighted average ease ((10−D)/9) of a full deck. Only counts reviewed cards. */
export function deckEase(
  profileId: string,
  deck: Deck,
  cards: Record<string, Card>,
  cardWorks: Record<string, CardWork>,
  weighted = true,
  stateOf = replayOf,
): number {
  let totalWeight = 0;
  let total = 0;
  for (const entry of deck.entries) {
    const card = cards[entry.cardId]; if (!card) continue;
    const work = cardWorks[`${profileId}:${entry.cardId}`];
    const fsrs = stateOf(work);
    if (!fsrs) continue;
    const w = weighted ? effectiveImportance(card, entry) : 1;
    totalWeight += w;
    total += w * (10 - fsrs.difficulty) / 9;
  }
  return totalWeight === 0 ? 0 : total / totalWeight;
}

/** Marginal gain of reviewing a given card. */
export function cardGain(
  user: User,
  card: Card,
  entry: DeckEntry,
  totalImportance: number,
  cardWork: CardWork | undefined,
  weighted = true
): number {
  if (totalImportance === 0) return 0;
  const imp = weighted ? effectiveImportance(card, entry) : 1;
  return (imp / totalImportance) * (1 - cardAvailability(user, cardWork));
}

// ── Deck-level helpers ────────────────────────────────────────────────────────


export function totalDeckImportance(
  deck: Deck,
  cards: Record<string, Card>,
  weighted = true
): number {
  return deck.entries.reduce((sum, e) => {
    const card = cards[e.cardId];
    if (!card) return sum;
    return sum + (weighted ? effectiveImportance(card, e) : 1);
  }, 0);
}



