import { useEffect, useRef, useState } from 'preact/hooks';
import { render } from 'preact';
import type { ComponentChild } from 'preact';
import type { AppContext, Card } from '../types';
import { generateId, externalSourceLink, parseIdList } from '../utils';
import { focusIfDesktop, ownFormatAccept } from '../services/device';
import { sortByRelevance } from '../services/nameSearch';
import { readCardPackage, ownCopyOf, placeDeckPackage, shapeAlreadyHere, looseCardsOf, packageKindOf, packageExtensions, type CardPackageParts, type PlacedDeckPackage } from '../services/importExport';
import { addCardsToDecks } from '../services/deckService';
import { externaliseIncoming, uploadAttachmentSoon, mutateWithRule } from '../services/attachmentStore';
import { addOrLinkCards, addedCount, fileFetchedCards } from '../services/fetchedCards';
import { downloadShareBlob, shareFailure } from '../services/shareService';
import { mutate, appState } from '../store';
import {
  searchTunes, fetchTuneById, fetchMemberTunes, fetchMemberInfo, searchMembers, fetchTunesByIds,
  tuneResultToCard, findByExternalId, fetchMemberSets, buildSetCards, setExternalId, MemberUnavailableError,
  fetchMemberBookmarks, fetchMemberBookmarkCount, buildTuneCardWithSetting,
  type MemberSearchResult,
} from '../services/theSessionService';
import { defaultTuneRepeat } from '../services/abcService';
import { skippedClauses, skippableTune, tuneFetchStatus, TuneUnavailableError, type SkippedTune } from '../services/tuneFetchError';
import { ensureTuneSearchIndex, searchLocalTuneIndex, aliasesUnavailable } from '../services/tuneNameIndexService';
import { HttpError, describeFailure } from '../services/networkRequest';
import { t } from '../services/i18nService';
import { holdUpdateDuring } from '../services/updateRequired';
import { theSessionOffered, irishTuneInfoOffered } from '../services/extensions';
import { modalMaxH, modalMaxW } from '../services/zoomService';
import { IrishTuneInfoBody } from './irishTuneInfoImport';
import { InputRow, SuggestDropdown, SourceEye, ImportProgress, errorLine, successLine, failureLine } from './importAtoms';
import { useDebounce, useLatestOnly, useStopOnLeave, useSuggestions } from './lookupHooks';
import { showDeckChoiceModal } from './deckSelector';
import { deckPins } from './deckPins';
import { CheckIcon, ArrowLeftIcon, ArrowRightIcon, CrossIcon, ImportTrayIcon, SearchIcon, GlobeIcon, FileIcon, ShareIcon } from './icons';
import { ChoiceCard, InlineStatus, Segmented } from './ui';
import { registerOverlay } from './overlayStack';
import { usePinnedTop, useBackdropClose, useDialogFrame, confirmModal, MODAL_BACKDROP, MODAL_TITLE_CLASS, MODAL_W } from './modal';
import { PRESSABLE } from './pressable';

// ── Shared: import a batch of cards from a .cdc package (file or share key) ────
// A card already here (ownCopyOf: by id, then by externalId — two independent
// shares of the same TheSession tune land on two different card ids) is not
// re-created: the already-owned card is linked into the target deck instead.

async function importCardPackage(cards: Card[], deckIds: Iterable<string>): Promise<string> {
  let imported = 0;
  // Before the mutate, because its callback is synchronous and the rule is
  // not: a package's files arrive inline whatever their size, and one that
  // belongs outside the blob has to be put there on the way in — the same
  // constructor the file picker and the analyser's clips go through.
  const moved = await externaliseIncoming(cards, appState.value);
  await mutate(s => {
    for (const card of cards) {
      const existing = ownCopyOf(card, s.cards);
      if (!existing) { s.cards[card.id] = card; imported++; }
      addCardsToDecks(s, deckIds, [existing?.id ?? card.id]);
    }
  });
  for (const att of moved) uploadAttachmentSoon(att);
  const skipped = cards.length - imported;
  let summary = t('theSession.status.batchDone', { count: imported });
  if (skipped > 0) summary = summary.replace('.', '') + t('theSession.status.batchSkipped', { count: skipped }) + '.';
  return summary;
}

/** A package that carries decks (2026-12-18): its decks and folders laid in
 *  `into` (null: the top of the library), those already here found and left
 *  as they are, the cards they name found or added (importExport.ts's
 *  placeDeckPackage). Its cards that no deck of it names go to `looseDeckIds`,
 *  chosen by the user as for a package of cards alone. The files go where the
 *  receiver's rule puts them, the decks' and folders' as the cards' — only
 *  those of the decks and folders to be made: one already here keeps its own. */
async function importDeckPackage(parts: CardPackageParts, into: string | null, looseDeckIds: Iterable<string>): Promise<string> {
  const here = shapeAlreadyHere(appState.value, parts);
  const lists = [
    ...parts.decks.flatMap(d => (d.attachments && !here.decks.has(d.id) ? [{ owner: { kind: 'deck' as const, id: d.id, name: d.name }, attachments: d.attachments }] : [])),
    ...parts.folders.flatMap(f => (f.attachments && !here.folders.has(f.id) ? [{ owner: { kind: 'folder' as const, id: f.id, name: f.name }, attachments: f.attachments }] : [])),
  ];
  const moved = await externaliseIncoming([...parts.cards, ...lists], appState.value);
  const targets = [...looseDeckIds];
  let placed: PlacedDeckPackage | null = null;
  const before = appState.value;
  try {
    await mutate(s => {
      placed = placeDeckPackage(s, parts, into);
      addCardsToDecks(s, targets, placed.loose);
    });
  } catch (e) {
    // The state takes the change before it is saved (store.ts's mutate): a
    // save that failed leaves the import in the library, the save retried.
    // Said as a failure, it would invite importing again — a second copy of
    // every deck whose id could not be kept. Only a change that never reached
    // the state is one: the recipe did not finish, or the state is the one
    // from before.
    if (!placed || appState.value === before) throw e;
  }
  for (const att of moved) uploadAttachmentSoon(att);
  const done = placed as PlacedDeckPackage | null;
  const lines = [t('newCard.import.decksDone', { decks: done?.decks ?? 0, folders: done?.folders ?? 0, added: done?.added ?? 0, known: done?.known ?? 0 })];
  if (done?.present) lines.push(t('newCard.import.decksPresent', { n: done.present }));
  if (done?.emptied) lines.push(t('newCard.import.foldersEmptied', { n: done.emptied }));
  return lines.join(' ');
}

/** A package read, imported as the place it was opened from takes it
 *  (2026-12-18, the user — three kinds, importExport.ts's packageKindOf):
 *  `packages` set (Home, a folder), a deck or a folder, laid there; unset (the
 *  library, a deck), cards, filed in the decks chosen. The other kind is
 *  refused, with where it can go. Shared by the file and the share key. */
function importPackageParts(
  parts: CardPackageParts, packages: { into: string | null } | undefined,
  withDeckChoice: (onReady: () => void, onCancel?: () => void, message?: string) => void, getChosenDeckIds: () => Set<string>,
  setStatus: (c: ComponentChild) => void, setBusy: (b: boolean) => void,
): void {
  const kind = packageKindOf(parts);
  const refuse = (key: string) => { setStatus(errorLine(t(key))); setBusy(false); };
  if (packages) {
    if (kind === 'cards') { refuse('newCard.import.cardsNotHere'); return; }
    runDeckImport(parts, packages.into, withDeckChoice, getChosenDeckIds, setStatus, setBusy);
    return;
  }
  if (kind !== 'cards') { refuse(kind === 'deck' ? 'newCard.import.deckNotHere' : 'newCard.import.folderNotHere'); return; }
  if (parts.cards.length === 0) { setStatus(t('newCard.import.empty')); setBusy(false); return; }
  withDeckChoice(
    () => { void (async () => {
      try {
        setStatus(successLine(await importCardPackage(parts.cards, getChosenDeckIds())));
        offerDependencies(parts.dependencies, setStatus);
      }
      catch (e) { setStatus(errorLine(tsFailure(e))); }
      finally { setBusy(false); }
    })(); },
    () => { setStatus(''); setBusy(false); },
  );
}

