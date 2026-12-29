import { signal } from '@preact/signals';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { createPortal } from 'preact/compat';
import { t } from '../services/i18nService';
import { modalMaxW, modalMaxH } from '../services/zoomService';
import { showModal, closeModal, renderModalBody, useBackdropClose, useDialogFrame, MODAL_W, MODAL_BACKDROP, MODAL_TITLE_CLASS } from './modal';
import { PinIcon, PlusIcon, CrossIcon } from './icons';
import { IconButton } from './ui';
import { appState, mutate } from '../store';
import { generateId } from '../utils';
import { registerOverlay } from './overlayStack';
import { NO_AUTOFILL } from './noAutofill';

// ── Deck choice ──────────────────────────────────────────────────────────────
// One modal for every "this card is about to land somewhere" moment: adding a
// detected tune from a session, linking one that already exists, importing from
// TheSession or Irish Tune Info, creating a card by hand.
//
// It replaced a per-page picker that opened ONCE — on the first add — and then
// applied its answer silently to every later click. That saved clicks and cost
// legibility: by the seventh tune, pressing + did nothing visible and the card
// landed in decks chosen ten minutes earlier. Opening every time is the
// deliberate trade: one more click, in exchange for always knowing where a card
// went. Pinning (below) is what keeps that from becoming tedious.
//
// Each deck is ticked or not, for this card; and pinned or not — a pinned
// deck comes back ticked the next time the modal opens. Until 2026-12-06 one
// click cycled off → ticked → pinned (backwards on right-click), explained by
// a line of text. Since then (the user) the two are two controls: the box is a
// plain checkbox, and the pin a button of its own beside it (DeckRow) — and
// two INDEPENDENT things: unticking a pinned deck leaves its pin alone, since
// a one-off untick is not something to remember. Pins were page-scoped until
// that day too ("a decision about right now"); they are now kept per ZONE, on
// this device, until taken off (deckPins.ts) — the modal still opens on every
// add and shows them ticked, so the legibility above is kept. Where pinning
// makes no sense, the caller passes no pins and no pin is shown.
//
// The modal never REMOVES a card from a deck: decks the card already belongs to
// render ticked and untouchable. Removal stays where it belongs, in the deck
// view.

/** Whether a deck's row shows its pin: once ticked — before, it means nothing —
 *  and whenever it is pinned, ticked or not, so that a pin can always be seen
 *  and taken off. */
export function showsPin(ticked: boolean, pinned: boolean): boolean {
  return ticked || pinned;
}

/** Decks that already hold this card — rendered ticked and disabled. */
export function decksContainingCard(cardId: string): Set<string> {
  return new Set(
    Object.values(appState.value.decks)
      .filter(d => d.entries.some(e => e.cardId === cardId))
      .map(d => d.id),
  );
}

/** Nothing left to add this card to. The trigger dims to say so, but stays
 *  clickable: the modal is then the only place that shows WHERE the card
 *  already lives, and taking that away to signal "nothing to do" would cost
 *  more than it says. */
export function isInEveryDeck(cardId: string): boolean {
  const decks = Object.values(appState.value.decks);
  return decks.length > 0 && decks.every(d => d.entries.some(e => e.cardId === cardId));
}

interface Draft { chosen: string[] }

interface DeckChoiceOptions {
  /** Pinned deck ids, MUTATED IN PLACE: a zone's stored pins (deckPins.ts).
   *  Absent where pinning makes no sense — a one-off choice — and the rows are
   *  then plain two-state checkboxes, with no pin and no word about pins. */
  pinned?: Set<string>;
  /** Decks the card is already in. Ticked, disabled, and never in the result. */
  alreadyIn?: Iterable<string>;
  /** Decks to start ticked beyond the pinned ones — the deck a "new card" was
   *  launched from, say. Ticked, not pinned: it applies to this card only. */
  preTicked?: Iterable<string>;
  /** Why the question comes, above the decks — where it comes as a surprise:
   *  the cards of a package that are in none of its decks, the cards sent
   *  along with an import (2026-12-18, the user). */
  message?: string;
  /** Runs ONLY on the confirm button, with the decks to add to. Dismissing the
   *  modal — ✕, Escape, a click outside — cancels the whole operation, card
   *  creation included. */
  onConfirm: (deckIds: string[]) => void;
  /** Runs instead of `onConfirm` when the modal is dismissed. Callers that
   *  fetched something before asking use it to drop their busy state — the work
   *  is thrown away, and the button must not stay disabled over nothing. */
  onDismiss?: () => void;
}

