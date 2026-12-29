import { useEffect, useRef, useState } from 'preact/hooks';
import type { ComponentChild } from 'preact';
import { t } from '../../services/i18nService';
import { TrendIcon, ResetIcon, MusicNoteIcon, PlusIcon, DeckAddIcon } from '../../components/icons';
import { Segmented, Switch, InlineStatus, EmptyState } from '../../components/ui';
import { showDeckChoiceModal, decksContainingCard, isInEveryDeck } from '../../components/deckSelector';
import { deckPins } from '../../components/deckPins';
import { describeFailure, failureCause } from '../../services/networkRequest';
import { showPreviewModal } from '../../components/fileViewer';
import { computeRows, sortRows, formatGain, growthIndex, inflationBetween, netGain, deflateFromRoute, type TuneRow, type GainMode } from '../../services/trendingService';
import { syncPopularityHistory, TrendingUpdateFailed, type SyncProgress } from '../../services/trendingSyncService';
import {
  fetchTuneById, tuneResultToCard, findByExternalId, settingsToMergedAbcFile, type TuneResult,
} from '../../services/theSessionService';
import type { PopularityDb } from '../db';
import type { Card } from '../../types';
import { appState, mutate, navigate, replaceRoute } from '../../store';
import { timeAgo, externalSourceLink } from '../../utils';
import { Sparkline } from './sparkline';
import { fileFetchedCards } from '../../services/fetchedCards';
import { addCardsToDecks } from '../../services/deckService';
import { DateField } from '../../components/dateField';
import { PRESSABLE } from '../../components/pressable';

export interface TrendingRouteParams {
  from?: string;
  to?: string;
  gainMode?: GainMode;
  minTunebooks?: number;
  /** Absent means ON — see DEFLATE_BY_DEFAULT. */
  deflate?: boolean;
}

// ── Trending module UI (routed page under Modules) ────────────────────────────
// Explorer over TheSession's popularity history, ported from the local
// TheSession_PopularityExplorer tool (free date range, absolute/percent gain,
// per-row sparkline) but adapted to Cadence's mobile-first / no-new-dependency
// conventions. Per-row actions (sheet music, add to Cadence) and the shared
// deck-target picker mirror the session module's DetectionCard exactly,
// rather than a separate detail screen.

/** What the module stands on, so that it also runs outside the app — the
 *  standalone Trending page (2026-10-26), which has no user, no library and
 *  no route. */
export interface TrendingEnv {
  /** The history, and how far its loading has got. */
  load: (onProgress: (p: SyncProgress) => void) => Promise<PopularityDb>;
  /** Where the chosen period and filters are kept for the next visit. */
  saveParams: (p: TrendingRouteParams) => void;
  /** The user's library: the "+" and deck buttons, and a known tune's name
   *  leading to its card. Without it every name leads to The Session. */
  library: boolean;
}

/** In the app: the history synced on this device, the filters in the route —
 *  via replaceRoute, not navigate, so tweaking one doesn't spam the back-stack. */
const APP_ENV: TrendingEnv = {
  load: syncPopularityHistory,
  saveParams: p => replaceRoute({ view: 'trending', ...p }),
  library: true,
};

const PAGE_SIZE = 50;
const DEFAULT_MIN_TUNEBOOKS = 300;
const DEFAULT_WINDOW_DAYS = 365;

/** GitHub commit timestamps are ISO strings already starting with YYYY-MM-DD —
 *  exactly what <input type="date"> expects. */
function toDateInputValue(iso: string): string {
  return iso.slice(0, 10);
}

/** Index of the snapshot closest to `targetTime` — used to default "From" to ~1 month ago. */
function closestSnapshotIndex(snapshots: string[], targetTime: number): number {
  let bestIdx = 0;
  let bestDiff = Infinity;
  for (let i = 0; i < snapshots.length; i++) {
    const diff = Math.abs(new Date(snapshots[i]!).getTime() - targetTime);
    if (diff < bestDiff) { bestDiff = diff; bestIdx = i; }
  }
  return bestIdx;
}

/** The filter bar's fields: the `.input` look, at the bar's small size. */
const FIELD_CLASS = 'input text-xs px-2 py-1';

