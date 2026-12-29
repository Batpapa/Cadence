import { useEffect, useRef, useState } from 'preact/hooks';
import type { ComponentChild } from 'preact';
import type { AppContext, Card } from '../types';
import { focusIfDesktop } from '../services/device';
import { sortByRelevance } from '../services/nameSearch';
import { appState } from '../store';
import {
  searchTunes, fetchTuneById, fetchPlaylist, fetchTunesByIds, fetchAudioFile,
  tuneToCard, isServerWarm,
  type TuneSearchResult,
} from '../services/irishTuneInfoService';
import { findByExternalId, fetchTunesByIds as fetchTunesByIdsTheSession, tuneResultToCard } from '../services/theSessionService';
import { ensureItiMapping } from '../services/itiMappingService';
import { skippedClauses, tuneFetchStatus, TuneUnavailableError, TuneUnreadableError, type SkippedTune } from '../services/tuneFetchError';
import { HttpError, describeFailure, failureCause } from '../services/networkRequest';
import type { PlaylistTuneResult } from '../services/irishTuneInfoService';
import { showModal, closeModal, MODAL_W } from './modal';
import { t } from '../services/i18nService';
import { holdUpdateDuring } from '../services/updateRequired';
import { CheckIcon } from './icons';
import { InlineStatus, Segmented, Switch } from './ui';
import { InputRow, SuggestDropdown, SourceEye, ImportProgress, errorLine, successLine } from './importAtoms';
import { externalSourceLink, parseIdList } from '../utils';
import { useDebounce, useLatestOnly, useStopOnLeave, useSuggestions } from './lookupHooks';
import { addedCount, fileFetchedCards } from '../services/fetchedCards';
import { PRESSABLE } from './pressable';

const fetchingMsg  = () => isServerWarm() ? t('irishTuneInfo.status.fetching')  : t('irishTuneInfo.status.wakingServer');
const searchingMsg = () => isServerWarm() ? t('irishTuneInfo.status.searching') : t('irishTuneInfo.status.wakingServer');

/** Parses a pasted delimited ID list ("1;5;97", "1, 5, 97", "1 5 97") — returns
 *  [] unless there are at least two distinct positive integers, so a lone ID
 *  still falls through to the regular single-tune lookup. */
/** Cards already owned, by IrishTuneInfo tune ID — shared by every batch
 *  path (playlist, pasted ID list) to skip re-fetching and still link the
 *  existing card into the target deck. */
function buildExistingByTuneId(): Map<number, string> {
  const map = new Map<number, string>();
  for (const card of Object.values(appState.value.cards)) {
    if (card.externalId?.startsWith('irishtuneinfo:')) {
      const id = parseInt(card.externalId.slice('irishtuneinfo:'.length));
      if (!isNaN(id)) map.set(id, card.id);
    }
  }
  return map;
}

type MappingCheck = {
  mapped: { itiId: number; sessionId: number; name: string }[];
  unmapped: number[];
  /** Set when the catalogue could not be checked: the warning to show. */
  unchecked?: string;
};

/** A failure's short cause: the network's words, or the error's own. */
const causeOf = failureCause;

/** An irishtune.info failure where nothing else says what happened. */
const itiFailure = (e: unknown): string => e instanceof TuneUnavailableError
  // Legal unavailability, in TheSession's words (2026-12-06).
  ? t('theSession.id.unavailable')
  : e instanceof TuneUnreadableError ? t('irishTuneInfo.unreadable')
  : describeFailure(e, message => t('irishTuneInfo.error', { message }));

/** The success line, with whatever could not be done beside it. */
const withNotes = (main: ComponentChild, notes: string[]): ComponentChild =>
  notes.length ? <>{main}{notes.map(n => <InlineStatus tone="warn">{n}</InlineStatus>)}</> : main;

/** The audio a batch asked for and could not have — the cards are made
 *  without it (2026-12-06: it used to vanish under a success message). */
function audioNotes(tunes: PlaylistTuneResult[]): string[] {
  const failed = tunes.filter(r => r.audioFailed !== undefined);
  if (failed.length === 0) return [];
  const cause = causeOf(failed[0]!.audioFailed);
  return [failed.length === 1
    ? t('irishTuneInfo.audioFailed', { cause })
    : t('irishTuneInfo.audioFailedPlural', { count: failed.length, cause })];
}

/** TheSession redirect: if a mapping exists for some of the IDs about to be
 *  imported, offer to import those specific ones from TheSession instead
 *  (recommended — richer, community-curated data). Best-effort: a sync
 *  failure never blocks the underlying IrishTuneInfo import. */
