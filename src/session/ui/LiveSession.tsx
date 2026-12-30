import type { ComponentChild } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { t } from '../../services/i18nService';
import { describeFailure } from '../../services/networkRequest';
import { routeSignal } from '../../store';
import { listDraftSessions, loadSessionAudio } from '../db';
import type { AppContext } from '../../types';
import { isTouchPrimaryDevice, isAppleTouchDevice } from '../../services/device';
import { isNative } from '../../native/platform';
import { offersPlayApp, PLAY_STORE_URL } from '../../components/installOffer';
import { PlayIcon, PauseIcon, StopIcon } from '../../components/icons';
import { IconButton, InlineStatus } from '../../components/ui';
import { alertModal } from '../../components/modal';
import { deckPins } from '../../components/deckPins';
import type { LiveSession as LiveSessionEngine, LiveSessionPhase } from '../liveSession';
import type { Detection } from '../model';
import { approxTempo } from '../tempoSummary';
import { DetectionCard, type DetectionCardOptions } from './DetectionCard';
import { finishingTrackerFor } from './finishingModal';
import { TunesetDetectionCard, FeedList, feedItems, feedChains } from './TunesetDetectionCard';
import { AnalysisViewBar } from './AnalysisViewBar';
import { analysisView, analysisStudy, showsDetails, showsEditing, showsFocus, showsNotes } from './analysisView';
import { notesInAnalysis, easterEggsOn } from '../detections';
import { FocusView, useFeedFocus } from './FocusView';
import { recordOf } from '../tunesets';
import { useAutoFollowScroll } from './domInterop';
import { fmtLongTime, indexProgressText, TitleRow, CardsUnreachableLine } from './sessionUiShared';
import { AnalysisFolderPicker } from './AnalysisFolderPicker';
import { LiveBackupIndicator } from './LiveBackupIndicator';
import { showDetectionTempo } from './LiveTempo';
import { generatedSessionName } from '../sessionNaming';
import { setActiveLive, lastLiveDump } from '../sessionStore';
import { fmtDateTime } from '../../services/dateFormat';
import { runLevelMeter } from '../../components/levelMeter';
import { PulseDot } from '../../components/pulseDot';
import { TuneEffects, playingEffect } from './tuneEffects/tuneEffects';

// ── Screen: live recording ───────────────────────────────────────────────────
// Uses <DetectionCard> directly as JSX, never the detectionCard()
// bridge — see ImportAnalysis.tsx's
// header doc for why (reentrant render() during this component's own render
// pass corrupts Preact's hooks bookkeeping).
//
// The chrono and VU meter are updated by direct DOM writes to refs (rAF loop
// + 1s interval), not Preact state — mirrors the original imperative code's
// own choice: re-rendering the whole tree at 60fps for a width/text change
// would be wasted work.
//
// live.setCallbacks({...}) is a single-registration API (each call REPLACES
// the previous callbacks) — this component is the ONE place that calls it.

/** A hole in the sound shorter than this is not worth a word. */
const GAP_SAID_FROM_S = 2;
const GAP_SHOWN_MS = 8000;

interface LiveSessionScreenProps {
  live: LiveSessionEngine;
  ctx: AppContext;
  onOpenCard: (cardId: string) => void;
}