/** Imports a package that carries decks: at once when every card of it is in
 *  one of its decks, else once the user has said where the others go — the
 *  question of a package of cards alone (withDeckChoice), dismissing it
 *  cancelling the whole import as there. */
function runDeckImport(
  parts: CardPackageParts, into: string | null,
  withDeckChoice: (onReady: () => void, onCancel?: () => void, message?: string) => void, getChosenDeckIds: () => Set<string>,
  setStatus: (c: ComponentChild) => void, setBusy: (b: boolean) => void,
): void {
  const run = (deckIds: Iterable<string>) => { void (async () => {
    try {
      setStatus(successLine(await importDeckPackage(parts, into, deckIds)));
      offerDependencies(parts.dependencies, setStatus);
    } catch (e) { setStatus(errorLine(tsFailure(e))); }
    finally { setBusy(false); }
  })(); };
  const loose = looseCardsOf(parts).length;
  if (loose === 0) { run([]); return; }
  // Said, as the question is not expected from a file of decks (2026-12-18,
  // the user): a Home export can carry the cards in no deck.
  withDeckChoice(() => run(getChosenDeckIds()), () => { setStatus(''); setBusy(false); },
    t(loose === 1 ? 'newCard.import.looseMessage' : 'newCard.import.looseMessagePlural', { count: loose }));
}

/** After a package's own cards: the cards they refer to that were sent along
 *  (importExport.ts, cardDependencies) and that this library does not have —
 *  offered in a second step, to a deck of their own, none ticked to start
 *  with: nothing ticked puts them in the library alone (the user, 2026-11-28).
 *  "Have" is importCardPackage's own rule, so a card offered is a card it
 *  would really add. Declined, the references stay as they were, each to be
 *  repaired from its card if wanted. */
function offerDependencies(deps: Card[], setStatus: (c: ComponentChild) => void): void {
  const cards = appState.value.cards;
  const missing = deps.filter(d => !ownCopyOf(d, cards));
  if (missing.length === 0) return;
  // The count alone, no names (2026-12-18, the user: there can be too many —
  // a package of twenty sets brings sixty tunes).
  confirmModal(
    t('newCard.import.deps.title'),
    t(missing.length === 1 ? 'newCard.import.deps.message' : 'newCard.import.deps.messagePlural', { count: missing.length }),
    t('newCard.import.deps.confirm'),
    // No pins: a one-off choice, made once per package (deckPins.ts). No
    // message either: the question just before said what these cards are.
    () => showDeckChoiceModal({
      onConfirm: (deckIds) => { void (async () => {
        try { setStatus(successLine(await importCardPackage(missing, deckIds))); }
        catch (e) { setStatus(errorLine(tsFailure(e))); }
      })(); },
    }),
    { destructive: false },
  );
}

/** A TheSession failure where nothing else says what happened: the network
 *  in its own words, anything else as before (2026-12-06). */
function tsFailure(e: unknown): string {
  return describeFailure(e, message => t('theSession.error', { message }));
}

/** A failed member lookup, told apart: removed, never existed, or the network.
 *  Collapsing the three would send the user looking for the wrong problem. */
function memberErrorStatus(e: unknown): string {
  if (e instanceof MemberUnavailableError) {
    return t(e.reason === 'gone' ? 'theSession.member.gone' : 'theSession.member.notFound');
  }
  return tsFailure(e);
}

/** "✓ 3 imported, 2 already in library skipped, 1 removed from TheSession: …"
 *  — every extra clause is appended to the base sentence so the full stop
 *  lands once, at the end (same shape as irishTuneInfoImport's
 *  buildBatchSummary). */
function batchSummary(imported: number, skipped: number, blocked: SkippedTune[]): string {
  const base = t('theSession.status.batchDone', { count: imported });
  const extras: string[] = [];
  if (skipped > 0) extras.push(t('theSession.status.batchSkipped', { count: skipped }));
  extras.push(...skippedClauses(blocked));
  return extras.length > 0 ? base.replace('.', '') + extras.join('') + '.' : base;
}

/** The one write of a batch of tunes, and its summary: `owned`, the cards its
 *  listing found already here; what turned up here since then is counted with
 *  them (addOrLinkCards). */
async function fileBatch(newCards: Card[], owned: string[], blocked: SkippedTune[], deckIds: Iterable<string>): Promise<string> {
  const added = addedCount(newCards, await fileFetchedCards(newCards, deckIds, owned));
  return batchSummary(added, owned.length + newCards.length - added, blocked);
}

/** Cards already owned, by TheSession tune ID — shared by every batch path
 *  (member tunebook, pasted ID list) to skip re-fetching and still link the
 *  existing card into the target deck. */
function buildExistingByTuneId(): Map<number, string> {
  const map = new Map<number, string>();
  for (const card of Object.values(appState.value.cards)) {
    if (card.externalId?.startsWith('thesession:')) {
      const id = parseInt(card.externalId.slice('thesession:'.length));
      if (!isNaN(id)) map.set(id, card.id);
    }
  }
  return map;
}

/** Parses a pasted delimited ID list ("1;5;97", "1, 5, 97", "1 5 97") — returns
 *  [] unless there are at least two distinct positive integers, so a lone ID
 *  still falls through to the regular single-tune lookup. */
// ── TheSession body ───────────────────────────────────────────────────────────

export interface TheSessionBodyProps {
  ctx: AppContext;
  getTargetDeckIds?: () => Set<string> | undefined;
  onNavigateToCard?: () => void;
  withDeckChoice?: (onReady: () => void, onCancel?: () => void) => void;
  /** Opens the tune tab with this already in its lookup field, as if typed.
   *  One id previews that tune; several joined with ';' arm the batch — the
   *  field's own parser decides, so a caller never has to know which. */
  initialQuery?: string;
}