/** One deck row: an ordinary checkbox — same `.card-checkbox` control as
 *  everywhere else — and a pin beside it (2026-12-06, the user, replacing a
 *  three-state ring explained by a line of text): grey and hollow, the deck is
 *  ticked for this card only; pressed, filled and coloured, it comes back
 *  ticked next time. Shown as `showsPin` says, and never only on hover, which
 *  a finger has not.
 *
 *  `checked` is written straight to the DOM in a layout effect, and the click is
 *  deliberately NOT prevented. Both halves were measured in a browser, not
 *  guessed: cancelling the click makes the browser undo its own pre-toggle
 *  after the handler, and that undo lands after Preact has rendered — the box
 *  stayed empty, on every left click. Letting the toggle happen and
 *  re-asserting the real value afterwards leaves nothing pending to fight, and
 *  a plain `checked` prop cannot do it (Preact skips the DOM write whenever the
 *  value matches its own previous render). */
function DeckRow({ name, ticked, pinned, already, pinnable, onTick, onPin }: {
  name: string;
  ticked: boolean;
  pinned: boolean;
  already: boolean;
  pinnable: boolean;
  onTick: () => void;
  onPin: () => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const checked = already || ticked;
  useLayoutEffect(() => { if (inputRef.current) inputRef.current.checked = checked; });

  return (
    <div class={`flex items-center gap-2 px-2 rounded ${already ? 'opacity-60' : 'hover:bg-elevated'}`}>
      <label
        class={`flex items-center gap-2 py-1.5 flex-1 min-w-0 ${already ? '' : 'cursor-pointer'}`}
        title={already ? t('deckChoice.alreadyIn') : undefined}
      >
        <input
          ref={inputRef}
          type="checkbox"
          class="card-checkbox"
          disabled={already}
          onClick={onTick}
        />
        <span class="text-sm text-primary flex-1 name-wrap">{name}</span>
        {already && <span class="text-xs text-dim shrink-0">{t('deckChoice.alreadyIn')}</span>}
      </label>
      {pinnable && !already && showsPin(ticked, pinned) && (
        // Colour alone says it is set — no `on` background (the user): the
        // pin is a state of the row, not an action to stress.
        <IconButton
          label={t(pinned ? 'deckChoice.pinOn' : 'deckChoice.pinOff')}
          aria-pressed={pinned}
          class={pinned ? 'text-accent hover:text-accent' : undefined}
          onClick={onPin}
        >
          <PinIcon size={14} filled={pinned} />
        </IconButton>
      )}
    </div>
  );
}

/** "+ new deck", then a field for its name. The deck is created at the root —
 *  the same place as the sidebar's — and handed to the caller, which ticks it:
 *  whoever opens this is choosing where cards go. Shared by every deck list
 *  that adds cards (this modal, the card view's popover, the batch picker in
 *  batchEdit), so that a library with no deck at all still has a way forward
 *  from any of them (the user's rule, 2026-10-30). */
export function NewDeckField({ onCreated }: { onCreated: (deckId: string, name: string) => void }) {
  const [addingNew, setAddingNew] = useState(false);
  const [newName, setNewName] = useState('');
  const addInputRef = useRef<HTMLInputElement>(null);
  // Chrome blurs the field as it is removed: without this, Escape created the
  // deck it was cancelling (same as AddProfileRow, settingsModal.tsx).
  const settled = useRef(false);

  useEffect(() => { if (addingNew) { settled.current = false; addInputRef.current?.focus(); } }, [addingNew]);

  const commitAdd = () => {
    if (settled.current) return;
    settled.current = true;
    const name = newName.trim();
    setAddingNew(false);
    setNewName('');
    if (!name) return;
    const id = generateId();
    void mutate(s => {
      s.decks[id] = { id, name, entries: [] };
      s.rootDeckIds.push(id);
    });
    onCreated(id, name);
  };

  return addingNew ? (
    <input
      autocomplete={NO_AUTOFILL}
      ref={addInputRef}
      type="text"
      class="input text-sm"
      placeholder={t('modal.newDeck.label')}
      value={newName}
      onInput={(e) => setNewName((e.target as HTMLInputElement).value)}
      onBlur={commitAdd}
      onKeyDown={(e) => {
        if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
        if (e.key === 'Escape') { e.stopPropagation(); settled.current = true; setNewName(''); setAddingNew(false); }
      }}
    />
  ) : (
    <button
      type="button"
      class="flex items-center gap-2 min-h-8 text-sm text-dim hover:text-accent transition-colors cursor-pointer"
      onClick={() => setAddingNew(true)}
    >
      <PlusIcon size={14} /><span>{t('newCard.newDeck')}</span>
    </button>
  );
}

function DeckChoiceBody({ pinned, alreadyIn, initial, draft, message }: {
  message?: string;
  pinned: Set<string> | undefined;
  alreadyIn: Set<string>;
  initial: Set<string>;
  draft: Draft;
}) {
  const [ticked, setTicked] = useState<Set<string>>(() => new Set(initial));
  // The pins live outside Preact's state (a zone's stored set): a counter is
  // what repaints a row when one moves.
  const [, repaint] = useState(0);
  const pinnable = !!pinned;

  /** The checkbox, alone: its pin stays as it is — a one-off untick is not to
   *  be remembered (the user, 2026-12-06). */
  const toggleTick = (id: string) => {
    if (alreadyIn.has(id)) return;
    const next = new Set(ticked);
    if (next.has(id)) next.delete(id); else next.add(id);
    setTicked(next);
    draft.chosen = [...next];
  };

  /** The pin, alone: it says what comes back ticked next time, and leaves this
   *  card's choice as it is. */
  const togglePin = (id: string) => {
    if (!pinned || alreadyIn.has(id)) return;
    if (pinned.has(id)) pinned.delete(id); else pinned.add(id);
    repaint(n => n + 1);
  };

  // A deck made here is ticked straight away, since the user is mid-pick.
  const onCreated = (id: string) => {
    const next = new Set(ticked); next.add(id);
    setTicked(next);
    draft.chosen = [...next];
  };

  const decks = Object.values(appState.value.decks).sort((a, b) => a.name.localeCompare(b.name));

  return (
    <div class="space-y-1">
      {message && <p class="text-sm text-muted leading-relaxed pb-2">{message}</p>}
      {decks.map(deck => (
        <DeckRow
          key={deck.id}
          name={deck.name}
          ticked={ticked.has(deck.id)}
          pinned={!!pinned?.has(deck.id)}
          already={alreadyIn.has(deck.id)}
          pinnable={pinnable}
          onTick={() => toggleTick(deck.id)}
          onPin={() => togglePin(deck.id)}
        />
      ))}

      <div class="px-2 pt-1">
        <NewDeckField onCreated={onCreated} />
      </div>
    </div>
  );
}

export function showDeckChoiceModal(opts: DeckChoiceOptions): void {
  const alreadyIn = new Set(opts.alreadyIn ?? []);
  // Pinned decks the card already belongs to would otherwise be counted as a
  // pending addition and light up a confirm button with nothing behind it.
  // Only decks that exist: stored pins outlive a deck deleted since
  // (deckPins.ts), and a vanished id must never reach onConfirm.
  const decks = appState.value.decks;
  const initial = new Set([...(opts.pinned ?? []), ...(opts.preTicked ?? [])].filter(id => decks[id] && !alreadyIn.has(id)));
  const draft: Draft = { chosen: [...initial] };

  const { el, cleanup } = renderModalBody(
    <DeckChoiceBody pinned={opts.pinned} alreadyIn={alreadyIn} initial={initial} draft={draft} message={opts.message} />,
  );
  // No disabled state on the confirm: ticking nothing is a real answer ("put it
  // nowhere"), and when the card is already in every deck it is the ONLY answer
  // left — greying the button out there would trap the user in a dialog they
  // opened to look at something.
  const dismiss = () => { cleanup(); opts.onDismiss?.(); };
  showModal(t('newCard.selectDecks'), el, [
    // `closeModal` pops the stack without running `onDismiss`, so the body's
    // Preact tree has to be unmounted here too — otherwise confirming leaks it.
    // Cancel is a dismissal like the ✕: the whole operation goes with it.
    { label: t('common.cancel'), onClick: () => { closeModal(); dismiss(); } },
    { label: t('deckChoice.confirm'), primary: true, onClick: () => { closeModal(); cleanup(); opts.onConfirm(draft.chosen); } },
  ], { maxWidth: MODAL_W.s, onDismiss: dismiss });
}

// ── Deck membership popover ──────────────────────────────────────────────────
// A different job from the modal above, which is why both live here. This one
// EDITS MEMBERSHIP in both directions for a card that already exists: unticking
// removes it from that deck, and every click applies immediately with no
// confirm step. The card view's "manage decks" is its only caller, and it is
// where removing a card from a deck belongs — the choice modal above is
// additive by construction and must never take a card out of a deck.

interface PickerState {
  selected: Set<string>;
  onChange: () => void;
}

const pickerState = signal<PickerState | null>(null);

export function showDeckPickerPopover(selected: Set<string>, onChange: () => void): void {
  pickerState.value = { selected, onChange };
  _unregisterPicker = registerOverlay(closePicker);
}

let _unregisterPicker: () => void = () => {};

function closePicker(): void {
  _unregisterPicker();
  _unregisterPicker = () => {};
  pickerState.value = null;
}

function DeckPickerPopover({ selected, onChange }: { selected: Set<string>; onChange: () => void }) {
  const [, bump] = useState(0);
  const backdrop = useBackdropClose(closePicker);
  const overlayRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const frame = useDialogFrame(overlayRef, dialogRef, t('newCard.selectDecks'));

  // Escape: see main.ts. This picker registers itself as an overlay, so the
  // single listener there closes it when it is the topmost thing — and leaves
  // it alone when it is not.

  const toggle = (deckId: string) => {
    if (selected.has(deckId)) selected.delete(deckId); else selected.add(deckId);
    onChange();
    bump(x => x + 1);
  };

  const onCreated = (id: string) => {
    selected.add(id);
    onChange();
  };

  const decks = Object.values(appState.value.decks).sort((a, b) => a.name.localeCompare(b.name));

  return (
    <div
      ref={overlayRef}
      class={`fixed inset-0 z-50 flex items-center justify-center ${MODAL_BACKDROP}`}
      {...backdrop}
    >
      <div
        ref={dialogRef}
        {...frame}
        class="bg-elevated border border-border rounded-xl shadow-2xl w-full mx-4 flex flex-col overflow-hidden"
        style={{ maxWidth: `min(${MODAL_W.s}, ${modalMaxW(0.9)})`, maxHeight: modalMaxH(0.65) }}
      >
        {/* The modal shell's header, drawn here because this is not one of
            its dialogs (it applies every click at once, with no footer). */}
        <div class="flex items-center justify-between pl-4 pr-2 py-2 border-b border-border shrink-0">
          <span class={MODAL_TITLE_CLASS}>{t('newCard.selectDecks')}</span>
          <IconButton label={t('common.close')} onClick={closePicker}><CrossIcon size={16} /></IconButton>
        </div>

        <div class="overflow-y-auto flex-1 py-2">
          {decks.map(deck => (
            <label key={deck.id} class="flex items-center gap-3 px-4 py-2 cursor-pointer hover:bg-bg transition-colors">
              <input
                type="checkbox"
                class="card-checkbox shrink-0"
                checked={selected.has(deck.id)}
                onChange={() => toggle(deck.id)}
              />
              <span class="text-sm text-primary name-wrap">{deck.name}</span>
            </label>
          ))}

          <div class="px-4 py-2">
            <NewDeckField onCreated={onCreated} />
          </div>
        </div>
      </div>
    </div>
  );
}

/** Mount once in AppRoot — the popover is opened imperatively, so it just needs
 *  a live host somewhere in the tree, same as ModalHost/CommandPaletteHost. */
export function DeckPickerHost() {
  const s = pickerState.value;
  if (!s) return null;
  return createPortal(<DeckPickerPopover selected={s.selected} onChange={s.onChange} />, document.body);
}

/** icons.tsx's DeckAddIcon as an SVG string — the "already a card, manage its
 *  decks" affordance (a chain until 2026-10-20). */
export const deckAddIcon =
  '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/><line x1="12" y1="4.6" x2="12" y2="9.4"/><line x1="9" y1="7" x2="15" y2="7"/></svg>';
