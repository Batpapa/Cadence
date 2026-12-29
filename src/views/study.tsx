import { useEffect, useLayoutEffect, useRef } from 'preact/hooks';
import { appState, navigate, mutate, leaveStudy, replaceRouteNow } from '../store';
import { uploadAttachmentSoon } from '../services/attachmentStore';
import { locatePresetHolder, writeAudioPresets } from '../services/audioPresets';
import { pickRandom, pickOptimal, pickStochastic, pickSequential, advanceSkips, decksContainingCard } from '../services/deckService';
import { isAvailable, buildContextualEntries } from '../services/knowledgeService';
import { t } from '../services/i18nService';
import { AttachmentList, CardRefList, openCardScore, hasScore, type AttachmentListOptions } from '../components/attachmentList';
import { isTuneset } from '../services/cardTypeService';
import { hasPinnedNotes } from '../services/notes';
import { IncipitRow } from '../components/incipit';
import { TuneIcon, CheckIcon } from '../components/icons';
import { STRATEGY_ICONS } from '../components/studyModal';
import { RATING_BUTTONS, RATING_GRID, ratingButtonClass } from '../components/ratingButtons';
import type { Deck, StudyStrategy, DeckEntry, AppState, SessionRating } from '../types';
import { ReviewSquares } from '../components/reviewHistory';
import { TagText } from '../components/tagText';
import { anyOverlayOpen } from '../components/overlayStack';
import { RatingLabel } from '../components/ratingLabel';
import { PRESSABLE } from '../components/pressable';

const STRATEGY_LABEL_KEYS: Record<StudyStrategy, string> = {
  random: 'study.strategy.random', optimal: 'study.strategy.optimal', stochastic: 'study.strategy.stochastic',
  sequential: 'study.strategy.sequential',
};

/** The strategies that draw at random — the only ones an anti-repeat re-roll
 *  means anything for. `optimal` and `sequential` are deterministic. */
function isRandomDraw(strategy: StudyStrategy): boolean {
  return strategy === 'random' || strategy === 'stochastic';
}

const RATINGS = RATING_BUTTONS;

/** How long a card just shown ignores ratings. The second tap of a double tap
 *  would otherwise rate it, never looked at — the detection cards' own delay
 *  (DetectionCard, REMOVE_GUARD_MS). */
const NEW_CARD_GUARD_MS = 600;

/** The figure a key stands for, 1 to 4. The number row of a French keyboard
 *  types & é " ' without Shift, so the key's PLACE counts too — unless what it
 *  typed is a figure already (the numeric pad, a layout with other figures
 *  there). */
function ratingDigit(e: KeyboardEvent): number {
  const typed = /^\d$/.test(e.key) ? e.key : /^Digit(\d)$/.exec(e.code)?.[1];
  const n = Number(typed);
  return n >= 1 && n <= RATINGS.length ? n : 0;
}

function buildDeck(user: AppState, deckId?: string, cardIds?: string[], studyTitle?: string): Deck | undefined {
  if (deckId) return user.decks[deckId];
  if (cardIds) return { id: '__virtual', name: studyTitle ?? '', entries: cardIds.filter(id => user.cards[id]).map(id => ({ cardId: id })) };
  return undefined;
}

/** `afterCardId` is only read by the sequential strategy, which derives its
 *  position from the card on screen (see pickSequential). The other three
 *  ignore it — they are stateless.
 *
 *  `skipped` is the round's marks (see advanceSkips): those cards are taken out
 *  of the list the pickers see, which is all it takes for a stateless draw to
 *  stop offering them. The one exception is the card on screen under
 *  `sequential`: that mode reads its position from it, and a list it is missing
 *  from restarts the walk at the top of the deck. Keeping it in cannot make it
 *  be picked again — the walk starts at the entry AFTER it, and it is only ever
 *  reached last, by which point advanceSkips has already ended the round. */
