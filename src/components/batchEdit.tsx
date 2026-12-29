import { useState, useRef, useEffect } from 'preact/hooks';
import { signal, type Signal } from '@preact/signals';
import { Fragment, type ComponentChild } from 'preact';
import { appState, mutate } from '../store';
import { showModal, closeModal, renderModalBody, MODAL_W } from './modal';
import { TagPicker } from './tagModal';
import { NewDeckField } from './deckSelector';
import { CustomSelect } from './customSelect';
import { cardTypeIcon } from './cardTypeIcon';
import { CARD_TYPES, CARD_TYPE_TUNESET, cardTypeLabelKey, applyCardType, isTuneset } from '../services/cardTypeService';
import { addTunesetAbcOnBecomingSet } from '../services/abcService';
import { cardsPlayingInSets } from '../services/cardRefService';
import { focusIfDesktop } from '../services/device';
import { cleanTag } from '../services/tagGroups';
import { t } from '../services/i18nService';
import type { AppState, Card } from '../types';
import { mutateWithRule } from '../services/attachmentStore';
import { InlineStatus } from './ui';
import { describeFailure, isOffline, networkCause } from '../services/networkRequest';

// ── Bulk edits on a library selection ────────────────────────────────────────
// The modal shell takes an HTMLElement and renders its footer buttons outside
// the body, so each of these bridges a Preact tree through renderModalBody()
// and hands the confirm handler a plain mutable `draft` the component writes
// to. The same draft carries a `noop` signal: a body that would currently
// change nothing (nothing ticked, empty field) sets it, and the footer's
// confirm button greys out. Cheaper than explaining in prose what the reader
// can see — a greyed-out Add says "tick something" on its own.

interface Draft { noop: Signal<boolean> }

/** Wraps a Preact body in the modal shell, unmounting it when the modal closes.
 *
 *  [Cancel][Confirm], as every footer of the UI charter (2026-11-11). They had
 *  no Cancel from 2026-09-06 — the ✕, Escape and a click outside back out
 *  already — but a lone primary left a finger without a way out it could see
 *  where its eyes end up, at the bottom of the dialog. */
function open(title: string, node: ComponentChild, confirmLabel: string, draft: Draft, onConfirm: () => void): void {
  const { el, cleanup } = renderModalBody(node);
  showModal(title, el, [
    // Closed BEFORE acting, not after: an action that opens a dialog of its
    // own (a batch's progress) would otherwise see it taken by closeModal in
    // its place — its work going on unseen, and this one left open with its
    // confirm still live for a second run (found 2026-11-06).
    { label: t('common.cancel'), onClick: () => { closeModal(); cleanup(); } },
    { label: confirmLabel, primary: true, disabled: draft.noop, onClick: () => { closeModal(); onConfirm(); } },
  ], { maxWidth: MODAL_W.m, onDismiss: cleanup });
}

// ── Shared multi-pick list ───────────────────────────────────────────────────

interface PickItem { id: string; label: string; info: string }

/** Checkbox list used by both the deck picker and the tag remover — the two
 *  differ only in what they list, so the selection plumbing is shared.
 *
 *  `extra` renders under the list and may append an item, ticked: the deck
 *  picker's "+ new deck", whose deck belongs in the list it was made from. */
function CheckboxList({ items, draft, extra }: {
  items: PickItem[];
  draft: Draft & { chosen: string[] };
  extra?: (addTicked: (item: PickItem) => void) => ComponentChild;
}) {
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [added, setAdded] = useState<PickItem[]>([]);
  const select = (next: Set<string>) => {
    setChosen(next);
    draft.chosen = [...next];
    draft.noop.value = next.size === 0;
  };
  const toggle = (id: string) => {
    const next = new Set(chosen);
    next.has(id) ? next.delete(id) : next.add(id);
    select(next);
  };
  const addTicked = (item: PickItem) => {
    setAdded(a => [...a, item]);
    select(new Set(chosen).add(item.id));
  };
  return (
    <div class="space-y-1">
      {[...items, ...added].map(({ id, label, info }) => (
        <label key={id} class="flex items-center gap-2 px-2 py-1.5 rounded hover:bg-elevated cursor-pointer">
          <input type="checkbox" class="card-checkbox" checked={chosen.has(id)} onChange={() => toggle(id)} />
          <span class="text-sm text-primary flex-1 name-wrap">{label}</span>
          <span class="text-xs text-dim shrink-0">{info}</span>
        </label>
      ))}
      {extra && <div class="px-2 pt-1">{extra(addTicked)}</div>}
    </div>
  );
}

