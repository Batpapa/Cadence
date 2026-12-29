import { useEffect, useRef, useState } from 'preact/hooks';
import type { ComponentChild } from 'preact';
import { t } from '../../services/i18nService';
import { focusIfDesktop } from '../../services/device';
import { rankByRelevance, sortByRelevance } from '../../services/nameSearch';
import { getContext } from '../../store';
import { isTune } from '../../services/cardTypeService';
import { detectionTuneId } from '../detections';
import { cardScoreSettingId } from '../recognition/cardIndex';
import { CARD_INDEX, THESESSION_INDEX, theSessionId, theSessionNumberOf } from '../recognition/indexedId';
import { externalIndexOf } from '../recognition/externalIndex';
import { indexTunes } from '../recognition/indexStore';
import type { RecognitionIndexId } from '../recognition/recognitionIndexes';
import { indexesSwitchedOn, linesSayIndex, sourceLabel } from './indexSource';
import { tuneName } from './tuneNames';
import { shownIndexName } from '../../services/tuneDisplayName';
import type { Card } from '../../types';
import { fetchTuneById, searchTunes, tuneTypeToMeter, type TuneResult } from '../../services/theSessionService';
import { TuneUnavailableError } from '../../services/tuneFetchError';
import { ensureTuneSearchIndex, searchLocalTuneIndex, aliasesUnavailable } from '../../services/tuneNameIndexService';
import { HttpError, describeFailure } from '../../services/networkRequest';
import { PlusIcon } from '../../components/icons';
import { InlineStatus } from '../../components/ui';
import { useDebounce, useLatestOnly } from '../../components/lookupHooks';
import { SourceEye } from '../../components/importAtoms';
import { externalSourceLink } from '../../utils';
import type { DetectionAlternate } from '../model';
import { NO_AUTOFILL } from '../../components/noAutofill';

// ── Naming a tune by hand ─────────────────────────────────────────────────────
// Two users of one field:
//
//   ManualTunePick    — "Another tune…" at the foot of the alternates picker,
//                       for when the right tune is not among the candidates the
//                       recogniser saw at all (2026-09-13, user request).
//   AddDetection      — the identity line of a detection being added by hand
//                       over a stretch the recogniser left empty (2026-09-21).
//
// They differ only in their chrome, so the lookup itself — debounce, local
// index then remote, id resolution, and the guard that keeps a stale answer
// from landing — lives once in TuneLookupField below and is wrapped twice.
//
// Needs the network to confirm, deliberately, as adding a card does: the
// setting a detection points at is TheSession's MOST POPULAR one for the tune,
// and only the live API knows which that is (`orderby=popular`, settings[0]).
// Neither local data set carries popularity. Measured on 40 tunes spread over
// the catalogue: that setting was in the recognition index every time, so the
// ABC preview and the key filter keep working on a hand-picked detection.
//
// The results list sits inline rather than floating over its surroundings:
// both callers already are a modal, and a portal over one is one more layer to
// get wrong on a phone for no gain.

// The lookup searches the recognition indexes (2026-11-16): the ones switched
// on in the analyser's options, in their order (recognitionIndexes.ts) — no
// index is the implicit one, so every suggestion says which it comes from. A
// tune the recogniser can find from a card's ABC (cardIndex.ts) can be named
// from the card, with no network: its own tune id, TheSession's when it is a
// TheSession tune, and the card's score as the version shown.
//
// A tune in two indexes (a card imported from TheSession) is offered once, by
// the earlier index — the recogniser's own rule on equal scores. Two cards of
// one tune both stay: they are two scores.
//
// A suggestion is named as the detection will be once picked (tuneName: the
// card's name, else TheSession's). TheSession's dump does not always say what
// its site does — tune 55 is "Kesh" there and "The Kesh" on thesession.org — so
// the list showed "Kesh" and the detection "The Kesh", from the user's card
// (2026-11-16).

/** What a suggestion, and the tune resolved, say besides the name: dance, key,
 *  source — in that order (the user, 2026-11-16), no meter: the dance says it.
 *  The source only when more than one index is searched (indexSource.ts). */
interface TuneFactsLine {
  type: string;
  /** "Gmajor", as the rest of the analyser writes keys; absent when unknown. */
  key?: string;
  source: RecognitionIndexId;
}

