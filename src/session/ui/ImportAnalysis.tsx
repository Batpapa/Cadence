import type { ComponentChild } from 'preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { t } from '../../services/i18nService';
import type { AppContext } from '../../types';
import type { ImportSession, ImportProgress } from '../importSession';
import type { Detection } from '../model';
import { DetectionCard, type DetectionCardOptions } from './DetectionCard';
import { finishingTrackerFor } from './finishingModal';
import { TunesetDetectionCard, FeedList, feedItems, feedChains } from './TunesetDetectionCard';
import { AnalysisViewBar } from './AnalysisViewBar';
import { analysisView, analysisStudy, showsDetails, showsEditing, showsFocus, showsNotes } from './analysisView';
import { notesInAnalysis } from '../detections';
import { FocusView, useFeedFocus } from './FocusView';
import { recordOf } from '../tunesets';
import { useAutoFollowScroll } from './domInterop';
import { fmtLongTime, TitleRow, DateRow, indexProgressText, fmtEta, CardsUnreachableLine } from './sessionUiShared';
import { repinSessionDate } from './reviewRetarget';
import { showDetectionTempo } from './LiveTempo';
import { AnalysisFolderPicker } from './AnalysisFolderPicker';
import { importPlaybackWarn } from '../sessionStore';
import { canPlayFile } from '../audio/sources';
import { useThrottled } from './throttle';
import { InlineStatus } from '../../components/ui';
import { deckPins } from '../../components/deckPins';

// ── Screen: file import ───────────────────────────────────────────────────────
// Turns an audio file into a full session: same recognition pipeline as live,
// faster than real time, with progress + ETA. The detection feed reuses the
// live cards — watching them appear in accelerated time is the point.
//
// `imp.setCallbacks({...})` is a single-registration API (each call REPLACES
// the previous callbacks, not additive) — this component is the ONE place
// that calls it, fanning updates out to local state.
//
// Uses <DetectionCard> directly as JSX. Earlier
// versions of this component mounted them via a synchronous Preact render()
// call from inside a useMemo instead — reentrant (a render() call during
// another component's own render pass) and it corrupted Preact's hooks
// bookkeeping: crashed with "Cannot read properties of null (reading
// '__H')" the moment the next hook ran. Direct JSX has no such hazard —
// don't reintroduce a render()-in-render() shortcut here.

interface ImportAnalysisProps {
  imp: ImportSession;
  ctx: AppContext;
  onOpenCard: (cardId: string) => void;
}