// ── Decks ────────────────────────────────────────────────────────────────────

/** Add/remove a selection to/from several decks at once.
 *
 *  `newDeckInfo` turns on "+ new deck" — for adding only, since a deck made on
 *  the spot holds nothing to remove — and is what the new deck's row says: it
 *  starts empty, so it is the count of everything selected. With it, the
 *  dialog is worth opening even with no eligible deck at all, which is how a
 *  library without decks makes its first one from a selection. */
export function showDeckPickerModal(
  titleKey: string,
  confirmKey: string,
  eligibleDecks: { id: string; info: string }[],
  onConfirm: (deckIds: string[]) => void,
  newDeckInfo?: string,
): void {
  const user  = appState.value;
  const items = eligibleDecks
    .filter(({ id }) => user.decks[id])
    .map(({ id, info }) => ({ id, label: user.decks[id]!.name, info }));
  const draft = { chosen: [] as string[], noop: signal(true) };
  const extra = newDeckInfo === undefined ? undefined : (addTicked: (item: PickItem) => void) => (
    <NewDeckField onCreated={(id, name) => addTicked({ id, label: name, info: newDeckInfo })} />
  );
  open(t(titleKey), <CheckboxList items={items} draft={draft} extra={extra} />, t(confirmKey), draft, () => {
    onConfirm(draft.chosen);
  });
}

// ── Tags ─────────────────────────────────────────────────────────────────────

/** The field itself is TagPicker (components/tagModal.tsx), shared with the
 *  single-card dialog since 2026-09-13 — including the suggestion pins, which
 *  are what keeps a batch from minting a near-duplicate of a tag that already
 *  exists. All this adds is the count: how many of the selected cards the tag
 *  would actually land on.
 *
 *  Nothing is excluded from the pins here. A tag some of the selection already
 *  carries is still a legal pick — it lands on the rest — which is precisely
 *  what the count is there to say. */
function AddTagBody({ cardIds, draft }: { cardIds: string[]; draft: Draft & { tag: string } }) {
  const user = appState.value;
  const [value, setValue] = useState('');

  const clean = cleanTag(value);
  const missing = clean ? cardIds.filter(id => !(user.cards[id]?.tags ?? []).includes(clean)).length : 0;

  const set = (v: string) => { setValue(v); draft.tag = cleanTag(v); };

  // Derived at render and republished each pass, rather than recomputed inside
  // every handler — one place to state what "would change nothing" means.
  // No tag typed, or every selected card already carries it.
  useEffect(() => { draft.noop.value = !clean || missing === 0; });

  return (
    <TagPicker
      value={value}
      onChange={set}
      readout={clean ? t('library.batch.addTag.toAdd', { n: missing }) : null}
    />
  );
}

export function showAddTagModal(cardIds: string[]): void {
  const draft = { tag: '', noop: signal(true) };
  open(t('library.batch.addTag.title'), <AddTagBody cardIds={cardIds} draft={draft} />,
    t('library.batch.addTag.confirm'), draft, () => {
      const tag = draft.tag;
      if (!tag) return;
      mutate(s => {
        for (const id of cardIds) {
          const card = s.cards[id];
          if (!card) continue;
          if (!card.tags) card.tags = [];
          if (!card.tags.includes(tag)) card.tags.push(tag);
        }
      });
    });
}