async function checkMapping(itiIds: number[], setStatus: (c: ComponentChild) => void, stop?: AbortSignal): Promise<MappingCheck> {
  try {
    // Only ticks during an actual (re)sync of the full collection (the
    // common case — mapping already up to date — resolves via a single
    // page-1 fetch with no progress callback at all).
    const mappingDb = await ensureItiMapping(p => {
      // Left, the sync itself goes on: it is kept for the next import.
      if (!stop?.aborted) setStatus(t('irishTuneInfo.status.checkingMappingProgress', { done: p.done, total: p.total }));
    });
    const mapped: { itiId: number; sessionId: number; name: string }[] = [];
    const unmapped: number[] = [];
    for (const id of itiIds) {
      const entry = mappingDb.byItiId[id];
      if (entry) mapped.push({ itiId: id, sessionId: entry.sessionId, name: entry.name });
      else unmapped.push(id);
    }
    return { mapped, unmapped };
  } catch (e) {
    // Never blocks the IrishTuneInfo import — but no longer in silence
    // (2026-12-06): without the check, nobody learns these tunes may also be
    // on TheSession.
    console.warn('[itiMapping] TheSession mapping check failed, continuing without it', e);
    return { mapped: [], unmapped: itiIds, unchecked: t('irishTuneInfo.mapping.unchecked', { cause: causeOf(e) }) };
  }
}

/** Two-choice prompt (same shape as sessionModule.tsx's "long file" warning),
 *  but dismissable (X / click outside) — closing it that way is treated as
 *  'cancel', not as picking "Keep IrishTuneInfo": callers must abort the
 *  whole import in that case, exactly as if Import had never been clicked.
 *  TheSession is the recommended choice, so its button is primary and says
 *  so explicitly rather than presenting a neutral pick. */
function promptUseTheSession(mapped: { name: string }[], totalRequested: number): Promise<'thesession' | 'iti' | 'cancel'> {
  return new Promise(resolve => {
    const p = document.createElement('p');
    p.className = 'text-sm text-muted leading-relaxed';
    p.textContent = mapped.length === 1
      ? t('irishTuneInfo.mapping.offerSingle', { name: mapped[0]!.name })
      : t('irishTuneInfo.mapping.offerPlural', { count: mapped.length, total: totalRequested });
    showModal(t('irishTuneInfo.mapping.title'), p, [
      { label: t('irishTuneInfo.mapping.keepIti'), onClick: () => { closeModal(); resolve('iti'); } },
      { label: t('irishTuneInfo.mapping.useTheSession'), primary: true, onClick: () => { closeModal(); resolve('thesession'); } },
    ], { maxWidth: MODAL_W.m, onDismiss: () => resolve('cancel') });
  });
}

/** Fetches+builds cards EXCLUSIVELY via theSessionService (fetchTunesByIds +
 *  tuneResultToCard) — never merged with any IrishTuneInfo data already
 *  fetched for these tunes. Dedupes on `thesession:<id>`, same convention as
 *  buildExistingByTuneId. Does NOT touch the store: callers combine this
 *  with another fetch phase (the remaining IrishTuneInfo import, if any) and
 *  commit everything via fileFetchedCards() only once every phase has succeeded
 *  — a failure partway through must never leave only half the batch
 *  imported into the library. */
async function fetchViaTheSession(
  sessionIds: number[],
  onProgress: (loaded: number, total: number) => void,
  /** TheSession id → name, from the IrishTuneInfo mapping the caller already
   *  resolved — lets a failure in this leg be reported by name. */
  names?: Map<number, string>,
  stop?: AbortSignal,
): Promise<{ newCards: Card[]; ownedIds: string[]; displayCards: { id: string; name: string }[]; blocked: SkippedTune[] }> {
  const existingCardIdBySessionId = new Map<number, string>();
  for (const card of Object.values(appState.value.cards)) {
    if (card.externalId?.startsWith('thesession:')) {
      const id = parseInt(card.externalId.slice('thesession:'.length));
      if (!isNaN(id)) existingCardIdBySessionId.set(id, card.id);
    }
  }
  const { tunes, skippedIds, blocked } = await fetchTunesByIdsTheSession(sessionIds, onProgress, id => existingCardIdBySessionId.has(id), names, stop);
  const newCards = tunes.map(tune => tuneResultToCard(tune));
  const existingIds = skippedIds.map(id => existingCardIdBySessionId.get(id)!);
  return {
    newCards,
    blocked,
    ownedIds: existingIds,
    displayCards: [
      ...newCards.map(c => ({ id: c.id, name: c.name })),
      ...existingIds.map(id => ({ id, name: appState.value.cards[id]?.name ?? '' })),
    ],
  };
}