const factsText = (f: TuneFactsLine): string =>
  [f.type, f.key, linesSayIndex() ? sourceLabel(f.source) : undefined].filter(Boolean).join(' · ');

interface Suggestion extends TuneFactsLine {
  tuneId: string;
  name: string;
  via?: string;
  /** Set on a card's suggestion. */
  card?: Card;
  /** Set on the suggestion of an index added from a link: the identity it
   *  gives the detection, its first setting (indexStore.ts's indexTunes). */
  pick?: DetectionAlternate;
}

/** At most this many cards among the suggestions. */
const MAX_CARD_SUGGESTIONS = 8;

/** The indexes a lookup searches (indexSource.ts). */
const lookupOrder = indexesSwitchedOn;

/** At most this many tunes of an added index among the suggestions. */
const MAX_INDEX_SUGGESTIONS = 8;

/** The tunes of an index added from a link a query names (by name or alias),
 *  best first, under the name their detection will show (a card's, when one
 *  is that tune). */
async function indexSuggestions(id: RecognitionIndexId, query: string): Promise<Suggestion[]> {
  const d = externalIndexOf(id);
  if (!d) return [];
  return rankByRelevance(await indexTunes(d), query).slice(0, MAX_INDEX_SUGGESTIONS).map(({ item, via }) => {
    const name = tuneName({ tuneId: item.tuneId, title: item.name }).text;
    // Under it, the index's name only when the one shown is another's (a
    // card's), not the same put in natural order.
    const shownVia = via ?? (name === shownIndexName(item.name) ? undefined : item.name);
    return {
      tuneId: item.tuneId, name, type: item.dance, ...(item.mode ? { key: item.mode } : {}), source: id,
      ...(shownVia !== undefined ? { via: shownVia } : {}),
      pick: { tuneId: item.tuneId, settingId: item.settingId, title: item.name, dance: item.dance, meter: item.meter, meanScore: 0 },
    };
  });
}

const tuneCards = (): Card[] => Object.values(getContext().user.cards).filter(isTune);

/** The tune cards a query names (by name or alias), best first. */
function cardSuggestions(query: string): Suggestion[] {
  return rankByRelevance(tuneCards(), query).slice(0, MAX_CARD_SUGGESTIONS).map(({ item, via }) => ({
    tuneId: detectionTuneId(item), name: item.name, ...cardFacts(item), card: item,
    ...(via !== undefined ? { via } : {}),
  }));
}

/** A TheSession tune as a suggestion, under the name its detection will show.
 *  When that is not TheSession's (a card renamed), TheSession's comes under it.
 *  The key is the local index's (one setting's), absent from the remote search's
 *  answer: the resolved line then gives the key of the version picked. */
function theSessionSuggestion(r: { id: number; name: string; type: string; mode?: string }, via: string | undefined): Suggestion {
  const tuneId = theSessionId(r.id);
  const name = tuneName({ tuneId, title: r.name }).text;
  const shownVia = via ?? (name === r.name ? undefined : r.name);
  return {
    tuneId, name, type: r.type, ...(r.mode ? { key: r.mode } : {}), source: THESESSION_INDEX,
    ...(shownVia !== undefined ? { via: shownVia } : {}),
  };
}

/** The lists in index order, as far as they have answered, each without the
 *  tunes an earlier index already offers. */
function mergeSuggestions(order: readonly RecognitionIndexId[], lists: ReadonlyMap<RecognitionIndexId, Suggestion[]>): Suggestion[] {
  const out: Suggestion[] = [];
  const offered = new Set<string>();
  for (const id of order) {
    const list = lists.get(id);
    if (!list) break;
    const fresh = list.filter(s => !offered.has(s.tuneId));
    out.push(...fresh);
    for (const s of fresh) offered.add(s.tuneId);
  }
  return out;
}

/** A card's value under a tag group (`type::`, `key::`), as written; empty when
 *  it has none. */
function cardTagValue(card: Card, group: string): string {
  const prefix = `${group}::`;
  const tag = card.tags.find(tg => tg.toLowerCase().startsWith(prefix));
  return tag ? tag.slice(prefix.length) : '';
}

/** A card's dance and key, off its `type::` and `key::` tags (what an import
 *  writes, and what the card shows). */