export function showRemoveTagModal(cardIds: string[]): void {
  const user = appState.value;
  // Only tags actually carried by the selection are offered, each with how many
  // of the selected cards have it — same shape as the deck picker's eligibility.
  const counts = new Map<string, number>();
  for (const id of cardIds)
    for (const tg of user.cards[id]?.tags ?? []) counts.set(tg, (counts.get(tg) ?? 0) + 1);
  const items = [...counts.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    // Same "{n} to remove" wording the deck picker uses, so both lists in this
    // menu read identically.
    .map(([tg, n]) => ({ id: tg, label: tg, info: t('library.deckInfo.remove', { n }) }));

  const draft = { chosen: [] as string[], noop: signal(true) };
  open(t('library.batch.removeTag.title'), <CheckboxList items={items} draft={draft} />,
    t('library.batch.removeTag.confirm'), draft, () => {
      const drop = new Set(draft.chosen);
      mutate(s => {
        for (const id of cardIds) {
          const card = s.cards[id];
          if (card?.tags) card.tags = card.tags.filter(tg => !drop.has(tg));
        }
      });
    });
}

// ── Importance ───────────────────────────────────────────────────────────────

function ImportanceBody({ cardIds, draft }: { cardIds: string[]; draft: Draft & { ctx: string; value: string } }) {
  const user = appState.value;
  const [ctx, setCtx]     = useState('');
  const [value, setValue] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => { if (inputRef.current) focusIfDesktop(inputRef.current); }, []);

  // Only decks holding at least one selected card can carry a contextual value.
  const decks = Object.values(user.decks)
    .filter(d => cardIds.some(id => d.entries.some(e => e.cardId === id)))
    .sort((a, b) => a.name.localeCompare(b.name));
  const inCtx = ctx === ''
    ? cardIds.length
    : cardIds.filter(id => user.decks[ctx]?.entries.some(e => e.cardId === id)).length;

  const raw = value.trim();
  const num = parseFloat(raw);
  useEffect(() => {
    draft.noop.value = ctx === ''
      // Base importance needs a real positive number; 0 would mean "excluded
      // everywhere", which is what a per-deck 0 is for.
      ? isNaN(num) || num <= 0
      : raw === ''
        // Empty clears the per-deck override — which does nothing if none of
        // the selected cards has one in this deck.
        ? !user.decks[ctx]?.entries.some(e => cardIds.includes(e.cardId) && e.importance !== undefined)
        : isNaN(num) || num < 0;
  });

  return (
    <div class="space-y-3">
      <div class="flex items-center gap-2">
        <span class="label shrink-0">{t('library.batch.importance.context')}</span>
        {/* CustomSelect's own wrapper is a bare `relative` div, so the growing
            has to happen here for the trigger's w-full to mean anything. */}
        <div class="flex-1 min-w-0">
          <CustomSelect
            value={ctx}
            options={[
              { value: '', label: t('card.context.default') },
              ...decks.map(d => ({ value: d.id, label: d.name })),
            ]}
            onChange={(v) => { setCtx(v); draft.ctx = v; }}
            triggerClass="flex items-center gap-2 w-full text-sm bg-surface border border-border rounded px-3 py-1.5 text-primary cursor-pointer hover:border-accent"
          />
        </div>
      </div>
      <input
        ref={inputRef}
        type="number"
        min={ctx === '' ? '0.1' : '0'}
        step="0.1"
        aria-label={t('card.section.importance')}
        class="input w-full font-mono"
        placeholder={ctx === '' ? t('library.batch.importance.placeholder') : t('library.batch.importance.placeholderDeck')}
        value={value}
        onInput={(e) => { const v = (e.target as HTMLInputElement).value; setValue(v); draft.value = v; }}
      />
      <p class="text-xs text-dim">
        {(() => {
          const one = inCtx === 1;
          if (ctx === '') return t(one ? 'library.batch.importance.hintDefault' : 'library.batch.importance.hintDefaultPlural', { count: inCtx });
          if (value.trim() === '') return t(one ? 'library.batch.importance.hintClear' : 'library.batch.importance.hintClearPlural', { count: inCtx });
          return t(one ? 'library.batch.importance.hintDeck' : 'library.batch.importance.hintDeckPlural', { count: inCtx });
        })()}
      </p>
    </div>
  );
}

export function showImportanceModal(cardIds: string[]): void {
  const draft = { ctx: '', value: '', noop: signal(true) };
  open(t('library.batch.importance.title'), <ImportanceBody cardIds={cardIds} draft={draft} />,
    t('library.batch.importance.confirm'), draft, () => {
      const raw = draft.value.trim();
      if (draft.ctx === '') {
        // Base importance must stay > 0 — 0 would mean "excluded everywhere",
        // which is what a per-deck value of 0 is for.
        const val = parseFloat(raw);
        if (isNaN(val) || val <= 0) return;
        mutate(s => {
          for (const id of cardIds) {
            const card = s.cards[id];
            if (card) card.defaultImportance = val;
          }
        });
        return;
      }
      const val = parseFloat(raw);
      if (raw !== '' && (isNaN(val) || val < 0)) return;
      mutate(s => {
        const deck = s.decks[draft.ctx];
        if (!deck) return;
        for (const entry of deck.entries) {
          if (!cardIds.includes(entry.cardId)) continue;
          // Empty clears the override, so the card falls back to its base value.
          if (raw === '') delete entry.importance;
          else entry.importance = val;
        }
      });
    });
}