// ── Row ───────────────────────────────────────────────────────────────────────

interface RowProps {
  row: TuneRow;
  rank: number;
  gainMode: GainMode;
  getTune: (id: number) => Promise<TuneResult>;
  /** Decks pinned on this page — ticked again in the deck choice modal, which
   *  opens on every add and every link (see components/deckSelector.tsx). */
  getPinnedDeckIds: () => Set<string>;
  library: boolean;
}

function TrendingRow({ row, rank, gainMode, getTune, getPinnedDeckIds, library }: RowProps) {
  const [sheetBusy, setSheetBusy] = useState(false);
  const [sheetError, setSheetError] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [actionError, setActionError] = useState(false);

  const externalId = `thesession:${row.id}`;
  const known = library ? findByExternalId(externalId, appState.value.cards) : undefined;

  const doViewSheet = async () => {
    setSheetBusy(true);
    try {
      const tune = await getTune(row.id);
      if (tune.settings.length > 0) showPreviewModal(settingsToMergedAbcFile(tune.settings, tune));
      setSheetError(false);
    } catch {
      setSheetError(true);
    } finally {
      setSheetBusy(false);
    }
  };

  /** Writes an already-fetched card — the tune is downloaded BEFORE the deck
   *  question, so a failed lookup never wastes the answer and dismissing the
   *  modal imports nothing. fileFetchedCards looks the externalId up again,
   *  that gap being wide enough for the tune to arrive by another route. */
  const commitAdd = async (card: Card, deckIds: string[]) => {
    setActionBusy(true);
    try {
      await fileFetchedCards([card], deckIds);
      setActionError(false);
    } catch {
      setActionError(true);
    } finally {
      setActionBusy(false);
    }
  };

  const doLink = async (deckIds: string[]) => {
    if (!known) return;
    setActionBusy(true);
    try {
      await mutate(s => { addCardsToDecks(s, deckIds, [known.id]); });
    } finally {
      setActionBusy(false);
    }
  };

  // Same rule as the session feed: ask every time, and skip the question only
  // when there is no deck to ask about.
  const onAddClick = () => {
    void (async () => {
      setActionBusy(true);
      let card: Card;
      try {
        card = tuneResultToCard(await getTune(row.id));
        setActionError(false);
      } catch {
        setActionError(true);
        setActionBusy(false);
        return;
      }
      setActionBusy(false);
      showDeckChoiceModal({ pinned: getPinnedDeckIds(), onConfirm: (ids) => { void commitAdd(card, ids); } });
    })();
  };

  const onLinkClick = () => {
    if (!known) return;
    showDeckChoiceModal({
      pinned: getPinnedDeckIds(),
      alreadyIn: decksContainingCard(known.id),
      onConfirm: (ids) => { void doLink(ids); },
    });
  };

  return (
    // A card: `surface`; none yet: the page's `bg` — as a detection in an
    // analysis (see DetectionCard).
    // Without a library (the standalone page) every row is shown as known.
    //
    // One line at every width, the name wrapping where it does not fit rather
    // than truncated (2026-11-16: the user's pick among six mock-ups). The rank
    // sits over the top-left corner, out of the layout, so the name keeps its
    // room; the gain goes under the curve it sums up.
    <div class={`relative p-2.5 rounded-lg border border-border ${known || !library ? 'bg-surface' : 'bg-bg'}`} data-tour="trending-row">
      <span class="absolute top-[3px] left-1.5 text-2xs leading-none text-dim tabular-nums pointer-events-none">{rank}</span>
      <div class="flex items-center gap-3">

        {/* Icons to the left of the name, same order/placement as the session
           module's DetectionCard row (ABC preview, then add-to-Cadence). A
           24 px disc in a 32 px target: the look of the row, a finger's size.
           Spaced like there too (gap-1): the targets' own margin already spaces
           the discs, and the row's gap-3 set them apart from each other. */}
        <div class="flex items-center gap-1 shrink-0">
          <button
            class="group icon-btn"
            title={t('trending.viewSheet')}
            aria-label={t('trending.viewSheet')}
            data-tour="trending-sheet"
            disabled={sheetBusy}
            onClick={() => void doViewSheet()}
          >
            <span class="icon-disc"><MusicNoteIcon size={12} /></span>
          </button>

          {!library ? null : known ? (
            // Card already exists: offer to put it in a deck instead — additive
            // only, never unlinks from decks left unticked. Shown with no deck at
            // all too: the modal's "+ new deck" is then the way to make the first.
            <button
              class={`group icon-btn ${isInEveryDeck(known.id) ? 'opacity-40' : ''}`}
              title={isInEveryDeck(known.id) ? t('deckChoice.inEveryDeck') : t('trending.linkToDeck')}
              aria-label={isInEveryDeck(known.id) ? t('deckChoice.inEveryDeck') : t('trending.linkToDeck')}
              disabled={actionBusy}
              onClick={onLinkClick}
            >
              <span class="icon-disc"><DeckAddIcon size={12} /></span>
            </button>
          ) : (
            <button
              class="group icon-btn"
              title={t('trending.add')}
              aria-label={t('trending.add')}
              disabled={actionBusy}
              onClick={onAddClick}
            >
              <span class="icon-disc"><PlusIcon size={12} /></span>
            </button>
          )}
        </div>

        <div class="flex-1 min-w-0">
          {known ? (
            <span
              class="block w-fit max-w-full break-words leading-snug text-sm text-primary cursor-pointer hover:text-accent transition-colors"
              {...PRESSABLE}
              onClick={() => navigate({ view: 'card', cardId: known.id })}
            >
              {row.name}
            </span>
          ) : (
            // Muted, as in an analysis and the detection library: no card yet.
            <a
              class={`block w-fit max-w-full break-words leading-snug text-sm ${library ? 'text-muted' : 'text-primary'} hover:text-accent transition-colors`}
              href={externalSourceLink(externalId)!.url}
              target="_blank"
              rel="noopener"
            >
              {row.name}
            </a>
          )}
          <div class="text-xs text-dim">{t('trending.tunebooks', { n: row.endValue })}</div>
          {/* On the row, not in the button's tooltip only, where a finger
              never finds it. */}
          {sheetError && <div class="text-2xs text-danger">{t('trending.detailLoadError')}</div>}
          {actionError && <div class="text-2xs text-danger">{t('trending.addFailed')}</div>}
        </div>

        <div class="flex flex-col items-center gap-0.5 shrink-0">
          <Sparkline values={row.periodValues} width={50} height={22} />
          {/* Coloured on the figure actually shown, not on the raw gain: deflated,
              a tune can gain 30 tunebooks and still be below its baseline, and a
              green "−12" is a straight contradiction. */}
          <span class={`text-xs font-semibold ${netGain(row) >= 0 ? 'text-success' : 'text-danger'}`}>{formatGain(row, gainMode)}</span>
        </div>
      </div>
    </div>
  );
}