/** Combines the batch-import summary segments (imported / redirected to
 *  TheSession / already-in-library skipped) into one sentence — factored
 *  out since both batch paths below build this. */
function buildBatchSummary(newCount: number, skippedCount: number, redirectedCount: number, blocked: SkippedTune[] = []): string {
  let summary = t('irishTuneInfo.status.batchDone', { count: newCount });
  const extras: string[] = [];
  if (redirectedCount > 0) extras.push(t('irishTuneInfo.status.batchRedirected', { count: redirectedCount }));
  if (skippedCount > 0) extras.push(t('irishTuneInfo.status.batchSkipped', { count: skippedCount }));
  // Tunes not to be had — not publicly available (451), or not found (404) —
  // gone past rather than ending the batch (2026-12-06).
  extras.push(...skippedClauses(blocked));
  if (extras.length > 0) summary = summary.replace('.', '') + extras.join('') + '.';
  return summary;
}

// ── Body ──────────────────────────────────────────────────────────────────────

export interface IrishTuneInfoBodyProps {
  ctx: AppContext;
  getTargetDeckIds?: () => Set<string> | undefined;
  onNavigateToCard?: () => void;
  withDeckChoice?: (onReady: () => void, onCancel?: () => void) => void;
  /** Opens the tune tab with this already in its lookup field — see the twin
   *  prop on TheSessionBody. */
  initialQuery?: string;
}