// ── Card type ────────────────────────────────────────────────────────────────
// The one bulk edit here that can DESTROY something: leaving 'tuneset' drops
// the card's tune list and its auto-naming (applyCardType owns that rule), and
// the app has no undo. That is exactly why it was refused on 2026-09-04, and
// what makes it acceptable now is not a warning in prose but this: the loss is
// COUNTED AND NAMED, per set, before the button can be pressed. A bare type
// selector over a selection would be the dangerous version.

/** The type the whole selection already shares, if it shares one — the value
 *  the dialog opens on, so it starts by SHOWING what these cards are instead of
 *  proposing a change nobody asked for. A mixed selection has no such answer
 *  and opens on "none".
 *
 *  An unknown value (an open string from a future build) is not offered in the
 *  list, so it cannot be the opening value either — the select would render a
 *  blank label. It falls back to "none", which is where its own label already
 *  puts it. */
function sharedType(cards: Card[]): string {
  if (cards.length === 0) return '';
  const first = cards[0]!.type ?? '';
  if (!cards.every(c => (c.type ?? '') === first)) return '';
  return first === '' || (CARD_TYPES as readonly string[]).includes(first) ? first : '';
}

function CardTypeBody({ cardIds, draft }: { cardIds: string[]; draft: Draft & { type: string } }) {
  const user = appState.value;
  // One pass for the whole selection — findSetsContaining would rescan the
  // library once per selected card.
  const locked   = cardsPlayingInSets(user.cards);
  const cards    = cardIds.map(id => user.cards[id]).filter((c): c is Card => !!c);
  const [type, setType] = useState(() => {
    const initial = sharedType(cards);
    draft.type = initial;   // the confirm handler reads the draft, not this state
    return initial;
  });
  // Being locked only blocks a card whose type would actually move: one already
  // of the target type has nothing to stop, and reporting it as skipped would
  // be a warning about nothing.
  const differing = cards.filter(c => (c.type ?? '') !== type);
  const blocked   = differing.filter(c => locked.has(c.id));
  const changing  = differing.filter(c => !locked.has(c.id));
  const losing    = changing.filter(c => isTuneset(c) && (c.tunes?.length ?? 0) > 0);

  useEffect(() => { draft.noop.value = changing.length === 0; });

  return (
    <div class="space-y-3">
      <div class="flex items-center gap-2">
        <span class="label shrink-0">{t('library.batch.type.target')}</span>
        <div class="flex-1 min-w-0">
          <CustomSelect
            value={type}
            options={[
              { value: '', label: t('card.type.none') },
              ...CARD_TYPES.map(ct => ({ value: ct, label: t(cardTypeLabelKey(ct)) })),
            ]}
            onChange={(v) => { setType(v); draft.type = v; }}
            triggerClass="flex items-center gap-2 w-full text-sm bg-surface border border-border rounded px-3 py-1.5 text-primary cursor-pointer hover:border-accent"
          />
        </div>
      </div>

      <p class="text-xs text-dim leading-relaxed">
        {t(changing.length === 1 ? 'library.batch.type.count' : 'library.batch.type.countPlural', { count: changing.length })}
      </p>

      {blocked.length > 0 && (
        <p class="text-xs text-dim leading-relaxed">
          {t(blocked.length === 1 ? 'library.batch.type.locked' : 'library.batch.type.lockedPlural', { count: blocked.length })}
        </p>
      )}

      {losing.length > 0 && (
        <div class="space-y-1 border-l-2 border-danger pl-3">
          <p class="text-xs text-danger leading-relaxed">
            {t(losing.length === 1 ? 'library.batch.type.losing' : 'library.batch.type.losingPlural', { count: losing.length })}
          </p>
          {/* Named, not just counted — and deliberately NOT clickable, unlike
              the same list on a card page: there the sets are the way out of a
              locked type, here leaving would drop the selection that is the
              subject of the dialog. */}
          {losing.map(c => (
            <div key={c.id} class="flex items-center gap-2 text-xs font-mono text-muted truncate">
              <span class="shrink-0 flex items-center text-dim">{cardTypeIcon(CARD_TYPE_TUNESET, 12)}</span>
              <span class="name-wrap">{c.name}</span>
              <span class="text-dim shrink-0">
                {t((c.tunes?.length ?? 0) === 1 ? 'library.batch.type.tuneCount' : 'library.batch.type.tuneCountPlural', { count: c.tunes?.length ?? 0 })}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** Sets or clears the type of a whole selection. */
export function showCardTypeModal(cardIds: string[]): void {
  const draft = { type: '', noop: signal(true) };
  open(t('library.batch.type.title'), <CardTypeBody cardIds={cardIds} draft={draft} />,
    t('library.batch.type.confirm'), draft, () => {
      void mutate(s => {
        // Recomputed against the state being written, not against the snapshot
        // the dialog was drawn from: the rule "a card playing in a set keeps
        // its type" has to hold at the moment of the write.
        const locked = cardsPlayingInSets(s.cards);
        for (const id of cardIds) {
          const card = s.cards[id];
          if (!card || locked.has(card.id)) continue;
          if ((card.type ?? '') === draft.type) continue;
          applyCardType(card, draft.type);
          // Same rule as the card view's selector, from the same helper: a card
          // that BECOMES a set here gets its fused score, unless the user has
          // turned that off. Cards already of the target type were skipped
          // above, so this can never touch an existing set.
          addTunesetAbcOnBecomingSet(card, s);
        }
      });
    });
}

// ── Refreshing imported cards from their source ──────────────────────────────
// Unlike everything above, this hits the network once per card — so the fields
// are picked in one dialog and written from a single fetch per card, rather
// than one pass per field: refreshing name + score + importance over 50 cards
// is 50 requests to a free public API, not 150.
//
// Two modals in sequence: the picker doubles as the confirmation (it is where
// the card count and the overwrite warning live), then a live progress
// readout. They can't be one dialog because the modal shell's buttons are
// declared up front and can't be swapped mid-flight.

interface RefreshField<T> {
  /** Stable key, used for the checkbox identity. */
  key: string;
  /** i18n key for the checkbox label. */
  labelKey: string;
  /** Writes this one field back onto the card. `state` is the same draft the
   *  card was read from, for the rare field that has to touch more than its
   *  own card — refreshing a set may bring in tunes the library lacks. */
  apply: (card: Card, fetched: T, state: AppState) => void;
  /** How many of the run's cards this field can do anything with, when that is
   *  worth knowing before committing to it — migrating only works on tunes the
   *  source knows an equivalent for, and that answer costs a lookup.
   *
   *  Resolved once when the picker opens. The box cannot be ticked until it
   *  comes back, nor at all if it comes back zero: an action that would touch
   *  nothing should not be offerable. */
  eligible?: (cardIds: string[]) => Promise<number>;
}

interface RefreshSpec<T> {
  /** Cards to refresh, already filtered to the right source. */
  cardIds: string[];
  /** Dialog title, already translated — it names the family being acted on,
   *  count included, which is a parameterised string rather than a bare key. */
  title: string;
  /** One network round trip for one card. Parsing the card's `externalId` is
   *  the fetcher's business: an id it cannot read is a throw like any other
   *  failure, and lands the card in the skipped list by name. */
  fetch: (card: Card) => Promise<T>;
  /** What can be refreshed. Kept separate from `fetch` so the source stays the
   *  caller's business and this runner works for any of them. */
  fields: RefreshField<T>[];
  /** Recognised BEFORE the card is fetched: a card this run must not touch.
   *  Distinct from a failure in both senses — nothing went wrong, and nothing
   *  was written — and distinct from a card that simply has nothing to update:
   *  something about it needs deciding, which is what `onSetAside` is for. */
  setAside?: (card: Card) => Promise<boolean>;
  /** Handed every card `setAside` held back, once, when the run ends. Runs on
   *  top of the still-open report, so closing whatever it opens comes back to
   *  the tally rather than to nothing. The report itself stays silent about
   *  them: whatever this opens names them, and saying it twice in two stacked
   *  dialogs reads as two different problems. */
  onSetAside?: (cards: Card[]) => void;
  /** The line under the tickboxes spelling out what confirming does. Omitted
   *  where the ticked line already says it — an action named the same way as
   *  on the card page does not need a paragraph repeating it. Its plural is
   *  this key plus "Plural", the convention used throughout the i18n files. */
  confirmKey?: string;
  /** How the report names the cards it could not fetch. Defaults to the
   *  TheSession wording (removed upstream); same plural convention. */
  skippedKey?: string;
}

const skippedKey = <T,>(spec: RefreshSpec<T>) => spec.skippedKey ?? 'library.batch.refresh.skipped';

function RefreshPicker<T>({ spec, draft }: { spec: RefreshSpec<T>; draft: Draft & { keys: string[] } }) {
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  // Per-field, and only for fields that declare an `eligible` count: undefined
  // means "not answered yet", which is as good a reason not to tick the box as
  // a zero is.
  // 'failed': the lookup could not be made (2026-12-06) — said, rather than
  // an endless « … ».
  const [counts, setCounts] = useState<Record<string, number | 'failed'>>({});
  const [countFailure, setCountFailure] = useState<Record<string, string>>({});

  useEffect(() => {
    let live = true;
    for (const f of spec.fields) {
      if (!f.eligible) continue;
      // A lookup that fails leaves the box untickable — better than claiming
      // a number nothing verified — and says it failed, and why, instead of
      // waiting for ever.
      void f.eligible(spec.cardIds)
        .then(n => { if (live) setCounts(c => ({ ...c, [f.key]: n })); })
        .catch(e => {
          if (!live) return;
          setCounts(c => ({ ...c, [f.key]: 'failed' }));
          setCountFailure(c => ({ ...c, [f.key]: describeFailure(e, m => m) }));
        });
    }
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const countOf = (f: RefreshField<T>): number | undefined => {
    if (!f.eligible) return spec.cardIds.length;
    const c = counts[f.key];
    return c === 'failed' ? 0 : c;
  };
  const toggle = (key: string) => {
    const next = new Set(chosen);
    next.has(key) ? next.delete(key) : next.add(key);
    setChosen(next);
    draft.keys = [...next];
    draft.noop.value = next.size === 0;
  };

  // What the confirm line promises: the smallest of what the ticked actions
  // can actually reach, never the size of the selection when an action is
  // known to concern fewer cards than that.
  const n = spec.fields
    .filter(f => chosen.has(f.key))
    .reduce((min, f) => Math.min(min, countOf(f) ?? 0), spec.cardIds.length);

  return (
    <div class="space-y-3">
      <div class="space-y-1">
        {spec.fields.map(f => {
          const count = countOf(f);
          // An action that can reach nothing is shown, greyed: hiding it would
          // just raise the question of where it went.
          const off = f.eligible !== undefined && !count;
          const failedWhy = counts[f.key] === 'failed' ? countFailure[f.key] : undefined;
          return (
            <Fragment key={f.key}>
              <label
                class={`flex items-center gap-2 px-2 py-1.5 rounded ${off ? 'opacity-40 cursor-not-allowed' : 'hover:bg-elevated cursor-pointer'}`}
              >
                <input type="checkbox" class="card-checkbox" disabled={off} checked={chosen.has(f.key)} onChange={() => toggle(f.key)} />
                <span class="text-sm text-primary flex-1">{t(f.labelKey)}</span>
                {f.eligible !== undefined && (counts[f.key] === 'failed'
                  ? <span class="text-xs text-danger shrink-0">{t('library.batch.eligibleFailed')}</span>
                  : (
                    <span class="text-xs text-dim shrink-0">
                      {count === undefined ? '…' : t('library.batch.eligible', { n: count })}
                    </span>
                  ))}
              </label>
              {/* Why, written out (the user, 2026-12-06): a title tooltip is
                  never seen on a touch screen. Not greyed with the row. */}
              {failedWhy && <p class="text-xs text-danger px-2 -mt-1 pl-8">{failedWhy}</p>}
            </Fragment>
          );
        })}
      </div>
      {/* No "tick at least one" line: the greyed-out confirm says it already. */}
      {chosen.size > 0 && spec.confirmKey && (
        <p class="text-xs text-dim">
          {t(n === 1 ? spec.confirmKey : `${spec.confirmKey}Plural`, { count: n })}
        </p>
      )}
    </div>
  );
}

function RefreshProgress<T>({ spec, fields, cancelled }: {
  spec: RefreshSpec<T>;
  fields: RefreshField<T>[];
  cancelled: { now: boolean };
}) {
  const [done, setDone] = useState(0);
  // Names, not just a count: a card that fails on its own has almost always
  // been deleted upstream, and knowing which one lets you go fix it.
  const [skipped, setSkipped] = useState<string[]>([]);
  // Cards that could not be REACHED (2026-12-06): the network, not the card.
  // Listed apart, under the cause — they used to land in `skipped`, worded as
  // « peut-être retirée de TheSession ».
  const [unreachable, setUnreachable] = useState<string[]>([]);
  const [unreachableCause, setUnreachableCause] = useState('');
  // Held back rather than failed. Counted, so the tally of updated cards stays
  // honest, but not listed: `onSetAside` opens on top of this and names them.
  const [asideCount, setAsideCount] = useState(0);
  const [saving, setSaving] = useState(false);
  const [finished, setFinished] = useState(false);
  const total = spec.cardIds.length;

  useEffect(() => {
    void (async () => {
      let ok = 0;
      const ko: string[] = [];
      const away: string[] = [];
      const held: Card[] = [];
      // Everything fetched, written ONCE at the end (2026-11-06): one write per
      // card copied the whole library each time, analyses included — the
      // batch that ran a tester's tab out of memory did exactly that. And all
      // or nothing: closing the dialog part-way writes none of it.
      const results: { cardId: string; name: string; fetched: T }[] = [];
      for (const cardId of spec.cardIds) {
        // Closing the modal unmounts this and flips the flag: stop hammering a
        // public API for a result nobody is waiting for any more.
        if (cancelled.now) return;
        const card = appState.value.cards[cardId];
        const fail = () => { ko.push(card?.name ?? cardId); setSkipped([...ko]); };
        const tally = () => setDone(ok + ko.length + away.length + held.length);
        if (!card) { fail(); tally(); continue; }
        try {
          // Asked before the fetch, so a card that must not be touched costs no
          // round trip either.
          if (await spec.setAside?.(card)) { held.push(card); setAsideCount(held.length); tally(); continue; }
          // One fetch, every ticked field written from it.
          results.push({ cardId, name: card.name, fetched: await spec.fetch(card) });
          ok++;
        } catch (e) {
          // The network, or a server that could not serve (429 in a bulk run,
          // 5xx): not reached — never « peut-être supprimée de TheSession ».
          if (networkCause(e) === null) { fail(); tally(); continue; }
          away.push(card.name);
          setUnreachable([...away]);
          setUnreachableCause(networkCause(e) ?? '');
          // Known offline: every other card would fail the same way — stop
          // asking, and count them as not reached.
          if (isOffline()) {
            for (const rest of spec.cardIds.slice(spec.cardIds.indexOf(cardId) + 1)) {
              away.push(appState.value.cards[rest]?.name ?? rest);
            }
            setUnreachable([...away]);
            tally();
            break;
          }
        }
        tally();
      }
      if (cancelled.now) return;
      if (results.length > 0) {
        setSaving(true);
        const failed: string[] = [];
        try {
          await mutateWithRule(s => {
            failed.length = 0;
            // In the order fetched: a set that brought in a tune comes before
            // the later sets that play it too.
            for (const { cardId, name, fetched } of results) {
              const c = s.cards[cardId];
              if (!c) { failed.push(name); continue; }
              // On a copy, so a field that throws leaves this card as it was
              // rather than half rewritten — what its own write used to give.
              const draft = structuredClone(c);
              try {
                for (const f of fields) f.apply(draft, fetched, s);
                s.cards[cardId] = draft;
              } catch { failed.push(name); }
            }
          });
        } catch {
          // The one write failed: none of the cards were updated.
          failed.splice(0, failed.length, ...results.map(r => r.name));
        }
        if (failed.length > 0) { ok -= failed.length; ko.push(...failed); setSkipped([...ko]); }
        setSaving(false);
      }
      setFinished(true);
      // After the tally is on screen, and only if the reader is still there to
      // answer: whatever this opens sits on top of a report that already says
      // which cards it is about.
      if (held.length > 0 && !cancelled.now) spec.onSetAside?.(held);
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const pct = total > 0 ? Math.round((done / total) * 100) : 100;
  const ok = done - skipped.length - unreachable.length - asideCount;
  // Every single one failing is a different story from a few failing: one tune
  // 404s because it was removed upstream, all of them 404 because the network
  // is down. Naming cards in that case would blame them for something that
  // isn't about them, so only the partial case lists them. A run that updated
  // nothing because everything was deliberately held back is not that story:
  // it needs at least one real failure to be one.
  const allFailed = finished && ok === 0 && skipped.length + unreachable.length > 0 && asideCount === 0;

  return (
    <div class="space-y-3">
      <div class="knowledge-bar"><div class="knowledge-fill bg-accent transition-all" style={{ width: `${pct}%` }} /></div>
      <p class="text-xs text-muted">
        {finished
          ? t(ok === 1 ? 'library.batch.refresh.done' : 'library.batch.refresh.donePlural', { n: ok })
          : t('library.batch.refresh.progress', { loaded: done, total })}
      </p>
      {saving && <p class="text-xs text-dim">{t('sessions.batch.saving')}</p>}
      {allFailed && <p class="text-xs text-danger">{t('library.batch.refresh.allFailed')}</p>}
      {finished && !allFailed && unreachable.length > 0 && (
        <div class="space-y-1">
          <InlineStatus tone="error">
            {t(unreachable.length === 1 ? 'library.batch.refresh.unreachable' : 'library.batch.refresh.unreachablePlural', { n: unreachable.length, cause: unreachableCause })}
          </InlineStatus>
          <ul class="text-xs text-muted list-disc pl-4 max-h-32 overflow-y-auto">
            {unreachable.map(name => <li key={name}>{name}</li>)}
          </ul>
        </div>
      )}
      {finished && !allFailed && skipped.length > 0 && (
        <div class="space-y-1">
          <p class="text-xs text-warn">
            {t(skipped.length === 1 ? skippedKey(spec) : `${skippedKey(spec)}Plural`, { n: skipped.length })}
          </p>
          <ul class="text-xs text-muted list-disc pl-4 max-h-32 overflow-y-auto">
            {skipped.map(name => <li key={name}>{name}</li>)}
          </ul>
        </div>
      )}
    </div>
  );
}

/** Pick which fields to refresh, then run one fetch per card writing them all. */
export function showRefreshModal<T>(spec: RefreshSpec<T>): void {
  const draft = { keys: [] as string[], noop: signal(true) };
  const picker = renderModalBody(<RefreshPicker spec={spec} draft={draft} />);
  // Deliberately not the `open()` helper above: it closes the modal *after*
  // running onConfirm, which would pop the progress modal this pushes instead
  // of the picker. Closing first keeps the stack in the right order.
  // [Cancel][Confirm], like the dialogs above. The confirm stays generic —
  // what will happen is what the ticked lines say, not what one button can
  // name.
  showModal(spec.title, picker.el, [
    { label: t('common.cancel'), onClick: () => { closeModal(); picker.cleanup(); } },
    { label: t('common.confirm'), primary: true, disabled: draft.noop, onClick: () => {
      const fields = spec.fields.filter(f => draft.keys.includes(f.key));
      if (fields.length === 0) return;
      closeModal();
      const cancelled = { now: false };
      const { el, cleanup } = renderModalBody(<RefreshProgress spec={spec} fields={fields} cancelled={cancelled} />);
      // No footer at all: a progress bar that reaches the end and a tally
      // underneath need no button to agree with, and the ✕, Escape and the
      // backdrop already close it. Which is also the safe half of the shell —
      // those three run onDismiss, and a footer button would not, leaving the
      // loop fetching for a torn-down dialog.
      showModal(spec.title, el, [], { maxWidth: MODAL_W.m, onDismiss: () => { cancelled.now = true; cleanup(); } });
    } },
  ], { maxWidth: MODAL_W.m, onDismiss: picker.cleanup });
}