// ── Module ────────────────────────────────────────────────────────────────────

export function TrendingModule({ initial, env = APP_ENV }: { initial?: TrendingRouteParams; env?: TrendingEnv }) {
  const [dbState, setDbState] = useState<PopularityDb | null>(null);
  const [startIdx, setStartIdx] = useState(0);
  const [endIdx, setEndIdx] = useState(0);

  // ── The two date fields ──
  // What they SHOW is the date typed or picked, and the code never writes over
  // it; the table runs on the weekly snapshot closest to it (startIdx/endIdx).
  // They used to show that snapshot instead, rewritten on every `change` — and
  // a browser fires `change` for each complete date WHILE a year is being
  // typed ("2" is already 0002-…), so the field jumped under the keys, and a
  // day picked in the calendar came back as another one (field report,
  // 2026-09-13). Refs beside the state, because a handler reads them in the
  // same tick it sets them (pushRoute), before any re-render.
  const [fromText, setFromText] = useState('');
  const [toText, setToText] = useState('');
  /** The last value each field held that the table acted on — what leaving a
   *  field with an incomplete or impossible date goes back to. */
  const acceptedFromRef = useRef('');
  const acceptedToRef = useRef('');
  /** The start was picked, not the default one: only then is it remembered. */
  const fromChosenRef = useRef(!!initial?.from);
  const acceptFrom = (v: string) => { acceptedFromRef.current = v; setFromText(v); };
  const acceptTo = (v: string) => { acceptedToRef.current = v; setToText(v); };

  const [gainMode, setGainMode] = useState<GainMode>(initial?.gainMode ?? 'percent');
  const [deflate, setDeflate] = useState(() => deflateFromRoute(initial?.deflate));
  const [threshValue, setThreshValue] = useState(String(initial?.minTunebooks ?? DEFAULT_MIN_TUNEBOOKS));
  const [allRows, setAllRows] = useState<TuneRow[]>([]);
  const [revealed, setRevealed] = useState(0);
  const [loading, setLoading] = useState(false);
  const [status, setStatus] = useState<ComponentChild>('');
  const loadingRef = useRef(false);

  const tuneCacheRef = useRef(new Map<number, TuneResult>());
  const getTune = async (id: number): Promise<TuneResult> => {
    const cached = tuneCacheRef.current.get(id);
    if (cached) return cached;
    const tune = await fetchTuneById(id);
    tuneCacheRef.current.set(id, tune);
    return tune;
  };


  const recompute = (db: PopularityDb, gm: GainMode, th: string, si: number, ei: number, df = deflate) => {
    const minEnd = Math.max(0, Number(th) || 0);
    const rows = sortRows(computeRows(db, si, ei, minEnd, df), gm);
    setAllRows(rows);
    setRevealed(Math.min(PAGE_SIZE, rows.length));
  };

  // Persists the current filter params (not the deck-picker target, which
  // stays session-only) — where is env's business. Restored on next mount.
  const pushRoute = (db: PopularityDb, gm: GainMode, th: string, ei: number, df = deflate) => {
    const upToNow = ei >= db.snapshots.length - 1;
    env.saveParams({
      // The dates as chosen, so coming back shows what was chosen; they
      // resolve to the same snapshots on the way in. Those nobody chose are
      // left out: "up to now", kept as a date, was three weeks old for who
      // came back three weeks later. A chosen end keeps its start with it: the
      // default one moves on, and would pass it one day.
      from: fromChosenRef.current || !upToNow ? acceptedFromRef.current : undefined,
      to: upToNow ? undefined : acceptedToRef.current,
      gainMode: gm,
      // Not `Number(th) || undefined`: 0 is a threshold someone chose ("every
      // tune"), and that dropped it, so coming back restored the default 300.
      // Only an empty or unreadable field is "not set".
      minTunebooks: th.trim() !== '' && Number.isFinite(Number(th)) ? Number(th) : undefined,
      deflate: df,
    });
  };

  const load = async () => {
    if (loadingRef.current) return;
    loadingRef.current = true;
    setLoading(true);
    setStatus(t('trending.checking', { n: 0 }));

    const isFirstLoad = dbState === null;
    const prevLen = dbState?.snapshots.length ?? 0;
    const wasLatest = dbState ? endIdx === prevLen - 1 : true;

    try {
      const onProgress = (p: SyncProgress) => {
        setStatus(p.phase === 'checking' ? t('trending.checking', { n: p.found }) : t('trending.syncing', { done: p.done, total: p.total }));
      };
      // The update failed but this device holds history: shown, with a warning
      // instead of « à jour » (the user, 2026-12-06).
      let stale: unknown = null;
      const db = await env.load(onProgress).catch((e: unknown) => {
        if (!(e instanceof TrendingUpdateFailed)) throw e;
        stale = e.cause ?? e;
        return e.db;
      });
      setDbState(db);

      if (db.snapshots.length === 0) {
        setStatus(t('trending.empty'));
        return;
      }

      let si: number, ei: number;
      if (isFirstLoad) {
        const latestTime = new Date(db.snapshots[db.snapshots.length - 1]!).getTime();
        si = initial?.from
          ? closestSnapshotIndex(db.snapshots, new Date(initial.from).getTime())
          : closestSnapshotIndex(db.snapshots, latestTime - DEFAULT_WINDOW_DAYS * 86400000);
        ei = initial?.to
          ? closestSnapshotIndex(db.snapshots, new Date(initial.to).getTime())
          : db.snapshots.length - 1;
      } else {
        ei = wasLatest ? db.snapshots.length - 1 : Math.min(endIdx, db.snapshots.length - 1);
        si = Math.min(startIdx, db.snapshots.length - 1);
      }

      if (isFirstLoad) {
        acceptFrom(initial?.from ?? toDateInputValue(db.snapshots[si]!));
        acceptTo(initial?.to ?? toDateInputValue(db.snapshots[ei]!));
      } else if (wasLatest) {
        // "Up to now" stays up to now once a newer snapshot arrives.
        acceptTo(toDateInputValue(db.snapshots[ei]!));
      }

      setStartIdx(si);
      setEndIdx(ei);
      recompute(db, gainMode, threshValue, si, ei);
      pushRoute(db, gainMode, threshValue, ei);
      const time = timeAgo(new Date(db.snapshots[db.snapshots.length - 1]!).getTime());
      setStatus(stale === null ? t('trending.updated', { time })
        : <InlineStatus tone="warn">{t('trending.stale', { time, cause: failureCause(stale) })}</InlineStatus>);
    } catch (e) {
      // The network said as such (2026-12-06), anything else as before.
      setStatus(<InlineStatus tone="error">{describeFailure(e, () => t('trending.loadError'))}</InlineStatus>);
    } finally {
      loadingRef.current = false;
      setLoading(false);
    }
  };

  useEffect(() => { void load(); /* eslint-disable-line */ }, []);

  /** A date the table can act on: complete, and inside the synced history.
   *  ISO dates compare correctly as strings. */
  const inHistory = (db: PopularityDb, v: string) =>
    /^\d{4}-\d{2}-\d{2}$/.test(v)
    && v >= toDateInputValue(db.snapshots[0]!)
    && v <= toDateInputValue(db.snapshots[db.snapshots.length - 1]!);

  const allRowsRef = useRef<TuneRow[]>([]);
  useEffect(() => { allRowsRef.current = allRows; }, [allRows]);

  const sentinelRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = sentinelRef.current;
    if (!el) return;
    const observer = new IntersectionObserver(entries => {
      if (entries[0]?.isIntersecting) setRevealed(r => Math.min(r + PAGE_SIZE, allRowsRef.current.length));
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  return (
    <div class="p-6">
      <div class="flex items-center justify-between mb-1">
        <h1 class="text-xl font-semibold text-primary flex items-center gap-2">
          <TrendIcon size={18} />
          {t('trending.title')}
        </h1>
        <div class="flex items-center gap-3 shrink-0">
          <button
            class="icon-btn"
            title={t('trending.refresh')}
            aria-label={t('trending.refresh')}
            data-tour="trending-refresh"
            disabled={loading}
            onClick={() => void load()}
          >
            <ResetIcon size={14} />
          </button>
        </div>
      </div>

      {status && <div class="text-xs text-dim mb-3">{status}</div>}

      {dbState && dbState.snapshots.length > 0 && (
        <div class="flex flex-wrap items-center gap-3 mb-3" data-tour="trending-controls">
          <div class="flex items-center gap-1.5">
            <span class="text-xs text-dim">{t('trending.from')}</span>
            {/* A DateField (2026-10-13): read once the field is left or the
                calendar picks, so the mid-typing dates that made the native
                field jump never reach this. The field itself shows the
                date the user CHOSE, never the snapshot it lands on, and goes
                back to the last accepted one when this refuses. */}
            <DateField
              // A period has two ends: neither can be cleared.
              allowEmpty={false}
              class={`${FIELD_CLASS} w-auto`}
              min={toDateInputValue(dbState.snapshots[0]!)}
              // Never past the other end: a period that runs backwards is not
              // a period.
              max={toText || toDateInputValue(dbState.snapshots[dbState.snapshots.length - 1]!)}
              value={fromText}
              onChange={(v) => {
                if (!inHistory(dbState, v) || v > acceptedToRef.current) return false;
                acceptFrom(v);
                fromChosenRef.current = true;
                const si = Math.min(closestSnapshotIndex(dbState.snapshots, new Date(v).getTime()), endIdx);
                setStartIdx(si);
                recompute(dbState, gainMode, threshValue, si, endIdx);
                pushRoute(dbState, gainMode, threshValue, endIdx);
                return true;
              }}
            />
          </div>

          <div class="flex items-center gap-1.5">
            <span class="text-xs text-dim">{t('trending.to')}</span>
            <DateField
              // A period has two ends: neither can be cleared.
              allowEmpty={false}
              class={`${FIELD_CLASS} w-auto`}
              min={fromText || toDateInputValue(dbState.snapshots[0]!)}
              max={toDateInputValue(dbState.snapshots[dbState.snapshots.length - 1]!)}
              value={toText}
              onChange={(v) => {
                if (!inHistory(dbState, v) || v < acceptedFromRef.current) return false;
                acceptTo(v);
                const ei = Math.max(closestSnapshotIndex(dbState.snapshots, new Date(v).getTime()), startIdx);
                setEndIdx(ei);
                recompute(dbState, gainMode, threshValue, startIdx, ei);
                pushRoute(dbState, gainMode, threshValue, ei);
                return true;
              }}
            />
          </div>

          <Segmented
            value={gainMode}
            onChange={(gm) => {
              setGainMode(gm);
              recompute(dbState, gm, threshValue, startIdx, endIdx);
              pushRoute(dbState, gm, threshValue, endIdx);
            }}
            options={[
              { value: 'absolute', label: t('trending.gainAbsolute') },
              { value: 'percent', label: t('trending.gainPercent') },
            ]}
          />

          {/* On by default: without it this table ranks by popularity, not by
              trend — the same four tunes hold the top every week because the
              biggest stock takes the biggest share of the site's growth. The
              rate for the chosen period is spelled out beside it, or a
              corrected figure is a number with no unit. */}
          <label class="flex items-center gap-1.5 cursor-pointer select-none" title={t('trending.deflateHint')}>
            <Switch
              checked={deflate}
              onChange={(on) => {
                setDeflate(on);
                recompute(dbState, gainMode, threshValue, startIdx, endIdx, on);
                pushRoute(dbState, gainMode, threshValue, endIdx, on);
              }}
            />
            <span class="text-xs text-muted">{t('trending.deflate')}</span>
            <span class="text-xs text-dim tabular-nums">
              {(() => {
                const i = inflationBetween(growthIndex(dbState), startIdx, endIdx) * 100;
                return `(${i >= 0 ? '+' : ''}${i.toFixed(1)}%)`;
              })()}
            </span>
          </label>

          <div class="flex items-center gap-1.5">
            <span class="text-xs text-dim">{t('trending.minTunebooks')}</span>
            <input
              type="number"
              min="0"
              class={`${FIELD_CLASS} w-16`}
              aria-label={t('trending.minTunebooks')}
              value={threshValue}
              onInput={(e) => {
                const v = (e.target as HTMLInputElement).value;
                setThreshValue(v);
                recompute(dbState, gainMode, v, startIdx, endIdx);
                pushRoute(dbState, gainMode, v, endIdx);
              }}
            />
          </div>

          <span class="text-xs text-dim ml-auto">{t(allRows.length === 1 ? 'trending.rowCount' : 'trending.rowCountPlural', { n: allRows.length })}</span>
        </div>
      )}

      <div class="space-y-2">
        {allRows.slice(0, revealed).map((row, i) => (
          <TrendingRow
            key={row.id}
            row={row}
            rank={i + 1}
            gainMode={gainMode}
            getTune={getTune}
            getPinnedDeckIds={() => deckPins('trending')}
            library={env.library}
          />
        ))}
        {/* The filters left nothing: said, where the count alone showed 0. */}
        {dbState && dbState.snapshots.length > 0 && !loading && allRows.length === 0 && (
          <EmptyState>{t('trending.noMatch')}</EmptyState>
        )}
        <div ref={sentinelRef} class="h-4" style={{ display: revealed >= allRows.length ? 'none' : undefined }} />
      </div>
    </div>
  );
}