export function TheSessionBody({ ctx, getTargetDeckIds, onNavigateToCard, withDeckChoice = onReady => onReady(), initialQuery }: TheSessionBodyProps) {
  const [tab, setTab] = useState<'tune' | 'member' | 'bookmarks' | 'sets'>('tune');
  const [status, setStatus] = useState<ComponentChild>('');
  const leaving = useStopOnLeave();

  const setImportedStatus = (cardId: string, cardName: string) => {
    setStatus(successLine(
      <>
        {t('theSession.status.imported', { name: '\x00' }).split('\x00')[0]}
        <span class="text-accent cursor-pointer hover:underline" data-tour="ts-imported" {...PRESSABLE} onClick={() => { ctx.navigate({ view: 'card', cardId }); onNavigateToCard?.(); }}>
          {cardName}
        </span>
        {t('theSession.status.imported', { name: '\x00' }).split('\x00')[1]}
      </>,
    ));
  };

  // ── Shared: import a single tune ──────────────────────────────────────────
  // Fetch, THEN ask where it goes, THEN write. The order matters twice over: a
  // lookup that fails or returns nothing never gets to ask a pointless
  // question, and dismissing the deck modal imports nothing at all.
  const importTune = async (tuneId: number, onSuccess: () => void, setBusy: (b: boolean) => void) => {
    setBusy(true);
    setStatus(t('theSession.status.fetching'));
    const stop = leaving.signal();
    let tune;
    try {
      tune = await fetchTuneById(tuneId);
    } catch (e) {
      if (stop.aborted) return;
      setStatus(errorLine(tsFailure(e)));
      setBusy(false);
      return;
    }
    if (stop.aborted) return;
    withDeckChoice(() => { void (async () => {
      const card = tuneResultToCard(tune);
      const ids = await fileFetchedCards([card], getTargetDeckIds?.() ?? []);
      if (addedCount([card], ids) === 0) {
        setStatus(t('theSession.status.alreadyInLibrary', { name: tune.name }));
        setBusy(false);
      } else {
        setImportedStatus(card.id, card.name);
        onSuccess();
      }
    })().catch(e => { setStatus(errorLine(tsFailure(e))); setBusy(false); }); }, () => { setStatus(''); setBusy(false); });
  };

  /** Shared: import a list of tune IDs (e.g. pasted "1;5;97"), same shape as
   *  the member tunebook batch import below. */
  const importIds = async (
    ids: number[],
    onProgress: (loaded: number, total: number) => void,
    onDone: () => void,
  ): Promise<void> => {
    setStatus(t('theSession.status.fetching'));
    const stop = leaving.signal();
    let fetched;
    try {
      const existingCardIdByTuneId = buildExistingByTuneId();
      const { tunes, skippedIds, blocked } = await fetchTunesByIds(ids, onProgress, id => existingCardIdByTuneId.has(id), undefined, stop);
      fetched = { newCards: tunes.map(tune => tuneResultToCard(tune)), skippedIds, blocked, existingCardIdByTuneId };
    } catch (e) {
      if (stop.aborted) return;
      setStatus(errorLine(tuneFetchStatus(e, 'theSession.error')));
      onDone();
      return;
    }
    if (stop.aborted) return;
    const { newCards, skippedIds, blocked, existingCardIdByTuneId } = fetched;
    // The whole batch came back empty (every id blocked or unknown): there is
    // no card to place, so the deck question would have no subject.
    if (newCards.length === 0 && skippedIds.length === 0) {
      setStatus(<InlineStatus tone="warn">{batchSummary(0, 0, blocked)}</InlineStatus>);
      onDone();
      return;
    }
    withDeckChoice(() => { void (async () => {
      setStatus(successLine(await fileBatch(newCards, skippedIds.map(id => existingCardIdByTuneId.get(id)!), blocked, getTargetDeckIds?.() ?? [])));
      onDone();
    })().catch(e => { setStatus(errorLine(tsFailure(e))); onDone(); }); }, () => { setStatus(''); onDone(); });
  };

  return (
    <div class="space-y-3">
      <div data-tour="ts-tabs">
        <Segmented
          value={tab}
          // Another tab, another question: the last one's answer (« Morceau
          // introuvable. ») must not stand under it (the tester, 2026-12-06).
          // An id list runs here, above its tab: stopped by hand, as the other
          // tabs' imports stop by leaving with them.
          onChange={next => { if (next === tab) return; leaving.stop(); setTab(next); setStatus(''); }}
          options={[
            { value: 'tune', label: t('theSession.tabTune') },
            { value: 'member', label: t('theSession.tabMember') },
            { value: 'bookmarks', label: t('theSession.tabBookmarks') },
            { value: 'sets', label: t('theSession.tabSets') },
          ]}
        />
      </div>

      <div class="space-y-3">
        {tab === 'tune' && (
          <TuneTab setStatus={setStatus} importTune={importTune} importIds={importIds} initialQuery={initialQuery} />
        )}
        {tab === 'member' && (
          <MemberTab getTargetDeckIds={getTargetDeckIds} withDeckChoice={withDeckChoice} setStatus={setStatus} />
        )}
        {tab === 'bookmarks' && (
          <BookmarksTab getTargetDeckIds={getTargetDeckIds} withDeckChoice={withDeckChoice} setStatus={setStatus} />
        )}
        {tab === 'sets' && (
          <SetsTab getTargetDeckIds={getTargetDeckIds} withDeckChoice={withDeckChoice} setStatus={setStatus} />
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
  const suggestions = useSuggestions<{ id: number; name: string; type: string; via?: string }>();
  const [progress, setProgress] = useState<number | null>(null);

  const debounce = useDebounce();
  const latest = useLatestOnly();

  useEffect(() => { focusIfDesktop(inputRef.current!); }, []);

  // Kick off the local tune-name index as soon as this tab is shown
  // (fire-and-forget) — by the time the user finishes typing, it's usually
  // already resolved. Cheap on every call after the first (see
  // tuneNameIndexService.ts): what is kept is read, and the sync of
  // TheSession's data looks at the published meta.json once a tab.
  useEffect(() => { void ensureTuneSearchIndex().catch(() => { /* handled per-search below */ }); }, []);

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
      void holdUpdateDuring(() => importIds(ids, (loaded, total) => { setProgress(Math.round((loaded / total) * 100)); setStatus(t('theSession.status.fetchingTunes', { loaded, total })); }, () => {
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
      setInfo(ids.length === 1 ? t('theSession.ids.preview', { count: ids.length }) : t('theSession.ids.previewPlural', { count: ids.length }));
      return;
    }
    if (/^\d+$/.test(trimmed)) {
      debounce.schedule(async () => {
        setStatus(t('theSession.status.fetching'));
        const fresh = latest.begin();
        try {
          const tune = await fetchTuneById(parseInt(trimmed));
          if (!fresh()) return;
          setPendingId(tune.id); setPendingIds(null);
          setInfo(`${tune.name} · ${tune.type}`);
          setStatus('');
        } catch (e) {
          if (!fresh()) return;
          // 451 is not "no such tune": it exists and was taken down. Calling
          // that "not found" sends the user hunting for a typo they didn't make.
          // Not found only on the server's own 404: offline, or a server
          // error, used to read as a typo too (2026-12-06).
          setStatus(errorLine(e instanceof TuneUnavailableError ? t('theSession.id.unavailable')
            : e instanceof HttpError && e.status === 404 ? t('theSession.id.notFound')
            : tsFailure(e)));
        }
      }, 150);
    } else if (trimmed.length >= 2) {
      debounce.schedule(async () => {
        setStatus(t('theSession.status.searching'));
        const fresh = latest.begin();
        try {
          let tunes: Array<{ id: number; name: string; type: string; via?: string }>;
          try {
            // Local-first: TheSession's own /tunes/search has proven
            // unreliable in practice. Falls back to it below only if the
            // local index genuinely isn't available (offline on a device
            // that has never synced it, or the sync itself failed).
            //
            // Deliberately NOT extended to "the index returned no match":
            // the index mirrors adactio/TheSession-data and lags the live
            // site, so a tune added in the last few days is absent from it —
            // but querying the unreliable remote search on every empty result
            // is a worse trade than missing those few. Settled call, don't
            // re-add it.
            const index = await ensureTuneSearchIndex();
            tunes = searchLocalTuneIndex(index, trimmed);
          } catch {
            const remote = await searchTunes(trimmed);
            // TheSession names the alias it matched on; shown the same way.
            tunes = sortByRelevance(remote, trimmed).map(r => ({ ...r, via: r.alias }));
          }
          if (!fresh()) return;
          suggestions.show(tunes);
          // Nothing found while the aliases could not load: said, since the
          // name searched for may well be one (2026-12-06). With results, the
          // fallback stays silent, as decided.
          setStatus(tunes.length ? '' : aliasesUnavailable()
            ? <InlineStatus tone="warn">{t('theSession.noResultsNoAliases')}</InlineStatus>
            : t('theSession.noResults'));
        } catch (e) { if (fresh()) setStatus(errorLine(tsFailure(e))); }
      }, 300);
    }
  };

  // Arrived with something to look up (repairing a broken card reference):
  // play it through the SAME path a keystroke takes, so one id previews and
  // several arm the batch without this knowing the difference. Once, on mount
  // — afterwards the field belongs to the user.
  useEffect(() => { if (initialQuery) onInputChange(initialQuery); }, []);

  const pick = (tune: { id: number; name: string; type: string }) => {
    // Picked from the list of a search: one still under way has nothing to add.
    latest.cancel();
    setValue(tune.name);
    suggestions.close();
    setPendingId(tune.id); setPendingIds(null);
    // The type alone: the field already holds the name picked — an id typed
    // gets the name too, being all it shows (the user, 2026-12-19; the member
    // tabs' rule).
    setInfo(tune.type);
    setStatus('');
  };

  const knownIds = () => new Set(
    Object.values(appState.value.cards)
      .map(c => c.externalId)
      .filter((id): id is string => !!id && id.startsWith('thesession:'))
      .map(id => parseInt(id.slice('thesession:'.length), 10)),
  );

  return (
    <>
      <div class="flex gap-2" data-tour="ts-tune">
        <InputRow
          inputRef={inputRef}
          placeholder={t('theSession.tune.placeholder')}
          title={t('theSession.ids.hint')}
          value={value}
          info={info}
          eye={pendingId !== null && pendingIds === null ? { url: externalSourceLink(`thesession:${pendingId}`)!.url, site: 'TheSession' } : null}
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
          {t('theSession.id.import')}
        </button>
      </div>

      <ImportProgress percent={progress} />

      <SuggestDropdown
        tourFloat
        anchorRef={inputRef}
        items={suggestions.items}
        open={suggestions.open}
        onPick={pick}
        renderItem={(tune) => (
          <>
            <div class="flex-1 min-w-0">
              <span class="text-sm text-primary name-wrap block">{tune.name}</span>
              <span class="text-xs text-dim truncate block">
                {tune.via !== undefined ? `${tune.type} · ${t('search.viaAlias', { alias: tune.via })}` : tune.type}
              </span>
            </div>
            {knownIds().has(tune.id) && (
              <span class="text-success shrink-0" title={t('common.alreadyInLibrary')}><CheckIcon size={12} /></span>
            )}
            <SourceEye url={externalSourceLink(`thesession:${tune.id}`)!.url} site="TheSession" />
          </>
        )}
      />
    </>
  );
}

// ── The member tabs: one field, three imports ─────────────────────────────────
// Tunebook, bookmarks and sets all start from a member, found by id or by name,
// and differ only in what they count once found and what they import. The
// field, its lookup and its preview are one since 2026-11-26: each tab had a
// copy of them, word for word.

/** What a member tab says of a member once found: what it would import from
 *  them, and — when that is nothing — what to say instead. */
interface MemberPreview {
  name: string;
  size: string;
  /** Nothing to import: an ordinary account, not an error — said, and
   *  nothing left to press. */
  empty?: string;
}

/** A member tab's field: a member looked up by id or searched by name, and
 *  previewed by the tab's own `preview`. `memberId` is set once one is found
 *  with something to import. */
function useMemberLookup(setStatus: (c: ComponentChild) => void, preview: (memberId: number) => Promise<MemberPreview>) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [value, setValue] = useState('');
  const [info, setInfo] = useState('');
  const [memberId, setMemberId] = useState<number | null>(null);
  const suggestions = useSuggestions<MemberSearchResult>();
  const debounce = useDebounce();
  const latest = useLatestOnly();

  useEffect(() => { focusIfDesktop(inputRef.current!); }, []);

  // `byId` is passed, never re-derived from `value`: this runs after a debounce
  // and after a state update, so the `value` it closes over is the one from the
  // render that scheduled it — the text BEFORE the keystroke that asked for
  // this preview. The caller is the only one who knows without guessing.
  const showMemberPreview = async (id: number, byId: boolean) => {
    const fresh = latest.begin();
    setMemberId(null);
    setInfo('');
    setStatus(t('theSession.status.fetching'));
    try {
      const found = await preview(id);
      if (!fresh()) return;
      setInfo(byId ? `${found.name} · ${found.size}` : found.size);
      if (found.empty) { setStatus(found.empty); return; }
      setMemberId(id);
      setStatus('');
    } catch (e) {
      if (!fresh()) return;
      setStatus(errorLine(memberErrorStatus(e)));
      setMemberId(null);
    }
  };

  const onInput = (val: string) => {
    debounce.cancel();
    latest.cancel();
    setValue(val);
    setInfo(''); setMemberId(null);
    suggestions.clear(); setStatus('');
    const trimmed = val.trim();
    if (!trimmed) return;
    if (/^\d+$/.test(trimmed)) {
      // Debounced like the name search beside it, which always was. An ID is
      // typed digit by digit and every prefix is a valid member, so "12345"
      // used to ask TheSession about five different people — and show whichever
      // answered last.
      debounce.schedule(() => { void showMemberPreview(parseInt(trimmed), true); }, 300);
    } else if (trimmed.length >= 2) {
      debounce.schedule(async () => {
        setStatus(t('theSession.status.searching'));
        const fresh = latest.begin();
        try {
          const members = await searchMembers(trimmed);
          if (!fresh()) return;
          const sorted = sortByRelevance(members, trimmed);
          suggestions.show(sorted);
          setStatus(sorted.length ? '' : t('theSession.noResults'));
        } catch (e) { if (fresh()) setStatus(errorLine(tsFailure(e))); }
      }, 300);
    }
  };

  const pick = (m: MemberSearchResult) => {
    setValue(m.name);
    suggestions.close();
    void showMemberPreview(m.id, false);
    setStatus('');
  };

  return { inputRef, value, info, memberId, suggestions, onInput, pick };
}

/** A member tab on screen: the field, its import button, the bar of a batch
 *  under way, the suggestions. */
function MemberField({ lookup, busy, progress, importLabel, onImport, page }: {
  lookup: ReturnType<typeof useMemberLookup>;
  busy: boolean;
  progress: number | null;
  importLabel: string;
  onImport: () => void;
  /** The member's page the suggestions' eye opens: the one of what this tab
   *  imports (the user, 2026-12-19: as for the tunes). */
  page: 'tunebook' | 'bookmarks' | 'sets';
}) {
  const { inputRef, value, info, memberId, suggestions, onInput, pick } = lookup;
  return (
    <>
      <div class="flex gap-2">
        <InputRow
          inputRef={inputRef}
          placeholder={t('theSession.member.placeholder')}
          value={value}
          info={info}
          eye={memberId !== null ? { url: `https://thesession.org/members/${memberId}/${page}`, site: 'TheSession' } : null}
          disabled={busy}
          onInput={onInput}
          onFocus={suggestions.onFocus}
          onBlur={suggestions.onBlur}
          onKeyDown={(e) => {
            // Only when it closes the list: see the tune field above.
            if (e.key === 'Escape' && suggestions.open) { e.stopPropagation(); suggestions.close(); }
            if (e.key === 'Enter' && memberId !== null) onImport();
          }}
        />
        <button class="btn-primary text-xs shrink-0" disabled={busy || memberId === null} onClick={onImport}>
          {importLabel}
        </button>
      </div>

      <ImportProgress percent={progress} />

      <SuggestDropdown
        tourFloat
        anchorRef={inputRef}
        items={suggestions.items}
        open={suggestions.open}
        onPick={pick}
        renderItem={(m) => (
          <>
            <span class="text-sm text-primary name-wrap flex-1 min-w-0">{m.name}</span>
            <SourceEye url={`https://thesession.org/members/${m.id}/${page}`} site="TheSession" />
          </>
        )}
      />
    </>
  );
}

interface MemberTabProps {
  getTargetDeckIds?: () => Set<string> | undefined;
  withDeckChoice: (onReady: () => void, onCancel?: () => void) => void;
  setStatus: (c: ComponentChild) => void;
}

// ── Tab: Member (the member's whole tunebook) ─────────────────────────────────

function MemberTab({ getTargetDeckIds, withDeckChoice, setStatus }: MemberTabProps) {
  const leaving = useStopOnLeave();
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<number | null>(null);
  const lookup = useMemberLookup(setStatus, async (memberId) => {
    const info = await fetchMemberInfo(memberId);
    return {
      name: info.name,
      size: t(info.tunebook === 1 ? 'theSession.member.tuneCount' : 'theSession.member.tuneCountPlural', { n: info.tunebook }),
      empty: info.tunebook === 0 ? t('theSession.member.emptyTunebook') : undefined,
    };
  });

  const doImportAll = async () => {
    const memberId = lookup.memberId;
    if (memberId === null) return;
    setBusy(true);
    setProgress(0);
    setStatus(t('theSession.status.fetchingPage'));
    const stop = leaving.signal();
    try {
      const existingCardIdByTuneId = buildExistingByTuneId();
      const { tunes, skippedIds, blocked } = await fetchMemberTunes(memberId, (loaded, total, phase) => {
        setProgress(Math.round((loaded / total) * 100));
        setStatus(phase === 'pages' ? t('theSession.status.collectingIds', { loaded, total }) : t('theSession.status.fetchingTunes', { loaded, total }));
      }, id => existingCardIdByTuneId.has(id), stop);
      if (stop.aborted) return;
      const newCards = tunes.map(tune => tuneResultToCard(tune));
      // The tunebook yielded nothing to file — asking for a destination would
      // be a question about no cards at all.
      if (newCards.length === 0 && skippedIds.length === 0) {
        setProgress(100);
        setStatus(<InlineStatus tone="warn">{batchSummary(0, 0, blocked)}</InlineStatus>);
        setBusy(false);
        return;
      }
      withDeckChoice(() => { void (async () => {
        // Already-owned tunes were skipped above (no re-fetch), but they
        // still belong in the chosen decks if they were missing there.
        const summary = await fileBatch(newCards, skippedIds.map(id => existingCardIdByTuneId.get(id)!), blocked, getTargetDeckIds?.() ?? []);
        setProgress(100);
        setStatus(successLine(summary));
        setBusy(false);
      })().catch(e => { setStatus(errorLine(tsFailure(e))); setProgress(null); setBusy(false); }); }, () => { setStatus(''); setProgress(null); setBusy(false); });
    } catch (e) {
      if (stop.aborted) return;
      setStatus(errorLine(tuneFetchStatus(e, 'theSession.error')));
      setBusy(false);
    }
  };

  return <MemberField lookup={lookup} busy={busy} progress={progress} importLabel={t('theSession.member.importAll')} onImport={() => void holdUpdateDuring(doImportAll)} page="tunebook" />;
}

// ── Tab: Bookmarks (the settings a member has starred) ────────────────────────
// The same shape as the tunebook and sets tabs, down to the two-phase bar: the
// bookmarks endpoint reports `total` and `pages`, so the listing is a fraction
// and the size can be previewed before anything is imported.
//
// The preview costs its own request rather than reading the member payload's
// `bookmarks` field, which counts recordings and discussions too — see the
// Bookmarks section of theSessionService for the arithmetic.
//
// What makes bookmarks worth their own tab: a bookmark names a SETTING, so each
// tune created here opens on the very version the member starred.

function BookmarksTab({ getTargetDeckIds, withDeckChoice, setStatus }: MemberTabProps) {
  const leaving = useStopOnLeave();
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<number | null>(null);
  const lookup = useMemberLookup(setStatus, async (memberId) => {
    // Together, not one then the other: this tab is the only one whose
    // preview needs two requests, and chaining them would make it the
    // slowest of the four for no reason.
    const [found, n] = await Promise.all([fetchMemberInfo(memberId), fetchMemberBookmarkCount(memberId)]);
    return {
      name: found.name,
      size: t('theSession.bookmarks.count', { n }),
      empty: n === 0 ? t('theSession.bookmarks.none') : undefined,
    };
  });

  const doImportAll = async () => {
    const memberId = lookup.memberId;
    if (memberId === null) return;
    setBusy(true); setProgress(0);
    const stop = leaving.signal();
    try {
      // Phase one: the listing, paged towards the total the endpoint reports.
      const bookmarks = await fetchMemberBookmarks(memberId, (loaded, total) => {
        setProgress(Math.round((loaded / total) * 50));
        setStatus(t('theSession.bookmarks.collecting', { loaded, total }));
      }, stop);
      if (stop.aborted) return;
      if (bookmarks.length === 0) {
        setStatus(t('theSession.bookmarks.none'));
        setProgress(null);
        return;
      }

      // Phase two: create what is missing. An already-owned tune is skipped
      // whole, exactly as in every other import path — its starred setting is
      // the user's own choice and no import gets to overwrite it.
      const existingByTuneId = buildExistingByTuneId();
      const todo = bookmarks.filter(b => !existingByTuneId.has(b.tuneId));
      const skipped = bookmarks.length - todo.length;
      const newCards: Card[] = [];
      const blocked: SkippedTune[] = [];
      for (let i = 0; i < todo.length; i++) {
        const bookmark = todo[i]!;
        setStatus(t('theSession.status.fetchingTunes', { loaded: i + 1, total: todo.length }));
        setProgress(50 + Math.round(((i + 1) / todo.length) * 50));
        try {
          newCards.push(await buildTuneCardWithSetting(bookmark));
        } catch (e) {
          // Not to be had (451, 404): gone past; the network ends the batch.
          const skippedTune = skippableTune(e, bookmark.tuneId, bookmark.name || undefined);
          if (!skippedTune) throw e;
          blocked.push(skippedTune);
        }
        if (stop.aborted) return;
      }

      // Everything is fetched by now, so the deck question is asked over a
      // known set of cards — and skipped entirely when there is none.
      if (newCards.length === 0 && skipped === 0) {
        setProgress(100);
        setStatus(<InlineStatus tone="warn">{batchSummary(0, 0, blocked)}</InlineStatus>);
        setBusy(false);
        return;
      }
      withDeckChoice(() => { void (async () => {
        // Bookmarks ARE tunes, so the deck choice applies to them directly —
        // unlike a set import, where the deck belongs to the set card and the
        // tunes it pulls in land unfiled.
        const owned = bookmarks.map(b => existingByTuneId.get(b.tuneId)).filter((id): id is string => !!id);
        const summary = await fileBatch(newCards, owned, blocked, getTargetDeckIds?.() ?? []);
        setProgress(100);
        setStatus(successLine(summary));
        setBusy(false);
      })().catch(e => { setStatus(errorLine(tsFailure(e))); setProgress(null); setBusy(false); }); }, () => { setStatus(''); setProgress(null); setBusy(false); });
    } catch (e) {
      if (stop.aborted) return;
      setStatus(errorLine(e instanceof MemberUnavailableError ? memberErrorStatus(e) : tuneFetchStatus(e, 'theSession.error')));
      setBusy(false);
    }
  };

  return <MemberField lookup={lookup} busy={busy} progress={progress} importLabel={t('theSession.member.importAll')} onImport={() => void holdUpdateDuring(doImportAll)} page="bookmarks" />;
}

// ── Tab: Sets (a member's published sets) ─────────────────────────────────────
// Sets are only ever reachable through their member: TheSession has no set
// search, and /sets/{id} is a 404 — the member is part of a set's very address.
// So this shares the tunebook tab's member lookup and differs after it: instead
// of importing everything, it lists what the member has and lets you pick.

function SetsTab({ getTargetDeckIds, withDeckChoice, setStatus }: MemberTabProps) {
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<number | null>(null);
  const leaving = useStopOnLeave();
  // One cheap request that answers "does this member exist, and is there
  // anything to page through" before any paging begins.
  const lookup = useMemberLookup(setStatus, async (memberId) => {
    const found = await fetchMemberInfo(memberId);
    return {
      name: found.name,
      size: t('theSession.sets.count', { n: found.sets }),
      empty: found.sets === 0 ? t('theSession.sets.none') : undefined,
    };
  });

  const doImportAll = async () => {
    const memberId = lookup.memberId;
    if (memberId === null) return;
    setBusy(true); setProgress(0);
    const stop = leaving.signal();
    let sets;
    try {
      // Phase one: the listing, which for a prolific member runs to dozens of
      // pages (539 sets over 54 requests for member 1) — hence a progress bar
      // rather than a silent wait.
      sets = await fetchMemberSets(memberId, (loaded, total) => {
        setProgress(Math.round((loaded / total) * 50));
        setStatus(t('theSession.sets.loading', { loaded, total }));
      }, stop);
    } catch (e) {
      if (stop.aborted) return;
      setStatus(errorLine(tuneFetchStatus(e, 'theSession.error')));
      setBusy(false);
      return;
    }
    if (stop.aborted) return;
    if (sets.length === 0) {
      setProgress(100);
      setStatus(t('theSession.sets.done', { sets: 0, tunes: 0 }));
      setBusy(false);
      return;
    }
    // The deck answer is taken here, once the listing has proved there is
    // something to file, and before the sets themselves are fetched — the
    // part that takes long.
    withDeckChoice(() => { void importSets(sets!, stop); }, () => { setStatus(''); setProgress(null); setBusy(false); });
  };

  /** All or nothing (2026-11-06): every set is fetched first, then ONE write
   *  files them all — as the tunebook import above does. It used to write set
   *  by set, which copied the whole library per set and left half an import
   *  behind when it stopped. Closing the dialog part-way now writes nothing,
   *  and so does a failure: the error is said, the library is untouched. */
  const importSets = async (sets: Awaited<ReturnType<typeof fetchMemberSets>>, stop: AbortSignal) => {
    let created = 0, imported = 0, skipped = 0;
    try {
      /** Sets already in the library, to be filed into the chosen decks only. */
      const alreadyIds: string[] = [];
      const built: { setCard: Card; newTunes: Card[] }[] = [];
      /** Tunes this run is creating, so a tune two sets play is created once:
       *  nothing is in the state until the end. */
      const createdInRun: Record<string, Card> = {};
      // Phase two: one set at a time.
      for (let i = 0; i < sets.length; i++) {
        if (stop.aborted) return;
        const set = sets[i]!;
        setProgress(50 + Math.round((i / sets.length) * 50));

        // A set already in the library is SKIPPED, exactly as an already-owned
        // tune is: an import never rewrites an existing card, it only files it
        // into the chosen decks. Bringing a set back in line with TheSession is
        // a separate, deliberate act — "Refresh tunes" on its source pin. The
        // check comes before any fetch, so a skipped set costs no network.
        const already = findByExternalId(setExternalId(set.memberId, set.id), appState.value.cards);
        if (already) { skipped++; alreadyIds.push(already.id); continue; }

        setStatus(t('theSession.sets.importing', { name: set.name, n: i + 1, total: sets.length }));
        const one = await buildSetCards(set, { ...appState.value.cards, ...createdInRun }, defaultTuneRepeat(appState.value), undefined, stop);
        for (const tune of one.newTunes) createdInRun[tune.id] = tune;
        built.push(one);
      }
      if (stop.aborted) return;
      setStatus(t('sessions.batch.saving'));
      await mutateWithRule(s => {
        const deckIds = getTargetDeckIds?.() ?? [];
        // The deck choice applies to the SETS — that is what was imported.
        // Tunes created along the way land in the library with no deck; they
        // are reachable from the set, and each shows it under "played in
        // these sets". Filing them is the user's call, later or never.
        const newTunes = built.flatMap(b => b.newTunes);
        const tuneIds = addOrLinkCards(s, newTunes, []);
        // A tune that reached the library while the sets were fetched is used
        // in the place of the one fetched: the sets point at that card.
        for (const { setCard } of built) {
          setCard.tunes = setCard.tunes?.map(ref => ({ ...ref, id: tuneIds.get(ref.id) ?? ref.id }));
        }
        const setCards = built.map(b => b.setCard);
        const setIds = addOrLinkCards(s, setCards, deckIds, alreadyIds);
        created = addedCount(newTunes, tuneIds);
        imported = addedCount(setCards, setIds);
        skipped += setCards.length - imported;
      });
      setProgress(100);
      setStatus(successLine(
        t('theSession.sets.done', { sets: imported, tunes: created })
        + (skipped > 0 ? t('theSession.sets.doneSkipped', { count: skipped }) : ''),
      ));
    } catch (e) {
      if (!stop.aborted) setStatus(errorLine(tuneFetchStatus(e, 'theSession.error')));
    } finally {
      setBusy(false);
    }
  };

  return <MemberField lookup={lookup} busy={busy} progress={progress} importLabel={t('theSession.sets.importAll')} onImport={() => void holdUpdateDuring(doImportAll)} page="sets" />;
}

// ── New Card modal (hierarchical flow) ─────────────────────────────────────────

type Step = 'root' | 'create' | 'import' | 'thesession' | 'irishtuneinfo' | 'json' | 'json-file' | 'share';

const BACK_PARENT: Partial<Record<Step, Step>> = {
  create: 'root', import: 'root',
  thesession: 'import', irishtuneinfo: 'import', json: 'import',
  'json-file': 'json', share: 'json',
};

/** Whether Cadence's own cards are the only thing to import from: TheSession
 *  and irishtune.info are the Irish trad extension's options
 *  (services/extensions.ts). */
function onlyCadenceCards(): boolean {
  return !theSessionOffered() && !irishTuneInfoOffered();
}

/** Where ← leads. When only Cadence's own cards are left, the import step IS
 *  theirs (ImportStep), so its two choices climb straight to it. */
function backParent(step: Step): Step {
  if (onlyCadenceCards() && (step === 'json-file' || step === 'share')) return 'import';
  return BACK_PARENT[step] ?? 'root';
}

/** The import entry's line: the sources actually offered. */
function importDescKey(): string {
  if (onlyCadenceCards()) return 'newCard.importDescPlain';
  return irishTuneInfoOffered() ? 'newCard.importDesc' : 'newCard.importDescTheSession';
}

/** The rows of this wizard are the shared ChoiceCard (components/ui.tsx): its
 *  description is on screen, where it used to be only a tooltip — which a
 *  finger never sees. The icons are all in the accent: the warn and success
 *  they used to wear per row warned of nothing and succeeded at nothing. */
const ICON_SIZE = 20;
/** A page with a pencil — "start a blank one". No icon in icons.tsx draws it
 *  (PencilIcon is the bare pencil of "rename"), so it stays here; the
 *  transcription's "New card" wears it too (transcription/ui/cardModals.tsx). */
export const ICON_CREATE = `<svg width="${ICON_SIZE}" height="${ICON_SIZE}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>`;

const nextStep = <ArrowRightIcon size={16} />;

function RootStep({ navigate }: { navigate: (s: Step) => void }) {
  return (
    <>
      <ChoiceCard icon={<span class="flex" dangerouslySetInnerHTML={{ __html: ICON_CREATE }} />} label={t('newCard.tabCreate')} desc={t('newCard.createDesc')} trailing={nextStep} tour="newcard-create" onClick={() => navigate('create')} />
      <ChoiceCard icon={<ImportTrayIcon size={ICON_SIZE} />} label={t('newCard.tabImport')} desc={t(importDescKey())} trailing={nextStep} tour="newcard-import" onClick={() => navigate('import')} />
    </>
  );
}

function CreateStep({ withDeckChoice, getChosenDeckIds, onOpenCard }: {
  withDeckChoice: (onReady: () => void, onCancel?: () => void) => void;
  getChosenDeckIds: () => Set<string>;
  onOpenCard: (cardId: string) => void;
}) {
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<ComponentChild>('');
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => { inputRef.current?.focus(); }, []);

  const doCreate = async () => {
    const trimmed = name.trim();
    if (!trimmed) { inputRef.current?.focus(); return; }
    setBusy(true);
    let createdId = '';
    await mutate(s => {
      const id   = generateId();
      createdId = id;
      s.cards[id] = { id, name: trimmed, defaultImportance: 1, tags: [], content: { notes: '', attachments: [] } };
      // doCreate only ever runs via withDeckChoice, which guarantees the choice.
      addCardsToDecks(s, getChosenDeckIds(), [id]);
    });
    setStatus(successLine(
      <>
        {t('newCard.create.done', { name: '\x00' }).split('\x00')[0]}
        <span class="text-accent cursor-pointer hover:underline" data-tour="newcard-open" {...PRESSABLE} onClick={() => onOpenCard(createdId)}>{trimmed}</span>
        {t('newCard.create.done', { name: '\x00' }).split('\x00')[1]}
      </>,
    ));
    // `busy` was set on the way in and never cleared, so the button stayed
    // disabled for good and this step could only ever create ONE card per
    // opening (bug found in a browser on 2026-09-06, older than the deck work).
    // It matters more now: pinning a deck exists precisely so that the second,
    // third and fourth card cost fewer clicks than the first.
    setBusy(false);
    setName('');
    inputRef.current?.focus();
  };

  return (
    <>
      {/* One block for the walkthrough to light: the field and its button,
          not the line saying what was made (walkthrough/). */}
      <div class="flex flex-col gap-3" data-tour="newcard-form">
      <label class="label">{t('newCard.nameLabel')}</label>
      <input
        ref={inputRef}
        type="text"
        class="input"
        // Chrome reads "Card name" as the name on a BANK card and offers one.
        // It overlooks "off" there, but a standard value wins over its guess,
        // and this one has nothing to offer.
        autocomplete="transaction-currency"
        aria-label={t('newCard.nameLabel')}
        placeholder={t('newCard.namePlaceholder')}
        value={name}
        onInput={(e) => setName((e.target as HTMLInputElement).value)}
        onKeyDown={(e) => { if (e.key === 'Enter') withDeckChoice(() => { void doCreate(); }); }}
      />
      <button class="btn-primary w-full mt-1" disabled={busy} onClick={() => withDeckChoice(() => { void doCreate(); })}>
        {t('newCard.createBtn')}
      </button>
      </div>
      {status && <div class="text-xs text-muted">{status}</div>}
    </>
  );
}

function ImportStep({ navigate }: { navigate: (s: Step) => void }) {
  // TheSession and irishtune.info are the Irish trad extension's options
  // (services/extensions.ts). With neither, only Cadence's own cards are
  // left, and a menu of one entry would be a click for nothing: their two
  // ways in are shown right here.
  if (onlyCadenceCards()) return <JsonStep navigate={navigate} packages={false} />;
  return (
    <>
      {theSessionOffered() && (
        <ChoiceCard icon={<SearchIcon size={ICON_SIZE} />} label={t('newCard.tabTheSession')} desc={t('newCard.theSessionDesc')} trailing={nextStep} tour="newcard-thesession" onClick={() => navigate('thesession')} />
      )}
      {irishTuneInfoOffered() && (
        <ChoiceCard icon={<GlobeIcon size={ICON_SIZE} />} label={t('newCard.tabIrishTuneInfo')} desc={t('newCard.irishTuneInfoDesc')} trailing={nextStep} tour="newcard-iti" onClick={() => navigate('irishtuneinfo')} />
      )}
      {/* A page, not the import tray: the tray is the entry that led here. */}
      <ChoiceCard icon={<FileIcon size={ICON_SIZE} />} label={t('newCard.tabImportJson')} desc={t('newCard.importJsonDesc')} trailing={nextStep} onClick={() => navigate('json')} />
    </>
  );
}

function JsonStep({ navigate, packages }: { navigate: (s: Step) => void; packages: boolean }) {
  return (
    <>
      <ChoiceCard icon={<FileIcon size={ICON_SIZE} />} label={t('library.export.file')} desc={t(packages ? 'newCard.importPackagesDesc' : 'newCard.importJsonDesc')} trailing={nextStep} onClick={() => navigate('json-file')} />
      <ChoiceCard icon={<ShareIcon size={ICON_SIZE} />} label={t('newCard.share.label')} desc={t('newCard.share.desc')} trailing={nextStep} onClick={() => navigate('share')} />
    </>
  );
}

function JsonFileStep({ getChosenDeckIds, withDeckChoice, packages }: {
  getChosenDeckIds: () => Set<string>;
  withDeckChoice: (onReady: () => void, onCancel?: () => void, message?: string) => void;
  /** Set: a deck or a folder is taken, laid in `into` (null: the top);
   *  unset: cards (importPackageParts). */
  packages: { into: string | null } | undefined;
}) {
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<ComponentChild>('');

  const doImportFile = async (file: File) => {
    setBusy(true); setStatus(t('newCard.import.importing'));
    let parts: CardPackageParts;
    try {
      parts = await readCardPackage(file, appState.value.cards);
    } catch (e) {
      setStatus(failureLine(e, tsFailure));
      setBusy(false);
      return;
    }
    importPackageParts(parts, packages, withDeckChoice, getChosenDeckIds, setStatus, setBusy);
  };

  return (
    <>
      <button
        class="btn-primary w-full text-sm"
        disabled={busy}
        onClick={() => {
          const fileInp = document.createElement('input'); fileInp.type = 'file';
          // The kinds this place takes: the others are still refused, with
          // where they go, when the filter is not applied (ownFormatAccept).
          const accept = ownFormatAccept(packageExtensions(packages ? ['deck', 'folder'] : ['cards']));
          if (accept) fileInp.accept = accept;
          fileInp.onchange = () => {
            const file = fileInp.files?.[0]; if (!file) return;
            void doImportFile(file);
          };
          fileInp.click();
        }}
      >
        {t(packages ? 'newCard.import.pickPackages' : 'newCard.import.pick')}
      </button>
      {status && <div class="text-xs text-muted">{status}</div>}
    </>
  );
}

function ShareStep({ getChosenDeckIds, withDeckChoice, packages }: {
  getChosenDeckIds: () => Set<string>;
  withDeckChoice: (onReady: () => void, onCancel?: () => void, message?: string) => void;
  packages: { into: string | null } | undefined;
}) {
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<ComponentChild>('');
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => { focusIfDesktop(inputRef.current!); }, []);

  const doImport = async () => {
    const trimmed = key.trim();
    if (trimmed.length !== 6) return;
    setBusy(true); setStatus(t('newCard.import.importing'));
    let parts: CardPackageParts;
    try {
      // Bytes, not text: a package is a zip since 2026-11-15 (importExport.ts).
      const file = new File([await downloadShareBlob(trimmed)], `share-${trimmed}.cdc`, { type: 'application/octet-stream' });
      parts = await readCardPackage(file, appState.value.cards);
    } catch (e) {
      setStatus(failureLine(e, shareFailure, true));
      setBusy(false);
      return;
    }
    importPackageParts(parts, packages, withDeckChoice, getChosenDeckIds, setStatus, setBusy);
  };

  return (
    <>
      <div class="flex gap-2">
        <InputRow
          inputRef={inputRef}
          placeholder={t('newCard.share.placeholder')}
          value={key}
          info=""
          maxLength={6}
          disabled={busy}
          onInput={setKey}
          onKeyDown={(e) => { if (e.key === 'Enter') void doImport(); }}
        />
        <button class="btn-primary text-xs shrink-0" disabled={busy || key.trim().length !== 6} onClick={() => void doImport()}>
          {t('newCard.share.importBtn')}
        </button>
      </div>
      {status && <div class="text-xs text-muted">{status}</div>}
    </>
  );
}

/** Opens the modal straight on one source's lookup, already filled in.
 *
 *  The only caller today is the repair of a broken card reference, which knows
 *  exactly which tune is missing and where it came from. Deliberately routed
 *  through this modal rather than importing behind the user's back: the deck
 *  gate lives here (`withDeckChoice`), and nothing should be created without
 *  that decision having been offered. */
export interface NewCardPreset {
  source: 'thesession' | 'irishtuneinfo';
  /** One id, or several joined with ';' — the field's own parser decides. */
  query: string;
}

function NewCardModal({ ctx, initialDeckIds, preset, packages, onClose }: {
  ctx: AppContext; initialDeckIds?: string[]; preset?: NewCardPreset;
  /** Opened on decks and folders alone, by Home's or a folder's import button
   *  (showPackageImportModal): laid in `into` (null: the top), the
   *  file-or-key step the first, with `title` and no ←, nothing having led
   *  to it. Unset, the package imports are of cards. */
  packages?: { into: string | null; title: string };
  onClose: () => void;
}) {
  // A preset skips the menu entirely: the user did not come here to choose a
  // source, they came to repair one precise reference.
  const [step, setStep] = useState<Step>(packages ? 'json' : preset?.source ?? 'root');
  const first: Step = packages ? 'json' : 'root';
  const back = (s: Step): Step => (first === 'json' && (s === 'json-file' || s === 'share') ? 'json' : backParent(s));
  // The decks the last confirmed choice named are what the tabs below read;
  // the pins are this zone's stored ones (deckPins.ts, 2026-12-06). The header
  // button that used to set a destination once for the whole modal is gone
  // (2026-09-06): the question is now asked at each add, where the user is
  // looking.
  const chosenDeckIdsRef = useRef<Set<string>>(new Set(initialDeckIds ?? []));

  /** Gate for every creation/import trigger — a single tune or a whole batch,
   *  which is one "add" either way. `onReady` runs ONLY on confirm: dismissing
   *  the modal cancels the import itself, not just the deck choice, and
   *  `onCancel` is how the caller lets go of the work it already did. Asked
   *  even with no deck in the library: the modal's "+ new deck" is then the
   *  way to make the first one (the user's rule, 2026-10-30).
   *
   *  Callers fetch BEFORE calling this, and skip it entirely when the fetch came
   *  back empty: choosing a destination for zero cards asks a question whose
   *  answer cannot matter. */
  const withDeckChoice = (onReady: () => void, onCancel?: () => void, message?: string): void => {
    showDeckChoiceModal({
      message,
      pinned: deckPins('newCard'),
      // Opened from a deck view: that deck is the context, so it starts ticked
      // every time — ticked, not pinned, and free to be unticked.
      preTicked: initialDeckIds ?? [],
      onConfirm: (deckIds) => { chosenDeckIdsRef.current = new Set(deckIds); onReady(); },
      onDismiss: onCancel,
    });
  };

  // Escape comes through the overlay registry now (main.ts), which knows this
  // overlay's place among everything else on screen. The `!anyModalOpen()`
  // guard that used to be needed here was this file compensating for not
  // having that order — a modal raised from this screen would otherwise have
  // been closed along with the screen underneath it.

  const TITLES: Record<Step, string> = {
    root:         t('newCard.title'),
    create:       t('newCard.tabCreate'),
    import:       t('newCard.tabImport'),
    thesession:   t('newCard.tabTheSession'),
    irishtuneinfo: t('newCard.tabIrishTuneInfo'),
    // Each step after the JSON one is named by the row that led to it: the
    // three of them used to share "Cadence Cards", so the title never moved.
    json:         packages?.title ?? t('newCard.tabImportJson'),
    'json-file':  t('library.export.file'),
    share:        t('newCard.share.label'),
  };

  const onOpenCard = (cardId: string) => { ctx.navigate({ view: 'card', cardId }); onClose(); };

  const backdrop = useBackdropClose(onClose);
  // ← pressed twice to climb two steps, the TheSession tabs gone through one
  // by one: every step and tab is its own height. See usePinnedTop.
  const overlayRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const pinned = usePinnedTop(true, overlayRef, dialogRef);
  const frame = useDialogFrame(overlayRef, dialogRef, TITLES[step]);

  return (
    <div
      ref={overlayRef}
      class={`fixed inset-0 z-50 flex ${pinned.overlayClass} justify-center ${MODAL_BACKDROP}`}
      {...backdrop}
    >
      <div
        ref={dialogRef}
        {...frame}
        class="bg-elevated border border-border rounded-xl shadow-2xl w-full mx-4 overflow-hidden flex flex-col"
        style={{ maxWidth: `min(${MODAL_W.m}, ${modalMaxW(0.9)})`, maxHeight: modalMaxH(0.85), ...pinned.dialogStyle }}
        onPointerDownCapture={pinned.onPointerDownCapture}
        onKeyDownCapture={pinned.onKeyDownCapture}
      >
        {/* The shell's header (modal.tsx), drawn here because this dialog is
            not in the shared stack: same row, same title, same two buttons. */}
        <div class="flex items-center justify-between gap-2 px-5 py-2.5 min-h-[3.25rem] border-b border-border shrink-0">
          <div class="flex items-center gap-2 min-w-0">
            {step !== first && (
              <button class="icon-btn -ml-2 shrink-0" title={t('modal.back')} aria-label={t('modal.back')} onClick={() => setStep(back(step))}><ArrowLeftIcon size={16} /></button>
            )}
            <h2 class={MODAL_TITLE_CLASS}>{TITLES[step]}</h2>
          </div>
          <div class="flex items-center gap-1 shrink-0">
            <button class="icon-btn -mr-2" title={t('common.close')} aria-label={t('common.close')} onClick={onClose}><CrossIcon size={16} /></button>
          </div>
        </div>

        <div class="px-5 py-4 flex flex-col gap-3 overflow-y-auto">
          {step === 'root' && <RootStep navigate={setStep} />}
          {step === 'create' && <CreateStep withDeckChoice={withDeckChoice} getChosenDeckIds={() => chosenDeckIdsRef.current} onOpenCard={onOpenCard} />}
          {step === 'import' && <ImportStep navigate={setStep} />}
          {step === 'thesession' && <TheSessionBody ctx={ctx} getTargetDeckIds={() => chosenDeckIdsRef.current} onNavigateToCard={onClose} withDeckChoice={withDeckChoice} initialQuery={preset?.source === 'thesession' ? preset.query : undefined} />}
          {step === 'irishtuneinfo' && <IrishTuneInfoBody ctx={ctx} getTargetDeckIds={() => chosenDeckIdsRef.current} onNavigateToCard={onClose} withDeckChoice={withDeckChoice} initialQuery={preset?.source === 'irishtuneinfo' ? preset.query : undefined} />}
          {step === 'json' && <JsonStep navigate={setStep} packages={!!packages} />}
          {step === 'json-file' && <JsonFileStep getChosenDeckIds={() => chosenDeckIdsRef.current} withDeckChoice={withDeckChoice} packages={packages} />}
          {step === 'share' && <ShareStep getChosenDeckIds={() => chosenDeckIdsRef.current} withDeckChoice={withDeckChoice} packages={packages} />}
        </div>
      </div>
    </div>
  );
}

function mountNewCardModal(render_: (onClose: () => void) => ComponentChild): void {
  const host = document.createElement('div');
  document.body.appendChild(host);
  // Declared like any dialog, though it is not in the shared stack: without
  // this the back gesture navigated behind it, which is exactly the report
  // that prompted the registry.
  let unregister = () => {};
  const close = () => { unregister(); render(null, host); host.remove(); };
  unregister = registerOverlay(close);
  render(render_(close), host);
}

/** Its package imports are of cards (.cdc): a deck or a folder is refused
 *  there, with where it goes (importPackageParts). */
export function showNewCardModal(ctx: AppContext, initialDeckIds?: string[], preset?: NewCardPreset): void {
  mountNewCardModal(close => <NewCardModal ctx={ctx} initialDeckIds={initialDeckIds} preset={preset} onClose={close} />);
}

/** Home's or a folder's import (2026-12-18, the user): a deck (.cdd) or a
 *  folder (.cdf) brought in here, `into` null being the top of the library.
 *  Cards no deck of it names are asked for, as ever; a package of cards alone
 *  is refused, with where it goes. */
export function showPackageImportModal(ctx: AppContext, into: string | null, title: string): void {
  mountNewCardModal(close => <NewCardModal ctx={ctx} packages={{ into, title }} onClose={close} />);
}