export function IrishTuneInfoBody({ ctx, getTargetDeckIds, onNavigateToCard, withDeckChoice = onReady => onReady(), initialQuery }: IrishTuneInfoBodyProps) {
  const [tab, setTab] = useState<'tune' | 'playlist'>('tune');
  const [includeAudio, setIncludeAudio] = useState(false);
  const [status, setStatus] = useState<ComponentChild>('');
  const leaving = useStopOnLeave();

  const setImportedStatus = (cardId: string, cardName: string, notes: string[] = []) => {
    setStatus(withNotes(successLine(
      <>
        {t('irishTuneInfo.status.imported', { name: '\x00' }).split('\x00')[0]}
        <span class="text-accent cursor-pointer hover:underline" {...PRESSABLE} onClick={() => { ctx.navigate({ view: 'card', cardId }); onNavigateToCard?.(); }}>
          {cardName}
        </span>
        {t('irishTuneInfo.status.imported', { name: '\x00' }).split('\x00')[1]}
      </>,
    ), notes));
  };

  // ── Shared: import a single tune ──────────────────────────────────────────
  // Fetch (the audio too), THEN ask where it goes, THEN write: see its twin in
  // theSessionImport.tsx. This path never asked: the tune went to the decks of
  // the dialog's previous answer, or to none (2026-12-28).
  const importTune = async (tuneId: number, onSuccess: () => void, setBusy: (b: boolean) => void) => {
    setBusy(true);
    setStatus(t('irishTuneInfo.status.checkingMapping'));
    const stop = leaving.signal();
    const { mapped, unchecked } = await checkMapping([tuneId], setStatus, stop);
    if (stop.aborted) return;
    const notes = unchecked ? [unchecked] : [];
    if (mapped.length > 0) {
      const choice = await promptUseTheSession(mapped, 1);
      if (choice === 'cancel') {
        setStatus('');
        setBusy(false);
        return;
      }
      if (choice === 'thesession') {
        setStatus(fetchingMsg());
        try {
          const { newCards, ownedIds, displayCards, blocked } = await fetchViaTheSession([mapped[0]!.sessionId], () => {}, undefined, stop);
          if (stop.aborted) return;
          if (blocked.length > 0) {
            // TheSession won't serve this one, but the IrishTuneInfo copy is
            // still there — send the user back to it rather than dead-ending
            // them on a redirect they only accepted as a shortcut.
            // Not there at all (a 404: the mapping is out of date) is not the
            // same as not public (451) — said as what it is (2026-12-06).
            setStatus(<InlineStatus tone="warn">
              {t(blocked[0]!.notFound ? 'irishTuneInfo.redirect.notFound' : 'irishTuneInfo.redirect.unavailable')}
            </InlineStatus>);
            setBusy(false);
            return;
          }
          // Everything is fetched by this point, so the deck question comes
          // last and a dismissal writes nothing.
          withDeckChoice(() => { void (async () => {
            const ids = await fileFetchedCards(newCards, getTargetDeckIds?.() ?? [], ownedIds);
            const card = displayCards[0]!;
            setImportedStatus(ids.get(card.id) ?? card.id, card.name);
            onSuccess();
            setBusy(false);
          })().catch(e => { setStatus(errorLine(itiFailure(e))); setBusy(false); }); }, () => { setStatus(''); setBusy(false); });
        } catch (e) {
          if (stop.aborted) return;
          setStatus(errorLine(itiFailure(e)));
          setBusy(false);
        }
        return;
      }
      // choice === 'iti': fall through to the regular IrishTuneInfo path below.
    }
    setStatus(fetchingMsg());
    try {
      const tune = await fetchTuneById(tuneId);
      // One already here is only filed: its audio would go nowhere.
      const known = findByExternalId(`irishtuneinfo:${tune.id}`, appState.value.cards);
      let audioFile = null;
      if (!known && includeAudio && tune.featuredAudioUrl && !stop.aborted) {
        try { audioFile = await fetchAudioFile(tune.featuredAudioUrl, `${tune.name}.mp3`); }
        catch (e) { notes.push(t('irishTuneInfo.audioFailed', { cause: causeOf(e) })); }
      }
      if (stop.aborted) return;
      withDeckChoice(() => { void (async () => {
        const card = tuneToCard(tune, audioFile);
        const ids = await fileFetchedCards([card], getTargetDeckIds?.() ?? []);
        if (addedCount([card], ids) === 0) {
          setStatus(t('irishTuneInfo.status.alreadyInLibrary', { name: tune.name }));
          setBusy(false);
        } else {
          setImportedStatus(card.id, card.name, notes);
          onSuccess();
        }
      })().catch(e => { setStatus(errorLine(itiFailure(e))); setBusy(false); }); }, () => { setStatus(''); setBusy(false); });
    } catch (e) {
      if (stop.aborted) return;
      setStatus(errorLine(itiFailure(e)));
      setBusy(false);
    }
  };

  /** Shared: import a list of tune IDs (e.g. pasted "1;5;97"), same shape as
   *  the playlist batch import. */
  const importIds = async (
    ids: number[],
    onProgress: (loaded: number, total: number) => void,
    onDone: () => void,
  ): Promise<void> => {
    setStatus(t('irishTuneInfo.status.checkingMapping'));
    const stop = leaving.signal();
    const { mapped, unmapped, unchecked } = await checkMapping(ids, setStatus, stop);
    if (stop.aborted) return;
    let useRedirect = false;
    if (mapped.length > 0) {
      const choice = await promptUseTheSession(mapped, ids.length);
      if (choice === 'cancel') {
        setStatus('');
        onDone();
        return;
      }
      useRedirect = choice === 'thesession';
    }
    const remainingIds = useRedirect ? unmapped : ids;

    // One continuous bar/status across both phases (TheSession redirect
    // fetch, then the remaining IrishTuneInfo fetch) instead of two separate
    // "X/N" progressions that each reset to 0.
    const totalToFetch = (useRedirect ? mapped.length : 0) + remainingIds.length;
    let doneSoFar = 0;
    const onCombinedProgress = (loadedInPhase: number) => onProgress(doneSoFar + loadedInPhase, totalToFetch);

    const notes = unchecked ? [unchecked] : [];
    setStatus(fetchingMsg());
    try {
      // Every phase is fetched FIRST — nothing is written to the library
      // until every phase below has actually succeeded, so a failure partway
      // through (e.g. the IrishTuneInfo fetch dies right after the TheSession
      // one already finished) never leaves the library with only half the
      // batch imported.
      let sessionFetch: Awaited<ReturnType<typeof fetchViaTheSession>> | null = null;
      if (useRedirect) {
        sessionFetch = await fetchViaTheSession(mapped.map(m => m.sessionId), onCombinedProgress, new Map(mapped.map(m => [m.sessionId, m.name])), stop);
        doneSoFar = mapped.length;
      }

      let itiNewCards: Card[] = [];
      let itiSkippedIds: number[] = [];
      let itiBlocked: SkippedTune[] = [];
      let existingCardIdByTuneId: Map<number, string> | null = null;
      if (remainingIds.length > 0) {
        existingCardIdByTuneId = buildExistingByTuneId();
        const { tunes, skippedIds, blocked } = await fetchTunesByIds(remainingIds, onCombinedProgress, id => existingCardIdByTuneId!.has(id), includeAudio, undefined, stop);
        itiNewCards = tunes.map(({ tune, audioFile }) => tuneToCard(tune, audioFile));
        itiSkippedIds = skippedIds;
        itiBlocked = blocked;
        notes.push(...audioNotes(tunes));
      }

      const allNewCards = [...(sessionFetch?.newCards ?? []), ...itiNewCards];
      const ownedIds = [
        ...(sessionFetch?.ownedIds ?? []),
        ...itiSkippedIds.map(id => existingCardIdByTuneId!.get(id)!),
      ];
      if (stop.aborted) return;
      if (allNewCards.length === 0 && ownedIds.length === 0) {
        setStatus(<InlineStatus tone="warn">{buildBatchSummary(0, 0, sessionFetch?.displayCards.length ?? 0, [...(sessionFetch?.blocked ?? []), ...itiBlocked])}</InlineStatus>);
        onDone();
        return;
      }
      withDeckChoice(() => { void (async () => {
        const itiAdded = addedCount(itiNewCards, await fileFetchedCards(allNewCards, getTargetDeckIds?.() ?? [], ownedIds));
        const redirectedCount = sessionFetch?.displayCards.length ?? 0;
        setStatus(withNotes(successLine(buildBatchSummary(itiAdded, itiSkippedIds.length + itiNewCards.length - itiAdded, redirectedCount, [...(sessionFetch?.blocked ?? []), ...itiBlocked])), notes));
        onDone();
      })().catch(e => { setStatus(errorLine(itiFailure(e))); onDone(); }); }, () => { setStatus(''); onDone(); });
    } catch (e) {
      if (stop.aborted) return;
      setStatus(errorLine(tuneFetchStatus(e, 'irishTuneInfo.error')));
      onDone();
    }
  };

  return (
    <div class="space-y-3">
      {/* An option turned on, not items picked: a Switch (UI charter). The
          label wraps it, so its text toggles it too. */}
      <label class="flex items-center gap-2 cursor-pointer select-none">
        <Switch checked={includeAudio} onChange={setIncludeAudio} />
        <span class="text-xs text-muted">{t('irishTuneInfo.includeAudio')}</span>
      </label>

      <Segmented
        value={tab}
        // As TheSession's: what runs here, above its tab, stops with it.
        onChange={next => { if (next === tab) return; leaving.stop(); setTab(next); setStatus(''); }}
        options={[
          { value: 'tune', label: t('irishTuneInfo.tabTune') },
          { value: 'playlist', label: t('irishTuneInfo.tabPlaylist') },
        ]}
      />

      <div class="space-y-3">
        {tab === 'tune' ? (
          <TuneTab
            setStatus={setStatus}
            importTune={importTune}
            importIds={importIds}
            initialQuery={initialQuery}
          />
        ) : (
          <PlaylistTab
            includeAudio={includeAudio}
            getTargetDeckIds={getTargetDeckIds}
            withDeckChoice={withDeckChoice}
            setStatus={setStatus}
          />
        )}
      </div>

      {status && <div class="text-xs text-muted">{status}</div>}
    </div>
  );
}

