import { getContext } from '../store';
import { cardOfTuneId } from './detections';
import { reviewEntryIndex, retargetedHistory, worksOnCard } from '../services/reviewEntries';
import { detectionReviewId, reviewEntryTs, clockOf } from './reviewLink';
import type { Detection } from './model';

// ── Ratings given while the recording runs ───────────────────────────────────
// A tune can be rated while it is still playing (2026-10-10), when nobody yet
// knows where it ends: the rating is filed at the end of the last window that
// heard it (DetectionCard). Its definitive instant comes when the decoder
// finalizes the detection — this moves it there. The engines call it, not a
// screen: the recording goes on while the user is off looking at a card.
//
// And at the very end, a confirmation that a later one took the detection from
// (detectionState.ts's `dominated`) is settled the way merging and deleting
// already are in the summary: the same tune is one playing, so its rating goes
// to the survivor unless that one has its own; another tune was not played
// there, so its rating goes.
//
// Silent, as every other move of a rating is (reviewRetarget.ts's
// retargetReview): the user corrected nothing, the recording simply settled.

type SessionRef = { id: string; date: string | null; pauses?: readonly number[]; pauseDurations?: readonly (number | null)[] };

interface Move { cardId: string; id: string; next: { id: string; ts: number } | null }

/** The card `ann`'s rating is on, if it has one — under any profile: the
 *  analysis is common to all of them. */
function ratedOn(ann: Detection, id: string): string | null {
  const user = getContext().user;
  const card = cardOfTuneId(ann.tuneId, user.cards);
  return card && worksOnCard(user, card.id).some(w => reviewEntryIndex(w.history, id, null) !== -1) ? card.id : null;
}

/** Whether a detection of `sessionId` holds a rating — what a re-analysis
 *  reads as a confirmation (rating confirms, 2026-10-10). */
export function isRated(sessionId: string, ann: Detection): boolean {
  return ratedOn(ann, detectionReviewId(sessionId, ann.id)) !== null;
}

async function apply(moves: Move[]): Promise<void> {
  if (moves.length === 0) return;
  await getContext().mutate(s => {
    for (const m of moves) {
      for (const work of worksOnCard(s, m.cardId)) {
        const history = retargetedHistory(work.history, m.id, null, m.next);
        if (history) work.history = history;
      }
    }
  });
}

/** Moves the ratings of detections just finalized to their definitive end. */
export async function repinSettledRatings(session: SessionRef, settled: readonly Detection[]): Promise<void> {
  const clock = clockOf(session);
  if (clock === null) return;
  const moves: Move[] = [];
  for (const ann of settled) {
    if (ann.end === null) continue;
    const id = detectionReviewId(session.id, ann.id);
    const cardId = ratedOn(ann, id);
    if (cardId) moves.push({ cardId, id, next: { id, ts: reviewEntryTs(clock, ann.end) } });
  }
  await apply(moves);
}

/** Settles the ratings of confirmations a later one overrode. */
export async function settleDominatedRatings(
  session: SessionRef,
  dominated: ReadonlyArray<{ loser: Detection; winner: Detection }>,
): Promise<void> {
  const clock = clockOf(session);
  const moves: Move[] = [];
  for (const { loser, winner } of dominated) {
    const id = detectionReviewId(session.id, loser.id);
    const cardId = ratedOn(loser, id);
    if (!cardId) continue;
    if (loser.tuneId !== winner.tuneId) { moves.push({ cardId, id, next: null }); continue; }
    // Without a date there is no instant to move it to: it stays as it is.
    if (clock === null || winner.end === null) continue;
    moves.push({ cardId, id, next: { id: detectionReviewId(session.id, winner.id), ts: reviewEntryTs(clock, winner.end) } });
  }
  await apply(moves);
}