export function LiveSessionScreen({ live, ctx, onOpenCard }: LiveSessionScreenProps) {
  const feedAnchorRef = useRef<HTMLDivElement>(null);
  const chronoRef = useRef<HTMLSpanElement>(null);
  const vuFillRef = useRef<HTMLDivElement>(null);

  const effectiveDate = () => new Date(live.beganAt).toISOString();

  const [phase, setPhase] = useState<LiveSessionPhase>(() => live.getPhase());
  const [dateText, setDateText] = useState(() => fmtDateTime(effectiveDate(), { seconds: true }));
  // `error`: an explicit flag, where a failure used to be told apart by a
  // leading ⚠ written in the same grey as the progress lines.
  const [initStatus, setInitStatusState] = useState(() => ({ text: live.getPhase() === 'initializing' ? t('sessions.initializing') : '', error: false }));
  const setInitStatus = (text: string, error = false) => setInitStatusState({ text, error });
  const [annotations, setDetections] = useState<Detection[]>(() => live.getDetections());
  const [stateZoneText, setStateZoneText] = useState('');
  const [abcTickerText, setAbcTickerText] = useState('');
  /** The seconds of sound last found missing (onLiveGap), while said. */
  const [gapS, setGapS] = useState<number | null>(null);
  const [stopping, setStopping] = useState(false);
  const [autoPaused, setAutoPaused] = useState(() => live.autoPaused);
  const [micLost, setMicLost] = useState(() => live.micLost);
  // Apart from the status line, cleared once recording: it holds for the
  // whole recording.
  const [cardsUnreachable, setCardsUnreachable] = useState(() => live.cardsUnreachable);
  /** It goes on from a finished analysis (resumedSession.ts). */
  const resumed = live.analysisId !== live.sessionId;


  // Declared above the callback registration below, which needs it: the
  // browser's own "Stop sharing" button has to land on exactly the same path
  // as this screen's Stop button.
  const onStopClick = async () => {
    setStopping(true);
    try {
      const session = await live.stop();
      lastLiveDump.value = { sessionId: session.id, windows: [...live.windows] };
      setActiveLive(null);
      ctx.navigate({ view: 'sessions', sessionId: session.id });
      // A resumed one that could not be put at the end of its analysis.
      if (resumed && session.id !== live.analysisId) alertModal(t('sessions.resumeAnalysis.apart.title'), t('sessions.resumeAnalysis.apart.message'));
    } catch (err) {
      // Read before the library is on screen: its recovery pass takes the draft.
      const recoverable = await listDraftSessions().then(all => all.some(d => d.id === live.sessionId), () => false);
      setActiveLive(null);
      // To the library, whose recovery pass takes over at once — and says
      // what is wrong when it fails too (RecoveryFailureModal.tsx): nothing
      // said here, a second dialog over that one. Unless nothing is left for
      // it to recover.
      const route = routeSignal.value;
      if (route.view !== 'sessions' || route.sessionId) ctx.navigate({ view: 'sessions' });
      if (!recoverable) alertModal(t('sessions.stopFailed.title'), t('sessions.stopFailed.message', { reason: describeFailure(err, words => words) }));
    }
  };

  /** The bin. A delete that fails leaves the draft, which the library's
   *  recovery pass brings back: said, rather than a screen stuck. */
  const onDelete = async () => {
    setStopping(true);
    try {
      await live.cancel();
    } catch (err) {
      alertModal(t('sessions.cancelFailed.title'), t('sessions.cancelFailed.message', { reason: describeFailure(err, words => words) }));
    }
    setActiveLive(null);
    // Back to the analysis, as it was.
    if (resumed) ctx.navigate({ view: 'sessions', sessionId: live.analysisId });
  };

  useEffect(() => {
    live.setCallbacks({
      onPhase: (p) => {
        setPhase(p);
        if (p === 'recording') {
          setInitStatus('');
          setDateText(fmtDateTime(effectiveDate(), { seconds: true })); // startedAt is now the real value
        }
      },
      onIndexProgress: (p) => setInitStatus(indexProgressText(p)),
      onCardsUnreachable: setCardsUnreachable,
      onWindow: (result, abc) => {
        const hasOpen = live.getDetections().some(a => a.end === null);
        if (hasOpen) setStateZoneText('');
        else if (result.empty) setStateZoneText(t('sessions.listening'));
        else setStateZoneText(t('sessions.recognizing'));
        setAbcTickerText(abc ?? '');
      },
      onDetections: (_events, all) => setDetections(all),
      onFinishing: finishingTrackerFor(live),
      onError: (message) => setInitStatus(message, true),
      // The capture died under us — browser's own "Stop sharing", the shared
      // tab closed, a microphone unplugged. Save rather than discard: what was
      // recognised is real and the audio is already on disk, so this is a
      // Stop, not a Cancel. Nothing further can be captured, so there is no
      // decision left for the user to make and nothing to ask them.
      onSourceEnded: () => {
        setInitStatus(t('sessions.sourceEnded'));
        void onStopClick();
      },
      // The Android notification's Stop, possibly pressed on the lock screen:
      // the same path as this screen's button, summary included.
      onStopRequested: () => { void onStopClick(); },
      onAutoPause: setAutoPaused,
      onMicLost: setMicLost,
      onLiveGap: seconds => { if (seconds >= GAP_SAID_FROM_S) setGapS(seconds); },
    });
    setAutoPaused(live.autoPaused);
    setMicLost(live.micLost);
    setCardsUnreachable(live.cardsUnreachable);
    // Re-entry (modal closed and reopened, or navigated away and back) while
    // a phase-changing event happened between the lazy useState initializers
    // above and this effect committing.
    const p = live.getPhase();
    setPhase(p);
    if (p === 'recording' || p === 'paused') setDetections(live.getDetections());
    else if (p === 'initializing') setInitStatus(t('sessions.initializing'));
    // Failed before this screen listened (a microphone refused at once): the
    // reason was kept, not lost with the callback that had no listener.
    else if (p === 'error' && live.lastError) setInitStatus(live.lastError, true);
    // eslint-disable-next-line
  }, []);

  // Chrono + VU meter: direct DOM writes via refs, gated on `phase` alone —
  // idempotent by construction (effect re-runs and its own cleanup tears down
  // the previous loop first), matching the original startTimers/stopTimers
  // pair being safe to call again on resume without leaking a second one.
  useEffect(() => {
    if (chronoRef.current) chronoRef.current.textContent = fmtLongTime(live.getElapsedMs() / 1000);
    if (phase !== 'recording') return;
    const stopMeter = runLevelMeter(() => vuFillRef.current, () => live.getLevel());
    const chronoId = window.setInterval(() => {
      if (chronoRef.current) chronoRef.current.textContent = fmtLongTime(live.getElapsedMs() / 1000);
    }, 1000);
    return () => { clearInterval(chronoId); stopMeter(); };
  }, [phase]);

  // #17: a hole in the recording, as the recognition measured it — until
  // 2026-12-29 a guess, any stay in the background of more than 2 s. Said for
  // a few seconds from when the page is in view.
  useEffect(() => {
    if (gapS === null) return;
    let timeoutId = 0;
    const onVisibility = () => {
      clearTimeout(timeoutId);
      if (!document.hidden) timeoutId = window.setTimeout(() => setGapS(null), GAP_SHOWN_MS);
    };
    onVisibility();
    document.addEventListener('visibilitychange', onVisibility);
    return () => { document.removeEventListener('visibilitychange', onVisibility); clearTimeout(timeoutId); };
  }, [gapS]);

  // An iPad with a trackpad or a keyboard case reads as a mouse device, and
  // suspends a page in the background like any iPad.
  const isTouchPrimary = isTouchPrimaryDevice() || isAppleTouchDevice();
  const native = isNative();

  // ── Nothing here acts on the recording while it is being made ─────────────
  // Adjusting a bound, cutting a clip, attaching one to a card and deleting a
  // detection all left this screen on 2026-09-20, and none of them is coming
  // back: they belong to the summary, which opens the moment the recording
  // stops.
  //
  // The reason is the microphone. Being sure of a bound means LISTENING around
  // it — and playing the session back into the room while the room is being
  // recorded feeds the sound straight into the recogniser. There is no version
  // of "listen to what you are recording" that does not corrupt the thing
  // being recorded. And a bound nobody could check is a bound nobody should be
  // cutting a clip on: the clip controls went with it, because a clip of an
  // unverified span is a clip of the wrong thing.
  //
  // Logging a review stays. It claims only that the tune was played, which
  // needs no listening back — see sessionStartMs below.

  // One object for the whole feed, not one per detection: with the four
  // recording-time controls gone, nothing left here differs from one card to
  // the next.
  // The analysis views and "Study" hold here too (2026-10-30): this is an
  // analysis being made. The editor view has little to add on a feed — only
  // the set marks.
  const view = analysisView.value;
  const details = showsDetails(view);
  // The notes on the cards, as the finished analysis shows them.
  const cardNotes = notesInAnalysis(ctx.user) && showsNotes(view);
  const editing = showsEditing(view);
  const study = analysisStudy.value;
  const focus = useFeedFocus(annotations);

  const cardOpts: DetectionCardOptions = {
    ctx,
    details,
    study,
    onOpenCard,
    unrefined: ann => live.unrefinedBounds(ann.id),
    onCardAdded: () => setDetections(live.getDetections()),
    // Logging a practice needs a date, nothing more: a tune can be rated —
    // and confirmed — while it is still playing (2026-10-10, group feedback),
    // which is when it is in the ear. Waiting for the decoder to converge
    // means the moment has passed. See DetectionCard for where such a rating
    // is filed, and detectionState.ts for what a confirmation holds to.
    clock: live.clock,
    sessionId: live.sessionId,
    getPinnedDeckIds: () => deckPins('analyser'),
    onToggleLike: (id) => { live.toggleLike(id); setDetections(live.getDetections()); },
    onEditNotes: (id, notes) => { live.setNotes(id, notes); setDetections(live.getDetections()); },
    showNotes: cardNotes,
    onSelectAlternate: (id, pick) => { live.selectAlternate(id, pick); setDetections(live.getDetections()); },
    onAddManualAlternate: (id, tune) => { live.addManualAlternate(id, tune); setDetections(live.getDetections()); },
    onRemoveManualAlternate: (id, tuneId) => { live.removeManualAlternate(id, tuneId); setDetections(live.getDetections()); },
    getLatestDetection: (id) => live.getDetections().find(a => a.id === id),
    // The trackers' evidence bars and the provisional name (in memory only).
    liveLook: ann => live.lookFor(ann),
    // Shown with the "BPM" switch (DetectionCard reads it).
    tempoOf: ann => {
      const own = live.ownOf(ann);
      return own ? live.tempoCache.get(own, live.novelty) : ann.quaverRate ? { rate: ann.quaverRate, approx: approxTempo(ann) } : null;
    },
    onTempo: ann => {
      const own = live.ownOf(ann);
      if (own) showDetectionTempo(own, { novelty: () => live.novelty, cache: live.tempoCache });
      else if (live.keepAudio) showDetectionTempo(ann, { audio: () => loadSessionAudio(live.analysisId) });
    },
  };
  const optsOf = (ann: Detection): DetectionCardOptions => ({ ...cardOpts, sessionId: live.ratedIn(ann.id) });

  // Not in the Focus view: one card, which a scroll to the bottom would only
  // push up under the pinned bar.
  useAutoFollowScroll(feedAnchorRef, [showsFocus(view) ? null : annotations]);

  const paused = phase === 'paused';
  /** Nothing recorded so far — given up included, while its draft is erased:
   *  a Stop in Cancel's place took the second tap of a double one. */
  const starting = phase === 'initializing' || !live.startedAt;

  const onPauseClick = () => {
    if (phase === 'recording') void live.pause();
    // On an iPhone the resume reopens the microphone, which can be refused;
    // the recording stays paused then, everything so far kept.
    else if (phase === 'paused') void live.resume().catch(() => alertModal(t('sessions.resume'), t('sessions.resumeMicFailed')));
  };

  return (
    <>
      <TitleRow
        getName={() => live.name}
        getDefaultName={() => generatedSessionName(live.sourceKind === 'device' ? 'device' : 'live', effectiveDate(), live.nameTemplate)}
        onRename={(val) => live.rename(val)}
        // No explicit "go back to the library" call needed: sessions.tsx
        // reads activeLive reactively, so clearing it alone switches the
        // screen on its own.
        onDelete={() => { void onDelete(); }}
        // Only what was added since: the analysis stays.
        deleteTexts={resumed ? {
          label: t('sessions.resumeAnalysis.drop.label'), title: t('sessions.resumeAnalysis.drop.title'),
          message: t('sessions.resumeAnalysis.drop.message'), confirm: t('sessions.resumeAnalysis.drop.confirm'),
        } : undefined}
      />
      {/* Where it will be filed, decided while it records. The tree only holds
          the id, so pointing it at a recording that has not been saved yet is
          harmless: every read filters against the analyses that actually exist
          (sessionTree.ts), and the entry comes to life the moment this one is
          finalized. */}
      <AnalysisFolderPicker ctx={ctx} sessionId={live.analysisId} />
      <p class="text-sm text-primary mt-2">{dateText}</p>

      {/* Pinned the way the finished analysis pins its transport: full-bleed
          backdrop over the page's own padding, above the cards (`z-10`), and
          the same air above and below whether pinned or at rest (`pt-3`/`pb-3`).
          The bordered row alone used to carry `sticky`, with nothing to keep
          the feed from drawing over it. */}
      <div class="sticky top-0 z-10 bg-bg -mx-6 px-6 pt-3 pb-3">
        {/* Above the recording's own row, as above the finished analysis's
            player. */}
        <AnalysisViewBar />
        {/* Failed to start (the tester, 2026-12-06: the index could not be
            downloaded): nothing records, so no REC, no clock and no Stop that
            would save nothing — the reason is said below, and Fermer leaves. */}
        {phase === 'error' ? (
          <div class="flex items-center gap-3 p-3 mt-3 rounded-lg border border-border bg-bg">
            <span class="flex-1 text-sm text-muted">{t('sessions.liveNotRecording')}</span>
            <button class="btn-primary shrink-0" onClick={() => { void live.cancel().catch(() => { /* nothing was recorded */ }).finally(() => { setActiveLive(null); if (resumed) ctx.navigate({ view: 'sessions', sessionId: live.analysisId }); }); }}>
              {t('common.close')}
            </button>
          </div>
        ) : (
        <div class="flex items-center gap-3 p-3 mt-3 rounded-lg border border-border bg-bg">
          {/* Not REC before anything records (the index still downloading):
              the tester read « REC 0:00 » over a recording that had not begun. */}
          <PulseDot pulsing={!paused && !starting} class={`w-2.5 h-2.5 ${paused || starting ? 'bg-dim' : 'bg-danger'}`} />
          <span class={`text-xs font-mono font-bold ${starting ? 'text-dim' : 'text-danger'}`}>
            {starting ? t('sessions.starting') : paused ? t('sessions.paused') : t('sessions.rec')}
          </span>
          <span ref={chronoRef} class="text-sm font-mono text-primary tabular-nums">0:00</span>
          <div class="flex-1 h-1.5 rounded-full bg-elevated overflow-hidden">
            <div ref={vuFillRef} class="h-full bg-accent" style={{ width: '0%' }} />
          </div>
          {/* The play disc of the whole app, a size up: the one control of
              the recording that is reached for while playing. */}
          <IconButton
            label={paused ? t('sessions.resume') : t('sessions.pause')}
            size="md"
            class="hover:bg-transparent"
            onClick={onPauseClick}
          >
            <span class="icon-disc w-8 h-8">{paused ? <PlayIcon size={14} /> : <PauseIcon size={14} />}</span>
          </IconButton>
          {/* Stop SAVES the recording and opens its summary: the way on, not a
              destructive act — so not red. Throwing it away is the title's bin. */}
          {starting ? (
            // Nothing recorded yet to save: it can only be given up.
            <button class="btn-ghost shrink-0" disabled={stopping} onClick={() => { void onDelete(); }}>{t('common.cancel')}</button>
          ) : (
          <button class="btn-primary shrink-0 inline-flex items-center gap-1.5" disabled={stopping} onClick={() => { void onStopClick(); }}>
            <StopIcon size={12} />
            {t('sessions.stop')}
          </button>
          )}
        </div>
        )}
        {/* iPhone: the pause gave the microphone back, for another app to use
            (the camera, to film). Said, because nothing else on screen shows it. */}
        {paused && live.micReleased && <p class="text-xs text-dim mt-2">{t('sessions.pausedMicReleased')}</p>}
        {/* Paused by the system, not by the user — see LiveSession.autoPaused.
            Resumed by the button above, or on its own. */}
        {paused && autoPaused && <p class="text-xs text-danger mt-2">{t('sessions.autoPaused')}</p>}
        {/* Another app took the microphone (a camera filming): the recording
            goes on, in silence, until it is back (sources.ts). */}
        {micLost && phase === 'recording' && <p class="text-xs text-warn mt-2">{t('sessions.micLost')}</p>}
        {/* Only once something is being recorded: before that there is nothing
            to send, and no session to name in meta.json. Nor for a recording
            that will not be kept (keepRecordings.ts). */}
        {(phase === 'recording' || phase === 'paused') && live.keepAudio && <LiveBackupIndicator live={live} />}
      </div>

      {initStatus.text && (initStatus.error
        ? <InlineStatus tone="error" class="justify-center">{initStatus.text}</InlineStatus>
        : <p class="text-xs text-dim text-center whitespace-pre-line">{initStatus.text}</p>)}
      <CardsUnreachableLine count={cardsUnreachable} />

      {/* Not in the Android app: there the recording carries on with the screen
          off or another app on top (foreground service + LiveRenderer — 47 min
          screen off, nothing lost, 2026-10-05), so both would be false. */}
      {!native && <>
        {isTouchPrimary && <p class="text-2xs text-dim mt-2 text-center">{t('sessions.foregroundReminder')}</p>}
        {/* On Android the limit has a way out since 2026-10-26: the Play app. */}
        {isTouchPrimary && offersPlayApp() && (
          <p class="text-2xs text-dim mt-1 text-center">
            {t('sessions.foregroundAppHint')}{' '}
            <a href={PLAY_STORE_URL} target="_blank" rel="noopener noreferrer" class="text-accent underline">{t('sessions.foregroundAppLink')}</a>
          </p>
        )}
      </>}
      {gapS !== null && <p class="text-xs text-warn mt-2 text-center">{t('sessions.bgWarning', { duration: fmtLongTime(gapS) })}</p>}

      {/* `analysis-list`: see the summary's. */}
      <div ref={feedAnchorRef} class="analysis-list mt-3 space-y-2">
        {(() => {
          // The sets as they form: readable and playable-as-a-score only — the
          // feed keeps no table, so nothing that needs the set's identity.
          const feed = feedItems(annotations, live.shownPauses());
          // The table only when there is a set to show: never asked, nothing
          // is saved with the analysis (the sets off).
          const table = feed.items.some(x => x.kind === 'chain') ? live.getTunesets() : [];
          // The list's sets and the Focus view's, one card.
          const renderSet = (chain: Detection[], children: ComponentChild, position?: { at: number; of: number }) => {
            const record = recordOf(table, chain);
            return <TunesetDetectionCard
              key={`set-${chain[0]!.id}`}
              chain={chain}
              opts={{
                ctx,
                session: { id: record ? live.ratedIn(record.id) : live.sessionId, name: '', date: null, duration: feed.duration },
                onOpenCard,
                getPinnedDeckIds: () => deckPins('analyser'),
                onChanged: () => setDetections(live.getDetections()),
                record,
                onToggleLike: (r) => { live.toggleSetLike(r.id); setDetections(live.getDetections()); },
                onEditNotes: (r, notes) => { live.setSetNotes(r.id, notes); setDetections(live.getDetections()); },
                showNotes: cardNotes,
                clock: live.clock,
                details,
                study,
                position,
              }}
            >
              {children}
            </TunesetDetectionCard>;
          };
          if (showsFocus(view)) {
            return (
              <FocusView
                anns={annotations}
                spot={focus.spot}
                chains={feedChains(feed)}
                renderCard={(ann, note) => <DetectionCard key={ann.id} ann={ann} opts={{ ...optsOf(ann), focus: true, focusNote: note }} />}
                renderSet={renderSet}
                onGo={focus.onGo}
                feed={{ kind: 'live', latest: focus.latest, onBack: focus.onBack }}
              />
            );
          }
          return (
            <FeedList
              feed={feed}
              renderAnn={ann => <DetectionCard key={ann.id} ann={ann} opts={optsOf(ann)} />}
              renderSet={renderSet}
              onSetOpens={editing ? (id, opens) => { live.setOpensSet(id, opens); setDetections(live.getDetections()); } : undefined}
            />
          );
        })()}
      </div>

      {/* No room kept for them while they say nothing (the user, 2026-12-06). */}
      {stateZoneText && <p class="text-xs text-dim mt-3 text-center">{stateZoneText}</p>}
      {abcTickerText && <p class="text-2xs font-mono text-dim/60 text-center truncate mt-1">{abcTickerText}</p>}
      <TuneEffects kind={phase === 'recording' && easterEggsOn(ctx.user) ? playingEffect(annotations) : null} />
    </>
  );
}