function pickNextCard(
  user: AppState,
  deck: Deck,
  strategy: StudyStrategy,
  contextDeckId: string | null | undefined,
  afterCardId?: string | null,
  skipped?: ReadonlySet<string>,
): DeckEntry | null {
  const profileId = user.currentProfileId;
  const w    = user.weightByImportance ?? true;
  const excl = user.excludeMastered ?? true;
  let ctxEntries = buildContextualEntries(deck, contextDeckId, user);
  if (skipped?.size) {
    const anchor = strategy === 'sequential' ? afterCardId : null;
    ctxEntries = ctxEntries.filter(e => !skipped.has(e.cardId) || e.cardId === anchor);
  }
  const ctxDeck: Deck = { ...deck, entries: ctxEntries };
  if (strategy === 'random')     return pickRandom(user, profileId, ctxDeck, user.cardWorks, excl);
  if (strategy === 'optimal')    return pickOptimal(user, profileId, ctxDeck, user.cards, user.cardWorks, w, excl);
  if (strategy === 'stochastic') return pickStochastic(user, profileId, ctxDeck, user.cards, user.cardWorks, w, excl);
  if (strategy === 'sequential') return pickSequential(user, profileId, ctxDeck, user.cardWorks, excl, afterCardId);
  return null;
}

export function StudyView({ deckId, cardIds, studyTitle, strategy, currentCardId, contextDeckId, skippedCardIds, ratedTs }: {
  deckId?: string;
  cardIds?: string[];
  studyTitle?: string;
  strategy: StudyStrategy;
  currentCardId?: string | null;
  contextDeckId?: string | null;
  skippedCardIds?: string[];
  ratedTs?: number;
}) {
  const user = appState.value;
  const deck = buildDeck(user, deckId, cardIds, studyTitle);

  const profileId = user.currentProfileId;

  const ctxEntries = deck ? buildContextualEntries(deck, contextDeckId, user) : [];

  /** The round's marks, as they were when this card was reached. They live in
   *  the route, so going back to an earlier card restores the round as it stood
   *  there — the same way the card itself is restored. */
  const skipSet = new Set(skippedCardIds ?? []);

  // null means "deck complete" screen; undefined means "pick next card".
  const cardId = currentCardId ?? (deck ? pickNextCard(user, deck, strategy, contextDeckId, null, skipSet)?.cardId : undefined);
  const card   = (cardId && currentCardId !== null) ? user.cards[cardId] : undefined;

  const total          = deck?.entries.length ?? 0;
  const ctxTotal       = ctxEntries.length;
  const excludedByCtx  = total - ctxTotal;
  // `mastered` stays the real count (informational); eligibility follows the toggle.
  const mastered = ctxEntries.filter(e =>
    isAvailable(user, user.cardWorks[`${profileId}:${e.cardId}`])
  ).length;
  const candidateCount = (user.excludeMastered ?? true) ? ctxTotal - mastered : ctxTotal;
  // Every strategy can skip since a skip sets the card aside for the round
  // (see advanceSkips) — before that it was hidden under `optimal`, where it
  // logged no rating and so had the very same highest-gain card handed back.
  // Still off with a single candidate: the skip would close the round and land
  // straight back on it.
  const canSkip  = candidateCount > 1;

  // Position in the deck's own order. Sequential only: it is the one mode that
  // loops with nothing else to mark where you are — with "exclude mastered" off
  // it never even reaches an end screen. 0 = don't show (other strategies, or
  // the card is no longer in the list).
  const seqPos = strategy === 'sequential' && cardId
    ? ctxEntries.findIndex(e => e.cardId === cardId) + 1
    : 0;

  // Base route shape — carries full context for each navigate() call
  const routeBase = { view: 'study' as const, deckId, cardIds, studyTitle, strategy, contextDeckId };

  /** Until when ratings are ignored (NEW_CARD_GUARD_MS). Counted from the card
   *  being drawn, not from the press that brought it: a slow phone hands over
   *  the taps made meanwhile only once it has drawn. Forever until then. */
  const quietUntil = useRef(0);
  useLayoutEffect(() => {
    if (quietUntil.current === Infinity) quietUntil.current = performance.now() + NEW_CARD_GUARD_MS;
  });

  /** The visit after the card on screen, carrying the round with it.
   *
   *  `skipCurrent` is what tells a skip from a rating: only a skip sets the
   *  card aside. The marks are settled BEFORE the pick, because settling them
   *  is what can end the round — and a pick made against a round that is over
   *  would be drawn from an empty list. */
  const nextVisit = (skipCurrent: boolean) => {
    const u = appState.value;
    const d = buildDeck(u, deckId, cardIds, studyTitle);
    if (!d) return null;
    const ctxEntries = buildContextualEntries(d, contextDeckId, u);
    const ctxDeck: Deck = { ...d, entries: ctxEntries };
    const marks = advanceSkips(
      u, u.currentProfileId, ctxDeck, u.cardWorks, u.excludeMastered ?? true,
      skippedCardIds ?? [], skipCurrent ? cardId : null,
    );
    const markSet = new Set(marks);
    let next = pickNextCard(u, d, strategy, contextDeckId, cardId, markSet);
    // Anti-repeat re-roll: only a random draw can land back on the card we
    // just left, and only a random draw can land elsewhere on a second try.
    // Unreachable while that card is marked — it is not in the list any more —
    // so this is the plain rating case, and the round that has just reopened.
    if (isRandomDraw(strategy) && next?.cardId === cardId && ctxEntries.length > 1) {
      next = pickNextCard(u, d, strategy, contextDeckId, null, markSet);
    }
    return { ...routeBase, currentCardId: next?.cardId ?? null, skippedCardIds: marks.length ? marks : undefined };
  };

  /** navigate (push) so each card gets its own history entry — back goes to the
   *  previous card, not to pre-study. */
  const advance = (skipCurrent: boolean) => {
    const visit = nextVisit(skipCurrent);
    if (!visit) return;
    quietUntil.current = Infinity;
    navigate(visit);
  };

  /** The card of this visit is no longer there: deleted from its own page,
   *  opened from the session, and back here. The session goes on with the next
   *  one, in the same history entry. */
  const gone = !!deck && !!currentCardId && !user.cards[currentCardId];
  useLayoutEffect(() => {
    const visit = gone ? nextVisit(false) : null;
    if (!visit) return;
    quietUntil.current = Infinity;
    replaceRouteNow(visit);
    // eslint-disable-next-line
  }, [gone, currentCardId]);

  const goNext   = () => advance(false);
  const skipCard = () => advance(true);

  // ── Coming back to a card already rated (2026-10-27, user request) ────────
  // Back used to show the card as if new, and a second press filed a second
  // rating for one recall — undone only on the card page, by a tiny square.
  // Now the rating given here is found again: shown, replaced by another
  // press, or deleted. Nothing is undone by going back alone: back is also
  // how people leave a card they only opened to look at.
  //
  // Found by its instant, which the visit's history entry carries (ratedTs):
  // a rating from the study flow has no id and never moves, so within one
  // card's history its instant is all the identity it needs. A rating deleted
  // or changed elsewhere meanwhile is simply not found, and the card reads as
  // unrated — the safe way round.
  const isRated = (e: { ts: number; id?: string }) => ratedTs !== undefined && e.ts === ratedTs && e.id === undefined;
  const ratedEntry = user.cardWorks[`${profileId}:${cardId}`]?.history.find(isRated);
  /** This visit's route, card pinned: the first card of a session is picked
   *  at render and its entry names none — coming back to it would pick again. */
  const here = { ...routeBase, currentCardId: cardId, skippedCardIds };

  // The next card comes without waiting for the write (2026-12-28): the rating
  // is in memory once `mutate` is called, and the buttons stayed live
  // meanwhile, so a second tap filed a second review. Nor is a write that fails
  // waited for: the store reports it and writes the whole state again later,
  // and staying on the card only had the same recall rated once more per tap.
  const logRating = (rating: SessionRating) => {
    if (performance.now() < quietUntil.current) return;
    if (ratedEntry) {
      // The same one again is a confirmation, not a second recall.
      if (ratedEntry.rating === rating) { goNext(); return; }
      void mutate(s => {
        const entry = s.cardWorks[`${s.currentProfileId}:${cardId}`]?.history.find(isRated);
        if (entry) entry.rating = rating;
      });
      goNext();
      return;
    }
    const ts = Date.now();
    void mutate(s => {
      const key = `${s.currentProfileId}:${cardId}`;
      if (!s.cardWorks[key]) s.cardWorks[key] = { profileId: s.currentProfileId, cardId: cardId!, history: [] };
      s.cardWorks[key]!.history.push({ ts, rating });
    });
    // Written into the entry being LEFT, right before the next is pushed.
    replaceRouteNow({ ...here, ratedTs: ts });
    goNext();
  };

  /** Stays on the card, unrated again: rating it afresh, skipping it or
   *  leaving are all still open. */
  const deleteRating = () => {
    void mutate(s => {
      const history = s.cardWorks[`${s.currentProfileId}:${cardId}`]?.history;
      const i = history?.findIndex(isRated) ?? -1;
      if (i !== -1) history!.splice(i, 1);
    });
    replaceRouteNow(here);
  };

  /** Back to the page the session was started from — see leaveStudy. When the
   *  app was reopened straight onto the session there is no such page in this
   *  run, so a deck session goes to its deck and anything else to Home. */
  const leave = () => {
    if (!leaveStudy()) navigate(deckId ? { view: 'deck', deckId } : { view: 'folder', folderId: null });
  };
  // "Back to deck" names a deck, and only a deck session has one to name.
  const leaveLabel = deckId ? t('study.complete.back') : t('study.leave');

  // No dep array → always fresh closures; listener torn down on each re-render.
  useEffect(() => {
    if (!card) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      // The top layer's keys only: with a score or a note open over the card,
      // "1" rated the card behind it, and the Escape that closed the window
      // left the session too — main.ts has closed it by the time this runs, so
      // the stack is empty, but it marks the press as used. Held down, a key
      // is one press; with a modifier it is the browser's (Ctrl+1, a tab).
      if (e.defaultPrevented || e.repeat || e.ctrlKey || e.metaKey || e.altKey || anyOverlayOpen()) return;
      const digit = ratingDigit(e);
      if      (digit)              { e.preventDefault(); logRating(RATINGS[digit - 1]!.rating); }
      // Escape leaves the session, as the help says — it used to step back one
      // card, which the back button already does.
      else if (e.key === 'Escape') { e.preventDefault(); leave(); }
      else if (e.key === 'Tab')    { e.preventDefault(); if (canSkip) skipCard(); }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  });

  // ── Guards (after all hooks) ──────────────────────────────────────────────────
  if (!deck) return <div class="flex flex-col h-full view-enter">{t('study.notFound')}</div>;

  const deckName  = deckId ? (user.decks[deckId]?.name ?? studyTitle ?? '') : (studyTitle ?? '');
  const ctxName   = contextDeckId
    ? (user.decks[contextDeckId]?.name ?? contextDeckId)
    : t('deck.context.default');

  const StrategyIcon = STRATEGY_ICONS[strategy].Icon;

  const topBar = (
    <div class="flex items-center justify-between px-6 py-3 border-b border-border bg-surface shrink-0" data-tour="study-top">
      <div class="flex items-center gap-3 flex-wrap">
        {/* Mode first, and as an icon rather than a spelled-out chip: it is
            the same glyph the picker showed a moment ago, it costs a fraction
            of the width on a phone, and the tooltip still spells it out. Icon
            and position are one unit — in sequential mode the count is that
            mode's own state — so they never break apart from each other. */}
        <div
          class={`flex items-center gap-1.5 shrink-0 ${STRATEGY_ICONS[strategy].color}`}
          title={seqPos > 0
            ? t('study.strategy.sequentialWithPos', { pos: seqPos, total: ctxTotal })
            : t(STRATEGY_LABEL_KEYS[strategy])}
        >
          <StrategyIcon size={16} />
          {seqPos > 0 && <span class="text-xs font-mono tabular-nums">{seqPos}/{ctxTotal}</span>}
        </div>
        <span class="section-title">{t('study.header', { deck: deckName })}</span>
        <span class="text-xs text-dim">{t('study.context')} <span class="text-primary">{ctxName}</span></span>
        {excludedByCtx > 0 && (
          <span class="text-xs text-warn">{t('study.excludedByContext', { n: excludedByCtx })}</span>
        )}
      </div>
      <span class="text-xs font-mono text-muted shrink-0">{t('study.mastery')}: {mastered}/{ctxTotal}</span>
    </div>
  );

  // For the moment the next card takes the place of a deleted one.
  if (gone) return <div class="flex flex-col h-full">{topBar}</div>;

  if (!card) {
    return (
      <div class="flex flex-col h-full view-enter">
        {topBar}
        <div class="flex-1 overflow-y-auto p-6">
          <div class="flex flex-col items-center justify-center h-full gap-4 text-center">
            <div class="text-success flex"><CheckIcon size={32} /></div>
            <h2 class="text-xl font-semibold text-success">{t('study.complete.title')}</h2>
            <button class="btn-primary mt-2" onClick={leave}>{leaveLabel}</button>
          </div>
        </div>
      </div>
    );
  }


  /** Read-only, and shared by the attachment list and the button in the
   *  opening-bars heading: both have to open a score the same way. Starring a
   *  version is the one thing a review may still write — it is a viewing
   *  preference, not a change to the card. */
  const studyAttachmentOptions: AttachmentListOptions = {
    attachments: card.content.attachments,
    card,
    editable: false,
    // Found by identity, not by position alone: see locatePresetHolder.
    onSetAudioPresets: (i, id, presets, defaultId) => mutate(s => {
      const atts = s.cards[cardId!]?.content.attachments;
      const att = atts && locatePresetHolder(atts, i, id);
      if (att) writeAudioPresets(att, presets, defaultId);
    }),
    onSetPreferredIndex: (i, index) => mutate(s => {
      const att = s.cards[cardId!]?.content.attachments[i];
      if (att && att.type === 'file') {
        if (index === undefined) delete att.preferredIndex; else att.preferredIndex = index;
      }
    }),
    // The Play-along's take, kept: playing along is a way to review
    // (2026-11-01, the user) — added and uploaded as on the card's page.
    onKeepRecording: (a) => mutate(s => { s.cards[cardId!]?.content.attachments.push(a); })
      .then(() => uploadAttachmentSoon(a)),
  };

  return (
    <div class="flex flex-col h-full view-enter">
      {topBar}
      <div class="flex-1 overflow-y-auto p-6">
        <div class="space-y-6">

          <div data-tour="study-card">
            <div class="flex items-center justify-between">
              <h2 class="text-xl font-semibold text-primary">{card.name}</h2>
              <button class="btn-ghost text-xs" onClick={() => navigate({ view: 'card', cardId: card.id, contextDeckId: contextDeckId ?? undefined })}>{t('study.viewCard')}</button>
            </div>
            {(() => {
              const cardDeckIds = decksContainingCard(card.id, user);
              if (cardDeckIds.length === 0) return null;
              return (
                <div class="flex flex-wrap items-center gap-1.5 mt-1.5">
                  {cardDeckIds.map(dId => {
                    const deck = user.decks[dId]; if (!deck) return null;
                    return (
                      <span
                        key={dId}
                        class="deck-pin"
                        {...PRESSABLE}
                        onClick={() => navigate({ view: 'deck', deckId: dId })}
                      >
                        {deck.name}
                      </span>
                    );
                  })}
                </div>
              );
            })()}
          </div>

          <div class="space-y-2">
            <p class="text-xs text-dim text-center">{t(ratedEntry ? 'study.ratedHint' : 'study.ratingHint')}</p>
            <div class={RATING_GRID} data-tour="study-ratings">
              {RATINGS.map((b) => { const { rating, key, shortcut } = b; return (
                <button
                  key={rating}
                  // Ringed in its own colour: the one given on this visit; the
                  // others muted.
                  class={ratingButtonClass(b, ratedEntry?.rating)}
                  aria-pressed={ratedEntry ? ratedEntry.rating === rating : undefined}
                  title={`${t(key)} [${shortcut}]`}
                  onClick={() => logRating(rating)}
                >
                  <RatingLabel rating={rating} />
                </button>
              ); })}
            </div>
            {ratedEntry && (
              // Neutral at rest: the rating just given is put back in one tap,
              // so it goes at once and is not dressed as a deletion that costs.
              <button class="btn-ghost py-1.5 text-xs w-full hover:text-danger" onClick={deleteRating}>
                {t('study.deleteReview')}
              </button>
            )}
            {/* Greys out rather than disappears while a single candidate is
                left, which is a passing state worth showing. */}
            <button class="btn-ghost py-1.5 text-xs w-full" disabled={!canSkip} title={t('study.skipTitle')} onClick={skipCard}>
              {t('study.skip')}
            </button>
          </div>

          {card.tags.length > 0 && (
            <div class="space-y-2">
              <span class="section-title">{t('card.section.tags')}</span>
              <div class="flex flex-wrap items-center gap-1.5">
                {card.tags.map(tag => (
                  <span key={tag} class="chip">
                    <TagText tag={tag} />
                  </span>
                ))}
              </div>
            </div>
          )}

          {/* ── Pinned notes ── their text right under the tags, as on the card page (2026-12-15, the user: on a
          question card, the note IS the card). The rest of the content further
          down, in its own section. */}
          {hasPinnedNotes(card.content.attachments) && (
            <AttachmentList options={{ ...studyAttachmentOptions, part: 'pinned' }} />
          )}

          {/* A set's tunes, between the notes and the attachments — the same
              slot the card page gives them, so the two screens read alike.
              The list sits right above the score it explains: the fused ABC
              is an attachment, and knowing which tunes it strings together
              is what makes it readable. Read-only here: the type selector
              stays out of study, but the definition belongs. */}
          {isTuneset(card) && (card.tunes ?? []).length > 0 && (
            <div class="space-y-2">
              <span class="section-title">{t('card.section.tunes')}</span>
              <CardRefList refs={card.tunes ?? []} editable={false} onRemove={() => {}} onReorder={() => {}} glyph={<TuneIcon size={12} />} />
            </div>
          )}

          {/* The opening bars, when the user asked for them in study too.
              Under the tune list, above the score: it answers "how does this
              start" for someone who has just been shown the name. */}
          {/* The score is one tap away in a review too — and MORE useful here
              than on the card page: the whole point of a review is to find out
              whether you still have the tune, and the answer to "not quite" is
              to read it. Read-only, like everything else on this screen. */}
          <IncipitRow
            card={card}
            where="study"
            onOpenScore={hasScore(card.content.attachments) ? () => openCardScore(studyAttachmentOptions) : undefined}
          />

          {/* The set's own card travels in the options above, without which a
              generated score cannot be built: it stores only the intent, so a
              list that does not get the card shows the placeholder entry as-is
              — named "ABC", and empty. `editable: false` still keeps the "add
              a generated score" action out of study. */}
          {card.content.attachments.length > 0 && (
            <AttachmentList options={studyAttachmentOptions} />
          )}

          {(() => {
            const work   = user.cardWorks[`${profileId}:${cardId}`];
            const sorted = work ? [...work.history].sort((a, b) => a.ts - b.ts) : [];
            if (sorted.length === 0) return null;
            const countKey = sorted.length === 1 ? 'card.section.reviewHistoryCount' : 'card.section.reviewHistoryCountPlural';
            return (
              <div class="space-y-2">
                <div class="section-title">{t(countKey, { count: sorted.length })}</div>
                <ReviewSquares entries={sorted} />
              </div>
            );
          })()}

        </div>
      </div>
    </div>
  );
}