function cardFacts(card: Card): TuneFactsLine {
  const key = cardTagValue(card, 'key');
  return { type: cardTagValue(card, 'type').toLowerCase(), ...(key ? { key } : {}), source: CARD_INDEX };
}

/** Searches the recognition indexes by name or id and reports the tune currently resolved —
 *  `null` whenever there is none, which is what a caller's commit control
 *  watches to know whether it would do anything.
 *
 *  It reports rather than commits: adding to a list and starting a detection
 *  are different acts, and neither is "having typed a name". */
export function TuneLookupField({ onResolved, trailing, onSubmit, autoFocus = true }: {
  onResolved: (tune: DetectionAlternate | null) => void;
  /** Rendered on the input's own row — the caller's commit button, where it
   *  has one. */
  trailing?: ComponentChild;
  /** Enter, once a tune is resolved. */
  onSubmit?: () => void;
  /** Desktop only either way (focusIfDesktop), and off where typing is not
   *  the first thing to do: in the add-detection editor the first act is to
   *  LISTEN, and a focused field would swallow the space bar that plays. */
  autoFocus?: boolean;
}) {
  const [value, setValue] = useState('');
  const [status, setStatusText] = useState('');
  /** The status line is a failure — shown in red, where it was the grey of
   *  "searching". Every status sets it, so a later one clears it. */
  const [statusError, setStatusError] = useState(false);
  const setStatus = (text: string, error = false) => { setStatusText(text); setStatusError(error); };
  const [suggestions, setSuggestions] = useState<Suggestion[]>([]);
  /** The tune resolved, as the line under the field names it; `link`, its page
   *  for the eye in the field — TheSession's tunes only, as in the list below. */
  const [pending, setPending] = useState<({ name: string; link?: string } & TuneFactsLine) | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const debounce = useDebounce();
  // Only the answer to the LAST thing typed may land — typing an id starts one
  // lookup per keystroke, and they do not come back in the order they left.
  const latest = useLatestOnly();

  useEffect(() => { if (autoFocus && inputRef.current) focusIfDesktop(inputRef.current); }, []);

  /** Told to the caller as a detection's identity, or `null` while there is
   *  none. A tune with no setting has nothing a detection could point at, so
   *  it never reaches here. */
  const report = (tune: TuneResult | null) => {
    // The key of the version the detection will point at (settings[0]).
    const key = tune?.settings[0]?.key;
    setPending(tune && {
      name: tuneName({ tuneId: theSessionId(tune.id), title: tune.name }).text,
      type: tune.type, ...(key ? { key } : {}), source: THESESSION_INDEX,
      link: externalSourceLink(`thesession:${tune.id}`)!.url,
    });
    onResolved(tune && {
      tuneId: theSessionId(tune.id),
      settingId: theSessionId(tune.settings[0]!.id),
      // TheSession's name as it gives it: a fallback only (Detection.title),
      // the views name the tune from the card or the name index.
      title: tune.name,
      dance: tune.type,
      meter: tuneTypeToMeter(tune.type),
      // Never shown — a hand-picked tune has no score, and says "manual" instead.
      meanScore: 0,
    });
  };

  /** A tune of an index added from a link picked: resolved at once, at the
   *  setting its suggestion carries. */
  const reportPick = (facts: TuneFactsLine & { name: string }, pick: DetectionAlternate) => {
    latest.cancel();
    setPending({ name: facts.name, type: facts.type, ...(facts.key ? { key: facts.key } : {}), source: facts.source });
    setStatus('');
    onResolved(pick);
  };

  /** A card picked: resolved at once. Its version is the card's score as it
   *  is (cardScoreSettingId), whichever ABC it holds when it is shown. */
  const reportCard = (card: Card) => {
    latest.cancel();
    const facts = cardFacts(card);
    const dance = facts.type;
    setPending({ name: card.name, ...facts });
    setStatus('');
    onResolved({
      tuneId: detectionTuneId(card),
      settingId: cardScoreSettingId(card.id),
      title: card.name,
      dance,
      meter: tuneTypeToMeter(dance),
      meanScore: 0,
    });
  };

  /** The same three answers the new-card modal gives: taken down, no such
   *  tune, or anything else — the network, most of the time — in its own words. */
  const describeError = (e: unknown): string =>
    e instanceof TuneUnavailableError ? t('theSession.id.unavailable')
      : e instanceof HttpError && e.status === 404 ? t('theSession.id.notFound')
      : describeFailure(e, message => t('theSession.error', { message }));

  /** TheSession's tune `id`, fetched: true once reported, else the failure in
   *  words — or null when a later keystroke made the answer moot. */
  const fetchTheSession = async (id: number, fresh: () => boolean): Promise<true | string | null> => {
    setStatus(t('theSession.status.fetching'));
    try {
      const tune = await fetchTuneById(id);
      if (!fresh()) return null;
      if (tune.settings.length === 0) return t('theSession.id.notFound');
      report(tune);
      setStatus('');
      return true;
    } catch (e) {
      return fresh() ? describeError(e) : null;
    }
  };

  const resolve = async (id: number) => {
    const fresh = latest.begin();
    report(null);
    const answer = await fetchTheSession(id, fresh);
    if (typeof answer === 'string') setStatus(answer, true);
  };

  /** An id typed: the first index in the user's order that has that tune
   *  answers, so it is never ambiguous. Only TheSession's ids are numbers — a
   *  card answers for the TheSession tune it was imported from. */
  const resolveId = async (q: string) => {
    const fresh = latest.begin();
    report(null);
    let failure = t('theSession.id.notFound');
    for (const source of lookupOrder()) {
      if (source === CARD_INDEX) {
        const card = tuneCards().find(c => detectionTuneId(c) === theSessionId(q));
        if (card) { reportCard(card); return; }
        continue;
      }
      // An index added from a link has no numbers of its own to answer with.
      if (source !== THESESSION_INDEX) continue;
      const answer = await fetchTheSession(parseInt(q, 10), fresh);
      if (answer === null || answer === true) return;
      failure = answer;
    }
    if (fresh()) setStatus(failure, true);
  };

  const onInput = (val: string) => {
    debounce.cancel();
    latest.cancel();
    setValue(val);
    report(null);
    setSuggestions([]);
    setStatus('');
    const q = val.trim();
    if (!q) return;
    if (/^\d+$/.test(q)) {
      debounce.schedule(() => { void resolveId(q); }, 150);
      return;
    }
    if (q.length < 2) return;
    debounce.schedule(async () => {
      const fresh = latest.begin();
      const order = lookupOrder();
      const lists = new Map<RecognitionIndexId, Suggestion[]>();
      /** Shown as far as the order has answered: the cards at once when they
       *  come first, after TheSession's results otherwise. */
      const show = () => { const all = mergeSuggestions(order, lists); setSuggestions(all); return all.length; };
      if (order.includes(CARD_INDEX)) lists.set(CARD_INDEX, cardSuggestions(q));
      // The indexes added from a link: off this device's copies, at once.
      for (const id of order) {
        if (id === CARD_INDEX || id === THESESSION_INDEX) continue;
        const found = await indexSuggestions(id, q);
        if (!fresh()) return;
        lists.set(id, found);
      }
      if (!order.includes(THESESSION_INDEX)) {
        setStatus(show() ? '' : t('theSession.noResults'));
        return;
      }
      show();
      setStatus(t('theSession.status.searching'));
      try {
        let tunes: Suggestion[];
        try {
          // Local first, remote only when there is no local index at all —
          // the new-card modal's settled rule, for the same reasons.
          tunes = searchLocalTuneIndex(await ensureTuneSearchIndex(), q).map(r => theSessionSuggestion(r, r.via));
        } catch {
          tunes = sortByRelevance(await searchTunes(q), q).map(r => theSessionSuggestion(r, r.alias));
        }
        if (!fresh()) return;
        lists.set(THESESSION_INDEX, tunes);
        // Nothing, and the aliases could not be searched: said (2026-12-06).
        setStatus(show() ? '' : t(aliasesUnavailable() ? 'theSession.noResultsNoAliases' : 'theSession.noResults'));
      } catch (e) {
        if (!fresh()) return;
        // TheSession unreachable: the cards still stand, wherever they rank.
        lists.set(THESESSION_INDEX, []);
        show();
        setStatus(describeFailure(e, message => t('theSession.error', { message })), true);
      }
    }, 300);
  };

  const pickSuggestion = (tune: Suggestion) => {
    setValue(tune.name);
    setSuggestions([]);
    if (tune.card) reportCard(tune.card);
    else if (tune.pick) reportPick(tune, tune.pick);
    else void resolve(theSessionNumberOf(tune.tuneId)!);
  };

  return (
    <div class="space-y-2">
      <div class="flex gap-2">
        <div class="relative flex-1 min-w-0">
          <input
            autocomplete={NO_AUTOFILL}
            ref={inputRef}
            type="text"
            class={`input w-full text-sm ${pending?.link ? 'pr-10' : ''}`}
            placeholder={t('theSession.tune.placeholder')}
            value={value}
            onInput={(e) => onInput((e.target as HTMLInputElement).value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && pending) { e.preventDefault(); onSubmit?.(); } }}
          />
          {/* The list's eye, kept in the field once the tune is found — the
              only one an id typed gets (the user, 2026-12-19). */}
          {pending?.link && (
            <span class="absolute right-1 top-1/2 -translate-y-1/2 flex">
              <SourceEye url={pending.link} site={externalIndexOf(THESESSION_INDEX)!.name} />
            </span>
          )}
        </div>
        {trailing}
      </div>

      {pending && <p class="text-xs text-muted name-wrap">{pending.name} · {factsText(pending)}</p>}
      {status && (statusError
        ? <InlineStatus tone="error">{status}</InlineStatus>
        : <p class="text-xs text-dim">{status}</p>)}

      {suggestions.length > 0 && (
        <div class="max-h-48 overflow-y-auto rounded border border-border divide-y divide-border/50">
          {suggestions.map(tune => {
            // TheSession's own suggestions only (B2, the user, 2026-12-06):
            // not a card's, nor an index's added from a link.
            const theSession = !tune.card && !tune.pick ? theSessionNumberOf(tune.tuneId) : null;
            return (
              <div key={tune.card ? `card:${tune.card.id}` : tune.tuneId} class="flex items-center hover:bg-bg">
                <button
                  type="button"
                  class="flex-1 min-w-0 block px-3 py-1.5 text-left cursor-pointer"
                  onClick={() => pickSuggestion(tune)}
                >
                  {/* The facts under the name, as the alternates list above writes
                      them: beside it, three of them left a phone's name a few
                      letters wide. The alias goes right under the name it stands
                      for, the facts after. */}
                  <span class="text-sm text-primary name-wrap block">{tune.name}</span>
                  {tune.via !== undefined && <span class="text-xs text-dim truncate block">{t('search.viaAlias', { alias: tune.via })}</span>}
                  <span class="text-xs text-dim truncate block">{factsText(tune)}</span>
                </button>
                {theSession !== null && (
                  <span class="pr-1"><SourceEye url={externalSourceLink(`thesession:${theSession}`)!.url} site={externalIndexOf(THESESSION_INDEX)!.name} /></span>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** "Another tune…" — the alternates picker's way in. "Add" only adds (user
 *  request): the tune joins the variants list and is ticked from there like any
 *  other, so choosing it and naming it are never the same gesture. The field
 *  folds away once it has added, which both shows the new row and discards the
 *  lookup's state with it. */
export function ManualTunePick({ onAdd }: { onAdd: (tune: DetectionAlternate) => void }) {
  const [open, setOpen] = useState(false);
  const [tune, setTune] = useState<DetectionAlternate | null>(null);

  const add = () => {
    if (!tune) return;
    onAdd(tune);
    setTune(null);
    setOpen(false);
  };

  if (!open) {
    return (
      <button
        type="button"
        class="w-full flex items-center gap-3 px-5 py-2.5 text-left text-sm text-muted hover:bg-bg hover:text-primary transition-colors cursor-pointer border-t border-border/50"
        onClick={() => setOpen(true)}
      >
        <span class="w-4 shrink-0 flex items-center justify-center"><PlusIcon size={12} /></span>
        {t('sessions.alternates.other')}
      </button>
    );
  }

  return (
    <div class="px-5 py-3 border-t border-border/50">
      <TuneLookupField
        onResolved={setTune}
        onSubmit={add}
        trailing={
          <button type="button" class="btn-primary text-xs shrink-0" disabled={!tune} onClick={add}>
            {t('common.add')}
          </button>
        }
      />
    </div>
  );
}