// ── Tab: Tune (ID, name search, or a pasted "1;5;97" ID list) ─────────────────

function TuneTab({ setStatus, importTune, importIds, initialQuery }: {
  setStatus: (c: ComponentChild) => void;
  importTune: (tuneId: number, onSuccess: () => void, setBusy: (b: boolean) => void) => Promise<void>;
  importIds: (ids: number[], onProgress: (loaded: number, total: number) => void, onDone: () => void) => Promise<void>;
  initialQuery?: string;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [value, setValue] = useState('');
  const [info, setInfo] = useState('');
  const [pendingId, setPendingId] = useState<number | null>(null);
  const [pendingIds, setPendingIds] = useState<number[] | null>(null);
  // `busy` gates only the Import button (matches importTune's own
  // busy-signal — stays disabled after a successful single-tune import,
  // same as the original, until a new query produces a fresh result).
  // `batchBusy` additionally disables the INPUT — only during a pendingIds
  // batch fetch, matching the original's `inp.disabled` which was never
  // touched by the single-tune path.
  const [busy, setBusy] = useState(false);
  const [batchBusy, setBatchBusy] = useState(false);
  const suggestions = useSuggestions<TuneSearchResult>();
  const [progress, setProgress] = useState<number | null>(null); // null = hidden

  const debounce = useDebounce();
  const latest = useLatestOnly();

  useEffect(() => { focusIfDesktop(inputRef.current!); }, []);

  // Resets `busy` too — typing invalidates whatever the last import's outcome
  // was, and this is called at the top of every keystroke, so a stale "busy"
  // from a just-finished single-tune import (never explicitly cleared on its
  // success path, same as the original) never permanently blocks the button
  // once a fresh valid query comes in.
  const clearResult = () => { setPendingId(null); setPendingIds(null); setInfo(''); setBusy(false); };

  const doImport = () => {
    if (pendingIds) {
      const ids = pendingIds;
      setBusy(true);
      setBatchBusy(true);
      setProgress(0);
      void holdUpdateDuring(() => importIds(ids, (loaded, total) => { setProgress(Math.round((loaded / total) * 100)); setStatus(t('irishTuneInfo.status.fetchingTunes', { loaded, total })); }, () => {
        setBusy(false); setBatchBusy(false); setProgress(null); setValue(''); clearResult();
      }));
      return;
    }
    if (pendingId === null) return;
    void importTune(pendingId, () => { setValue(''); clearResult(); }, setBusy);
  };

  const onInputChange = (val: string) => {
    debounce.cancel();
    latest.cancel();
    setValue(val);
    clearResult(); setStatus(''); suggestions.clear();
    const trimmed = val.trim();
    if (!trimmed) return;
    const ids = parseIdList(trimmed);
    if (ids.length > 0) {
      setPendingIds(ids); setPendingId(null);
      setInfo(ids.length === 1 ? t('irishTuneInfo.ids.preview', { count: ids.length }) : t('irishTuneInfo.ids.previewPlural', { count: ids.length }));
      return;
    }
    if (/^\d+$/.test(trimmed)) {
      debounce.schedule(async () => {
        setStatus(fetchingMsg());
        const fresh = latest.begin();
        try {
          const tune = await fetchTuneById(parseInt(trimmed));
          if (!fresh()) return;
          setPendingId(tune.id); setPendingIds(null);
          setInfo(`${tune.name} · ${tune.rhythm}`);
          setStatus('');
        } catch (e) {
          // Not found only when the server says so: offline or a cold server
          // used to read as a typo (2026-12-06).
          if (fresh()) setStatus(errorLine(e instanceof HttpError && e.status === 404 ? t('irishTuneInfo.id.notFound') : itiFailure(e)));
        }
      }, 150);
    } else if (trimmed.length >= 2) {
      debounce.schedule(async () => {
        setStatus(searchingMsg());
        const fresh = latest.begin();
        try {
          const tunes = await searchTunes(trimmed);
          if (!fresh()) return;
          const sorted = sortByRelevance(tunes, trimmed);
          suggestions.show(sorted);
          setStatus(sorted.length ? '' : t('irishTuneInfo.noResults'));
        } catch (e) { if (fresh()) setStatus(errorLine(itiFailure(e))); }
      }, 300);
    }
  };

  // See the twin in theSessionImport: a query handed in at mount goes through
  // the very path a keystroke takes, so one id previews and several arm the
  // batch. Once only — afterwards the field belongs to the user.
  useEffect(() => { if (initialQuery) onInputChange(initialQuery); }, []);

  const pick = (tune: TuneSearchResult) => {
    // As theSessionImport.tsx's: a search still under way has nothing to add.
    latest.cancel();
    setValue(tune.name);
    suggestions.close();
    setPendingId(tune.id); setPendingIds(null);
    // The rhythm alone: the field already holds the name picked (see
    // theSessionImport.tsx's pick).
    setInfo(tune.rhythm);
    setStatus('');
  };

  const knownIds = () => new Set(
    Object.values(appState.value.cards)
      .map(c => c.externalId)
      .filter((id): id is string => !!id && id.startsWith('irishtuneinfo:'))
      .map(id => parseInt(id.slice('irishtuneinfo:'.length), 10)),
  );

  return (
    <>
      <div class="flex gap-2">
        <InputRow
          inputRef={inputRef}
          placeholder={t('irishTuneInfo.tune.placeholder')}
          title={t('irishTuneInfo.ids.hint')}
          value={value}
          info={info}
          eye={pendingId !== null && pendingIds === null ? { url: externalSourceLink(`irishtuneinfo:${pendingId}`)!.url, site: 'irishtune.info' } : null}
          disabled={batchBusy}
          onInput={onInputChange}
          onFocus={suggestions.onFocus}
          onBlur={suggestions.onBlur}
          onKeyDown={(e) => {
            // Kept from the dialog only when it closes the list: with none
            // showing, Escape closes the dialog, as anywhere else (the user,
            // 2026-12-06: an Escape is stopped only by what it closes).
            if (e.key === 'Escape' && suggestions.open) { e.stopPropagation(); suggestions.close(); }
            if (e.key === 'Enter' && (pendingId !== null || pendingIds !== null)) doImport();
          }}
        />
        <button class="btn-primary text-xs shrink-0" disabled={busy || (pendingId === null && pendingIds === null)} onClick={doImport}>
          {t('irishTuneInfo.id.import')}
        </button>
      </div>

      <ImportProgress percent={progress} />

      <SuggestDropdown
        anchorRef={inputRef}
        items={suggestions.items}
        open={suggestions.open}
        onPick={pick}
        renderItem={(tune) => (
          <>
            <div class="flex-1 min-w-0">
              <span class="text-sm text-primary name-wrap block">{tune.name}</span>
              <span class="text-xs text-dim">{tune.rhythm}</span>
            </div>
            {knownIds().has(tune.id) && (
              <span class="text-success shrink-0" title={t('common.alreadyInLibrary')}><CheckIcon size={12} /></span>
            )}
            <SourceEye url={externalSourceLink(`irishtuneinfo:${tune.id}`)!.url} site="irishtune.info" />
          </>
        )}
      />
    </>
  );
}

// ── Tab: Playlist (username → import all) ─────────────────────────────────────

function PlaylistTab({ includeAudio, getTargetDeckIds, withDeckChoice, setStatus }: {
  includeAudio: boolean;
  getTargetDeckIds?: () => Set<string> | undefined;
  withDeckChoice: (onReady: () => void, onCancel?: () => void) => void;
  setStatus: (c: ComponentChild) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const leaving = useStopOnLeave();
  const [value, setValue] = useState('');
  const [info, setInfo] = useState('');
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<number | null>(null);

  useEffect(() => { focusIfDesktop(inputRef.current!); }, []);

  // Set by showPreview, which already has every tune's ID for free
  // (fetchPlaylist returns {id,name} per tune) — checked against the
  // TheSession mapping right there so doImportAll never needs a second
  // username→ids round trip just to know what it's about to fetch. Null
  // until a playlist is found. `names`: IrishTuneInfo id → name, straight off
  // the playlist listing, so a failure in the IrishTuneInfo leg is reported by
  // name and not by bare id.
  const [pending, setPending] = useState<{
    mapped: { itiId: number; sessionId: number; name: string }[];
    unmappedIds: number[];
    names: Map<number, string>;
    count: number;
    /** The TheSession catalogue could not be checked: the warning to repeat. */
    unchecked?: string;
  } | null>(null);
  const debounce = useDebounce();
  const latest = useLatestOnly();

  const showPreview = async (username: string) => {
    const fresh = latest.begin();
    setPending(null);
    setInfo('');
    setStatus(fetchingMsg());
    try {
      const playlist = await fetchPlaylist(username);
      if (!fresh()) return;
      const names = new Map(playlist.tunes.map(pt => [pt.id, pt.name]));
      const n = playlist.tunes.length;
      setInfo(n === 1 ? t('irishTuneInfo.playlist.preview', { count: n }) : t('irishTuneInfo.playlist.previewPlural', { count: n }));
      // Checked here (not just shown) so doImportAll never needs a second
      // username→ids round trip — the TheSession-redirect prompt itself
      // only appears once the user actually clicks Import, not here.
      const { mapped, unmapped, unchecked } = await checkMapping(playlist.tunes.map(pt => pt.id), setStatus, leaving.signal());
      if (!fresh()) return;
      // Found the user — the button itself also checks the count (an empty
      // playlist stays disabled).
      setPending({ mapped, unmappedIds: unmapped, names, count: n, unchecked });
      setStatus(unchecked ? <InlineStatus tone="warn">{unchecked}</InlineStatus> : '');
    } catch (e) {
      if (!fresh()) return;
      // "No public playlist" only for the server's own 404 — the network, or
      // a cold server, is said as such and without the advice to make the
      // playlist public (2026-12-06).
      if (e instanceof HttpError && e.status === 404) {
        setStatus(<>{errorLine(t('irishTuneInfo.playlist.notFound'))}<p class="text-warn mt-1">{t('irishTuneInfo.playlist.makePublicHint')}</p></>);
      } else {
        setStatus(errorLine(itiFailure(e)));
      }
    }
  };

  const doImportAll = async () => {
    if (pending === null) return;
    const stop = leaving.signal();
    setBusy(true);
    setProgress(0);

    let useRedirect = false;
    const pendingMapped = pending.mapped;
    const pendingUnmappedIds = pending.unmappedIds;
    if (pendingMapped.length > 0) {
      const choice = await promptUseTheSession(pendingMapped, pendingMapped.length + pendingUnmappedIds.length);
      if (choice === 'cancel') {
        setStatus('');
        setProgress(null);
        setBusy(false);
        return;
      }
      useRedirect = choice === 'thesession';
    }
    const ids = useRedirect ? pendingUnmappedIds : [...pendingMapped.map(m => m.itiId), ...pendingUnmappedIds];

    // One continuous bar/status across both phases (TheSession redirect
    // fetch, then the remaining IrishTuneInfo fetch) instead of two
    // separate "X/N" progressions that each reset to 0.
    const totalToFetch = (useRedirect ? pendingMapped.length : 0) + ids.length;
    let doneSoFar = 0;
    const onCombinedProgress = (loadedInPhase: number) => {
      const done = doneSoFar + loadedInPhase;
      setProgress(Math.round((done / totalToFetch) * 100));
      setStatus(t('irishTuneInfo.status.fetchingTunes', { loaded: done, total: totalToFetch }));
    };

    const notes = pending.unchecked ? [pending.unchecked] : [];
    setStatus(fetchingMsg());
    try {
      // Every phase is fetched FIRST — nothing is written to the library
      // until every phase below has actually succeeded, so a failure
      // partway through (e.g. the IrishTuneInfo fetch dies right after the
      // TheSession one already finished) never leaves the library with
      // only half the batch imported.
      let sessionFetch: Awaited<ReturnType<typeof fetchViaTheSession>> | null = null;
      if (useRedirect) {
        sessionFetch = await fetchViaTheSession(pendingMapped.map(m => m.sessionId), onCombinedProgress, new Map(pendingMapped.map(m => [m.sessionId, m.name])), stop);
        doneSoFar = pendingMapped.length;
      }

      let itiNewCards: Card[] = [];
      let itiSkippedIds: number[] = [];
      let itiBlocked: SkippedTune[] = [];
      let existingCardIdByTuneId: Map<number, string> | null = null;
      if (ids.length > 0) {
        existingCardIdByTuneId = buildExistingByTuneId();
        const { tunes, skippedIds, blocked } = await fetchTunesByIds(ids, onCombinedProgress, id => existingCardIdByTuneId!.has(id), includeAudio, pending.names, stop);
        itiNewCards = tunes.map(({ tune, audioFile }) => tuneToCard(tune, audioFile));
        itiSkippedIds = skippedIds;
        itiBlocked = blocked;
        notes.push(...audioNotes(tunes));
      }

      const allNewCards = [...(sessionFetch?.newCards ?? []), ...itiNewCards];
      const ownedIds = [
        ...(sessionFetch?.ownedIds ?? []),
        ...itiSkippedIds.map(id => existingCardIdByTuneId!.get(id)!),
      ];
      if (stop.aborted) return;
      if (allNewCards.length === 0 && ownedIds.length === 0) {
        setProgress(100);
        setStatus(<InlineStatus tone="warn">{buildBatchSummary(0, 0, sessionFetch?.displayCards.length ?? 0, [...(sessionFetch?.blocked ?? []), ...itiBlocked])}</InlineStatus>);
        setBusy(false);
        return;
      }
      withDeckChoice(() => { void (async () => {
        const itiAdded = addedCount(itiNewCards, await fileFetchedCards(allNewCards, getTargetDeckIds?.() ?? [], ownedIds));
        setProgress(100);
        const redirectedCount = sessionFetch?.displayCards.length ?? 0;
        setStatus(withNotes(successLine(buildBatchSummary(itiAdded, itiSkippedIds.length + itiNewCards.length - itiAdded, redirectedCount, [...(sessionFetch?.blocked ?? []), ...itiBlocked])), notes));
        setBusy(false);
      })().catch(e => { setStatus(errorLine(itiFailure(e))); setProgress(null); setBusy(false); }); }, () => { setStatus(''); setProgress(null); setBusy(false); });
    } catch (e) {
      if (stop.aborted) return;
      setStatus(errorLine(tuneFetchStatus(e, 'irishTuneInfo.error')));
      setBusy(false);
    }
  };

  const onInputChange = (val: string) => {
    debounce.cancel();
    latest.cancel();
    setValue(val);
    setInfo(''); setPending(null); setStatus('');
    const trimmed = val.trim();
    if (!trimmed) return;
    debounce.schedule(() => { void showPreview(trimmed); }, 400);
  };

  return (
    <>
      <div class="flex gap-2">
        <InputRow
          inputRef={inputRef}
          placeholder={t('irishTuneInfo.playlist.placeholder')}
          value={value}
          info={info}
          disabled={busy}
          onInput={onInputChange}
          onKeyDown={(e) => { if (e.key === 'Enter' && pending !== null) void holdUpdateDuring(doImportAll); }}
        />
        <button
          class="btn-primary text-xs shrink-0"
          disabled={busy || pending === null || pending.count === 0}
          onClick={() => void holdUpdateDuring(doImportAll)}
        >
          {t('irishTuneInfo.playlist.importAll')}
        </button>
      </div>

      <ImportProgress percent={progress} />
    </>
  );
}