export function ImportAnalysis({ imp, ctx, onOpenCard }: ImportAnalysisProps) {
  const feedAnchorRef = useRef<HTMLDivElement>(null);

  const [cancelling, setCancelling] = useState(false);
  const [statusText, setStatusText] = useState(() => {
    const phase = imp.getPhase();
    if (phase === 'decoding') return t('sessions.decoding');
    if (phase === 'analyzing') return '';
    // remounted mid-step: its words until the next progress tick
    if (phase === 'extracting') return t('sessions.extractingAudio');
    if (phase === 'checking') return t('sessions.checkingAudio');
    if (phase === 'repairing') return t('sessions.repairingAudio');
    return t('sessions.initializing');
  });
  /** The status line is an error: an explicit flag, where one used to be told
   *  apart by a leading ⚠ in the same grey as the progress lines. Any later
   *  status replaces it, as any later text replaced the ⚠ one. */
  const [statusError, setStatusError] = useState(false);
  const [progress, setProgress] = useState<{ analyzedS: number; totalS: number; etaS: number | null }>({ analyzedS: 0, totalS: 0, etaS: null });
  const [annotations, setDetections] = useState<Detection[]>(() => (imp.getPhase() === 'analyzing' ? imp.getDetections() : []));
  // Apart from the status line, which the next step overwrites: it holds for
  // the whole analysis.
  const [cardsUnreachable, setCardsUnreachable] = useState(() => imp.cardsUnreachable);

  // There was an <audio> here, playing a detection's slice straight from the
  // file while the analysis ran. It went on 2026-09-20 with the rest of the
  // acting-on-a-detection controls — see the note above cardOpts.
  //
  // `importPlaybackWarn` outlived it on purpose: whether the browser can open
  // this file at all is still worth saying early, because the summary is about
  // to need it.

  // Analysis emits a window roughly every 60ms — both feeds below would
  // otherwise re-render this screen a dozen-plus times a second. The session
  // itself still receives every event; only the redraw is coalesced.
  //
  // The progress bar reads smoothly at this rate rather than stepping, because
  // its `transition-[width] duration-200` very nearly bridges the 250ms between
  // updates. Change one and look at the other.
  const onProgress = useThrottled((p: ImportProgress) => setProgress(p));
  const onDetections = useThrottled((all: Detection[]) => setDetections(all));

  // Every status but the error goes through here, so that one clears the flag.
  const showStatus = (text: string) => { setStatusError(false); setStatusText(text); };

  useEffect(() => {
    imp.setCallbacks({
      onPhase: (phase) => {
        if (phase === 'initializing') showStatus(t('sessions.initializing'));
        else if (phase === 'decoding') showStatus(t('sessions.decoding'));
        else if (phase === 'analyzing') showStatus('');
        else if (phase === 'extracting') showStatus(t('sessions.extractingAudio'));
        else if (phase === 'checking') showStatus(t('sessions.checkingAudio'));
        else if (phase === 'repairing') showStatus(t('sessions.repairingAudio'));
      },
      onIndexProgress: p => showStatus(indexProgressText(p)),
      onCardsUnreachable: setCardsUnreachable,
      // Runs before the analysis, so this is what the screen shows while
      // nothing else is happening yet. Its cost follows the size of the file,
      // so on a long video it is worth a number.
      onExtractProgress: (ratio) => showStatus(t('sessions.extractingAudio') + ` ${Math.round(ratio * 100)}%`),
      // A WebM with holes, repaired before the analysis: its cost follows the
      // length of the recording, so it is worth a number too.
      onRepairProgress: (ratio) => showStatus(t('sessions.repairingAudio') + ` ${Math.round(ratio * 100)}%`),
      // A video's audio, extracted. Nothing on this screen plays it any more,
      // but it settles the warning below — an m4a or a WAV opens where the
      // video it came from did not, and the summary is where that will matter.
      onPlaybackFile: (file) => { importPlaybackWarn.value = !canPlayFile(file); },
      onProgress,
      onDetections: (_events, all) => onDetections(all),
      onFinishing: finishingTrackerFor(imp),
      onError: (message) => { setStatusText(message); setStatusError(true); },
    });
    // First render happens just before start() (phase 'idle'), or as a
    // re-entry after the modal was closed and reopened mid-import — matches
    // the lazy useState initializers above, this just covers a genuine
    // re-entry racing with a phase change between mount and this effect.
    if (imp.getPhase() === 'analyzing') setDetections(imp.getDetections());
    setCardsUnreachable(imp.cardsUnreachable);
    // eslint-disable-next-line
  }, []);

  // ── An analysis in progress is watched, not worked on ─────────────────────
  // Listening to a detection, adjusting its bounds, cutting a clip from it,
  // attaching that clip to a card and deleting it all left this screen on
  // 2026-09-20, together with the same five on the live one. They live in the
  // summary, which opens as soon as the analysis is done.
  //
  // The rule came from live recording, where it is a physical fact: playing
  // the session back into the room while the room is being recorded feeds the
  // sound into the recogniser. It holds here for a plainer reason — these
  // actions all rest on bounds the user has had no chance to check, and a clip
  // of an unchecked span is a clip of the wrong thing. One rule for both
  // screens beats two screens that each allow something different.
  //
  // What stays is everything that describes rather than acts: the tune's name
  // and score, its sheet preview, adding it to the library, the heart, the
  // alternatives picker — and logging a practice, which claims only that the
  // tune was played and needs no listening back.

  // The analysis views and "Study", as on the live feed (2026-10-30).
  const view = analysisView.value;
  const details = showsDetails(view);
  // The notes on the cards, as the finished analysis shows them.
  const cardNotes = notesInAnalysis(ctx.user) && showsNotes(view);
  const editing = showsEditing(view);
  const study = analysisStudy.value;
  // While it runs, the finalized detections only (2026-12-10, the user): an
  // import reads faster than the music, so an open or consolidating one went
  // by in a blink with a certainty that still moved — and an import has no
  // tune trackers to show what is heard now. At its end they all are. The
  // screen only: what the analysis keeps is the engine's whole list.
  // (memoized: the feed's auto-scroll follows this array)
  const shown = useMemo(() => annotations.filter(a => a.finalized), [annotations]);
  const focus = useFeedFocus(shown);

  const cardOpts: DetectionCardOptions = {
    ctx,
    details,
    study,
    onOpenCard,
    unrefined: ann => imp.unrefinedBounds(ann.id),
    onCardAdded: () => setDetections(imp.getDetections()),
    getPinnedDeckIds: () => deckPins('analyser'),
    onToggleLike: (id) => { imp.toggleLike(id); setDetections(imp.getDetections()); },
    onEditNotes: (id, notes) => { imp.setNotes(id, notes); setDetections(imp.getDetections()); },
    showNotes: cardNotes,
    onSelectAlternate: (id, pick) => { imp.selectAlternate(id, pick); setDetections(imp.getDetections()); },
    onAddManualAlternate: (id, tune) => { imp.addManualAlternate(id, tune); setDetections(imp.getDetections()); },
    onRemoveManualAlternate: (id, tuneId) => { imp.removeManualAlternate(id, tuneId); setDetections(imp.getDetections()); },
    getLatestDetection: (id) => imp.getDetections().find(a => a.id === id),
    // From the readings so far; saved with the detection at the end.
    tempoOf: ann => imp.tempoCache.get(ann, imp.novelty),
    onTempo: ann => showDetectionTempo(ann, { novelty: () => imp.novelty, cache: imp.tempoCache }),
    // Logging a practice needs a date, nothing more — a detection still
    // consolidating, or even open, can be rated (2026-10-10, see LiveSession).
    // The date is the one the file's own modification time guessed, editable
    // in the row above.
    clock: imp.clock,
    sessionId: imp.sessionId,
  };

  // Not in the Focus view — see LiveSession's.
  useAutoFollowScroll(feedAnchorRef, [showsFocus(view) ? null : shown]);

  const pct = progress.totalS > 0 ? Math.min(100, (progress.analyzedS / progress.totalS) * 100) : 0;

  return (
    <>
      <TitleRow
        getName={() => imp.name}
        getDefaultName={() => imp.defaultName()}
        onRename={(val) => { imp.name = val; }}
        onDelete={() => imp.cancel({ discard: true })}
      />
      {/* Same as the live screen: where it will be filed is decided while the
          analysis runs, not afterwards. */}
      <AnalysisFolderPicker ctx={ctx} sessionId={imp.sessionId} />
      <DateRow
        getDate={() => imp.dateOverride}
        setDate={(date) => {
          const previousDate = imp.dateOverride;
          imp.dateOverride = date;
          // A practice can already have been logged from this feed, and it is
          // filed at this date plus where the tune ended — so the date moving
          // moves it too. Same call the summary makes (2026-09-23).
          void repinSessionDate(
            ctx,
            { id: imp.sessionId, date, pauses: imp.pauses, pauseDurations: imp.pauseDurations },
            imp.getDetections(),
            previousDate,
          ).then(moved => { if (moved) setDetections(imp.getDetections()); });
        }}
      />

      {/* Pinned like the live screen's bar and the finished analysis's
          transport — see LiveSession.tsx for the three classes that make it
          hold. */}
      <div class="sticky top-0 z-10 bg-bg -mx-6 px-6 pt-3 pb-3">
        <AnalysisViewBar />
        <div class="flex items-center gap-3 p-3 mt-3 rounded-lg border border-border bg-bg">
          <span class="text-xs font-mono text-muted shrink-0 tabular-nums">{fmtLongTime(progress.analyzedS)} / {fmtLongTime(progress.totalS)}</span>
          <div class="relative flex-1">
            <div class="h-1.5 rounded-full bg-elevated overflow-hidden">
              <div class="h-full bg-accent transition-[width] duration-200" style={{ width: `${pct}%` }} />
            </div>
            {/* The time left, right under the bar and centred on it, in the
                room the row already has below it (2026-10-30, the user's
                call): out of the flow, so it moves nothing and saves the line
                it used to take under the bar's box. */}
            {progress.etaS !== null && (
              <p class="absolute inset-x-0 top-full mt-1 text-2xs leading-none text-dim text-center whitespace-nowrap">
                {t('sessions.etaRemaining', { eta: fmtEta(progress.etaS) })}
              </p>
            )}
          </div>
          {/* Not red: cancelling stops the work and still offers to keep what
              was recognised (importSession.ts, discardOnCancel). Deleting the
              analysis outright is the title's bin, which asks first. */}
          <button
            class="btn-outline shrink-0"
            disabled={cancelling}
            onClick={() => { setCancelling(true); imp.cancel(); }}
          >
            {t('common.cancel')}
          </button>
        </div>
      </div>

      {/* Nothing kept for it while it says nothing (the user, 2026-12-06). */}
      {statusText && (statusError
        ? <InlineStatus tone="error" class="mt-2 justify-center">{statusText}</InlineStatus>
        : <p class="text-xs text-dim mt-2 text-center whitespace-pre-line">{statusText}</p>)}
      <CardsUnreachableLine count={cardsUnreachable} />
      {importPlaybackWarn.value && <p class="text-xs text-warn mt-2 text-center">{t('sessions.playbackUnsupported')}</p>}

      {/* `analysis-list`: see the summary's. */}
      <div ref={feedAnchorRef} class="analysis-list mt-3 space-y-2">
        {(() => {
          // The sets as they form — see LiveSession's feed.
          const feed = feedItems(shown, imp);
          // The table only when there is a set to show: never asked, nothing
          // is saved with the analysis (the sets off).
          const table = feed.items.some(x => x.kind === 'chain') ? imp.getTunesets() : [];
          // The list's sets and the Focus view's, one card.
          const renderSet = (chain: Detection[], children: ComponentChild, position?: { at: number; of: number }) => (
            <TunesetDetectionCard
              key={`set-${chain[0]!.id}`}
              chain={chain}
              opts={{
                ctx,
                session: { id: imp.sessionId, name: '', date: null, duration: feed.duration },
                onOpenCard,
                getPinnedDeckIds: () => deckPins('analyser'),
                onChanged: () => setDetections(imp.getDetections()),
                record: recordOf(table, chain),
                onToggleLike: (r) => { imp.toggleSetLike(r.id); setDetections(imp.getDetections()); },
                onEditNotes: (r, notes) => { imp.setSetNotes(r.id, notes); setDetections(imp.getDetections()); },
                showNotes: cardNotes,
                clock: imp.clock,
                details,
                study,
                position,
              }}
            >
              {children}
            </TunesetDetectionCard>
          );
          if (showsFocus(view)) {
            return (
              <FocusView
                anns={shown}
                spot={focus.spot}
                chains={feedChains(feed)}
                renderCard={(ann, note) => <DetectionCard key={ann.id} ann={ann} opts={{ ...cardOpts, focus: true, focusNote: note }} />}
                renderSet={renderSet}
                onGo={focus.onGo}
                feed={{ kind: 'import', latest: focus.latest, onBack: focus.onBack }}
              />
            );
          }
          return (
            <FeedList
              feed={feed}
              renderAnn={ann => <DetectionCard key={ann.id} ann={ann} opts={cardOpts} />}
              renderSet={renderSet}
              onSetOpens={editing ? (id, opens) => { imp.setOpensSet(id, opens); setDetections(imp.getDetections()); } : undefined}
            />
          );
        })()}
      </div>
    </>
  );
}
