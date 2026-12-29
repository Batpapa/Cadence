import { render, type ComponentChild } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { t } from '../../services/i18nService';
import { showModal, closeModal, MODAL_W } from '../../components/modal';
import { AbcPreview, TuneFacts } from './abcPreview';
import { lineSource } from './indexSource';
import { ManualTunePick } from './ManualTunePick';
import { DetectionTwins } from './DetectionTwins';
import { BUCKET_TEXT } from './sessionUiShared';
import { tuneName } from './tuneNames';
import { certaintyPercent, levelOf, variantCertainty } from '../recognition/certainty';
import { candidatePick } from '../recognition/screenDetections';
import { EvidenceBars } from './EvidenceBars';
import type { LiveCardLook } from '../liveSession';
import { viterbiPickOf, withManualAlternate, manualAlternateRemovalFields } from '../model';
import { TrashIcon, CheckIcon } from '../../components/icons';
import { IconButton, EmptyState } from '../../components/ui';
import type { DetectionAlternate, Detection } from '../model';
import { cardOfTuneId } from '../detections';
import { indexOfId } from '../recognition/indexedId';
import { externalIndexOf, tuneLinkOf } from '../recognition/externalIndex';
import { getContext } from '../../store';
import { PRESSABLE } from '../../components/pressable';

// ── "Explore alternatives" picker ─────────────────────────────────────────────
// Single-select over the up to 5 tunes actually seen as window candidates for
// this detection: Viterbi's own current pick (always first, marked specially —
// it's favored even when an alternate's raw mean score is higher, since
// Viterbi also weighs transition costs/hysteresis the mean score alone
// doesn't see) plus up to 4 alternates ranked by mean score
// (Detection.alternates, already sorted).
//
// It opens with NOTHING ticked on an unconfirmed detection (2026-09-04, user
// request), and the selection toggles: clicking what is already ticked hands
// the detection back to the decoder. So the three states the card shows —
// proposal, confirmed-as-proposed, confirmed-as-something-else — are all
// reachable and all reversible from this one list, with no separate control.
//
// Each option carries its own <AbcPreview> (2026-08-25, user request): the
// most reliable way to tell whether an alternative is actually right is to
// listen to its sheet/synth rendering against the extracted audio, not just
// read a name and a score.
//
// And when the right tune is none of them, "Another tune…" names it by hand
// (2026-09-13) — see ManualTunePick. "Add" puts it in this list and chooses
// nothing (user request): it is then ticked, and un-ticked, like any option,
// and stays in the list either way (Detection.manualAlternates). It is told
// apart by what it is not — neither the decoder's pick nor an alternate —
// which is why it shows "manual" instead of a score it never had.
//
// Choosable at any time, a detection still playing included (2026-10-10 —
// it was browse-only until finalized from 2026-08-25): a confirmation is laid
// over the decoder's detections and holds whatever the decoder does next
// (detectionState.ts). A live/import detection can still be revised — or, if
// unconfirmed, vanish outright — while this is open, so the picker polls
// `getLatest` (when given) and reacts: updates the list on a revision, shows a
// "no longer valid" message on retraction. `getLatest`
// reads straight off the ENGINE (LiveSession/ImportSession.getDetections()),
// not the container's own React state — that only updates on its next
// re-render, this popover is a separate render() tree that wouldn't see it.
//
// Polling, not a callback subscription: ImportSession/LiveSession.setCallbacks()
// is a single-registration API (each call REPLACES the previous callbacks) —
// the container screen is already the one and only registrant, so this
// popover has no way to also subscribe to the live event stream without
// clobbering it. A cheap poll (0.5s, a plain array .find()) sidesteps that
// constraint entirely instead of fighting it.
//
// Each scored line shows its certainty (certainty.ts, since 2026-12-10: the
// chance that it is the tune played, as the recognition sees it), where it
// showed its mean score. And BEFORE the recognition has spoken — the live
// screen's provisional name, which the tune trackers put up first and which
// has no variant of its own — the list is the tunes the trackers follow now,
// best first, each with its evidence bars and no number (the mock-up the user
// kept). Ticking one confirms it exactly as ticking a variant does: the
// confirmation is laid over the stretch shown (detectionState.ts), and the
// recognition's detection of that stretch takes the provisional name's id
// (screenDetections.ts). Once the recognition has spoken, the list is the one
// above.

const POLL_MS = 500;

function optionsFor(ann: Detection, viterbiPick: DetectionAlternate): DetectionAlternate[] {
  const options = [viterbiPick, ...(ann.alternates ?? [])];
  // Tunes named by hand stay in the list once named, ticked or not — see
  // Detection.manualAlternates. After the scored ones, in the order named; a
  // tune the recogniser has since come to score shows once, with its score.
  for (const manual of ann.manualAlternates ?? []) {
    if (!options.some(o => o.tuneId === manual.tuneId)) options.push(manual);
  }
  // Defensive: the currently-displayed pick could in principle have fallen out
  // of the top-N alternates since it was chosen (the window range's candidate
  // set can shift slightly before a segment finalizes) — never let the picker
  // silently drop what's actually selected right now.
  if (!options.some(o => o.tuneId === ann.tuneId)) {
    options.push({
      tuneId: ann.tuneId, settingId: ann.settingId, title: ann.title,
      dance: ann.dance, meter: ann.meter, meanScore: ann.meanScore,
    });
  }
  return options;
}

/** A variant's name leads where the detection's own name does (DetectionCard's
 *  NavigableName): to its card when the library has one, else to its page on
 *  its index, in a new tab (the user, 2026-12-19). Its click is its own, not
 *  the row's, which ticks the variant; so are its keys, but Escape, which
 *  closes the window as from anywhere else. */
function VariantName({ opt, onOpenCard }: { opt: DetectionAlternate; onOpenCard?: (cardId: string) => void }) {
  const label = tuneName(opt).text;
  const cls = 'text-sm text-primary name-wrap cursor-pointer hover:text-accent transition-colors';
  const card = onOpenCard ? cardOfTuneId(opt.tuneId, getContext().user.cards) : undefined;
  if (card) {
    return <span class={cls} title={t('sessions.openCard')} {...PRESSABLE} onClick={(e) => { e.stopPropagation(); onOpenCard!(card.id); }}>{label}</span>;
  }
  const href = tuneLinkOf(opt.tuneId, opt.settingId);
  if (href === null) return <span class="text-sm text-primary name-wrap">{label}</span>;
  return (
    <a
      class={cls}
      href={href}
      target="_blank"
      rel="noopener"
      title={t('sessions.viewOnIndex', { name: externalIndexOf(indexOfId(opt.tuneId))!.name })}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => { if (e.key !== 'Escape') e.stopPropagation(); }}
    >
      {label}
    </a>
  );
}

function AlternatesPopover({ initial, getLatest, getLook, onSelect, onAdd, onRemove, onOpenCard, rated }: {
  initial: Detection;
  getLatest?: () => Detection | undefined;
  /** Live: what the tune trackers say now of the detection (LiveSession.lookFor). */
  getLook?: () => LiveCardLook | null;
  onSelect: (pick: DetectionAlternate | null) => void;
  onAdd?: (tune: DetectionAlternate) => void;
  onRemove?: (tuneId: string) => void;
  /** A variant's name opens its card: the window is closed first. */
  onOpenCard?: (cardId: string) => void;
  rated: boolean;
}) {
  // undefined = retracted (only reachable once getLatest is polled and comes
  // back empty — `initial` is always a real detection the card just showed).
  const [ann, setAnn] = useState<Detection | undefined>(initial);
  const [look, setLook] = useState<LiveCardLook | null>(() => getLook?.() ?? null);

  useEffect(() => {
    if (!getLatest) return; // finished-session summary: nothing to poll, static forever
    const id = window.setInterval(() => { setAnn(getLatest()); setLook(getLook?.() ?? null); }, POLL_MS);
    return () => clearInterval(id);
    // eslint-disable-next-line
  }, []);

  if (!ann) {
    return <EmptyState>{t('sessions.alternates.retracted')}</EmptyState>;
  }

  const viterbiPick = viterbiPickOf(ann);
  const options = optionsFor(ann, viterbiPick);
  /** Everything the recogniser actually scored. An option outside it can only
   *  have been named by hand.
   *
   *  A detection ADDED by hand was never scored at all (Detection.manual): no
   *  window observed it, so `viterbiPick` holds its own identity for want of
   *  anything truer and must not be dressed up as the decoder's answer — it
   *  would put a "Viterbi" badge and a 0 % score on what the user typed
   *  themselves. Below, the list then reads exactly as it should: every line
   *  says "manual", because every line is. */
  const scored = ann.manual ? [] : [viterbiPick, ...(ann.alternates ?? [])];
  const isManual = (opt: DetectionAlternate) => !scored.some(o => o.tuneId === opt.tuneId);
  /** Un-ticking hands a detection back to the decoder — which only means
   *  something when a decoder had an opinion. On a hand-added one there is
   *  nothing to fall back to, so the ticked line stays ticked and the way to
   *  change the tune is to pick another (or name one).
   *
   *  On a RATED one, any pick that changes the tune — un-ticking a variant
   *  the decoder had not proposed included — removes the rating (user's rule,
   *  2026-10-10 — DetectionCard does it): the line at the top says so. */
  const canUntick = !ann.manual;

  /** Stores the tune, and shows it here at once: a finished session has no
   *  engine to poll, and a live one would only bring it back on the next tick. */
  const add = (tune: DetectionAlternate) => {
    onAdd?.(tune);
    setAnn(prev => prev && { ...prev, manualAlternates: withManualAlternate(prev, tune) });
  };
  const remove = (tuneId: string) => {
    onRemove?.(tuneId);
    setAnn(prev => prev && { ...prev, ...manualAlternateRemovalFields(prev, tuneId) });
  };
  const isRemovable = (opt: DetectionAlternate) =>
    !!onRemove && isManual(opt) && !!ann.manualAlternates?.some(m => m.tuneId === opt.tuneId);

  /** Before the recognition has spoken (see the header): the trackers' tunes. */
  const heard = look?.provisional && !ann.userConfirmed ? look.followed : null;
  const heardOptions = heard ? heard.map(f => candidatePick(f.candidate)) : [];
  if (heard) {
    // The name shown, should the trackers have let it go since; then the
    // tunes named by hand, as below.
    if (!heardOptions.some(o => o.tuneId === ann.tuneId)) heardOptions.push(viterbiPick);
    for (const manual of ann.manualAlternates ?? []) {
      if (!heardOptions.some(o => o.tuneId === manual.tuneId)) heardOptions.push(manual);
    }
  }
  const heardManual = (opt: DetectionAlternate) => !heard!.some(f => f.candidate.tuneId === opt.tuneId) && opt.tuneId !== ann.tuneId;

  const row = (opt: DetectionAlternate, o: { isViterbi: boolean; isSelected: boolean; manual: boolean; tick: () => void; right: ComponentChild }) => (
    // A plain div, not a <button> — AbcPreview below is its own real
    // button, and nesting <button> inside <button> is invalid HTML
    // (unpredictable click/focus behavior across browsers). AbcPreview's
    // own onClick already stops propagation, so it stays independently
    // clickable without any extra wiring here.
    <div
      key={opt.tuneId}
      role="button"
      tabIndex={0}
      class={`w-full flex items-center gap-3 px-5 py-2.5 transition-colors ${
        o.isSelected ? 'bg-accent/10' : 'hover:bg-bg cursor-pointer'}`}
      onClick={o.tick}
      onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); o.tick(); } }}
    >
      <span class="w-4 shrink-0 text-accent flex items-center">{o.isSelected && <CheckIcon size={14} />}</span>
      <AbcPreview settingId={opt.settingId} name={tuneName(opt).text} keyOffset={opt.transpose} />

      <div class="flex-1 min-w-0">
        <div class="flex items-center gap-2">
          <VariantName opt={opt} onOpenCard={onOpenCard} />
          {o.isViterbi && (
            <span class="badge shrink-0 bg-accent/15 text-accent" title={t('sessions.alternates.viterbiHint')}>
              {t('sessions.alternates.viterbiBadge')}
            </span>
          )}
        </div>
        <div class="text-xs text-dim truncate"><TuneFacts dance={opt.dance} meter={opt.meter} settingId={o.manual ? undefined : opt.settingId} keyOffset={opt.transpose} />{lineSource(opt.tuneId, opt.settingId)}</div>
      </div>

      {o.manual ? (
        <span class="text-xs text-dim shrink-0" title={t('sessions.alternates.manualHint')}>
          {t('sessions.alternates.manual')}
        </span>
      ) : o.right}
      {/* Grey and unconfirmed on purpose: removing a hand-named line
          costs a search to undo, nothing more. Stops the row's click,
          or removing a variant would also tick it; and its keys, but
          Escape, which closes the window as from anywhere else. */}
      {isRemovable(opt) && (
        <IconButton
          label={t('sessions.alternates.remove')}
          class="hover:text-danger"
          onClick={(e) => { e.stopPropagation(); remove(opt.tuneId); }}
          onKeyDown={(e) => { if (e.key !== 'Escape') e.stopPropagation(); }}
        >
          <TrashIcon size={14} />
        </IconButton>
      )}
    </div>
  );

  return (
    <div class="-mx-5 -my-4">
      {/* One line, always: the gesture is not self-evident. It says that
          picking IS the confirmation — and that picking the same entry again
          undoes it, or why it cannot. None of it was written anywhere before
          2026-09-09, and a user reported being unable to find how to confirm
          at all. */}
      <p class="text-xs text-dim text-center py-2 px-5 border-b border-border/50">
        {t(ann.manual ? 'sessions.alternates.howToPickManual'
          : rated ? 'sessions.alternates.howToPickRated'
          : 'sessions.alternates.howToPick')}
      </p>
      <div class="divide-y divide-border/50">
        {heard ? heardOptions.map(opt => row(opt, {
          isViterbi: false, isSelected: false, manual: heardManual(opt),
          tick: () => onSelect(opt),
          // The bars only, no number: the trackers' evidence, lit for their
          // first tune alone (certainty.ts).
          right: <EvidenceBars followed={heard} tuneId={opt.tuneId} large />,
        })) : options.map(opt => {
          // Selection is the user's verdict, not the algorithm's: until they
          // have confirmed something, NOTHING is ticked here — the card is
          // showing a proposal, and a tick beside it would read as an answer
          // already given.
          const isSelected = ann.userConfirmed && opt.tuneId === ann.tuneId;
          // A hand-picked tune was never scored: a certainty beside it would
          // be made of another tune's numbers. Its certainty as the
          // recognition sees it, floored (certainty.ts).
          const p = isManual(opt) ? null : variantCertainty(ann, opt.tuneId);
          return row(opt, {
            isViterbi: !ann.manual && opt.tuneId === viterbiPick.tuneId,
            isSelected,
            manual: isManual(opt) || p === null,
            tick: () => { if (!isSelected || canUntick) onSelect(isSelected ? null : opt); },
            right: p !== null && (
              <span class={`text-xs font-mono tabular-nums shrink-0 ${BUCKET_TEXT[levelOf(p)]}`}>
                {certaintyPercent(p)}
              </span>
            ),
          });
        })}
      </div>
      {/* The tunes the indexes hold for the same one (twins.ts): nothing
          until they come, nothing when there are none. */}
      <DetectionTwins tuneId={ann.tuneId} settingId={ann.settingId} name={tuneName(ann).text}
        listed={(heard ? heardOptions : options).map(o => o.tuneId)} onAdd={onAdd ? add : undefined} />
      {onAdd && <ManualTunePick onAdd={add} />}
    </div>
  );
}

/** Imperative bridge — showModal (the shared modal shell) still needs a plain
 *  HTMLElement body; everything inside it is this component's own JSX now.
 *  showModal already handles the title bar, close button, Escape, and
 *  click-outside — no need to reimplement any of that here. Safe to render()
 *  here: called from a plain click handler (DetectionCard's confidence
 *  badge), never mid-Preact-render — see DetectionCard.tsx's own doc for
 *  why that distinction matters. `getLatest` is omitted for a finished
 *  session's summary (DetectionCard.tsx only passes it when its own
 *  `getLatestDetection` option is set) — see the component's own doc. */
export function showAlternatesPopover(
  ann: Detection,
  getLatest: (() => Detection | undefined) | undefined,
  onSelect: (pick: DetectionAlternate | null) => void,
  onAdd?: (tune: DetectionAlternate) => void,
  onRemove?: (tuneId: string) => void,
  /** The detection carries a rating, which goes if the tune changes — the top
   *  line says so. */
  rated = false,
  /** Live: what the tune trackers say now of the detection — the provisional
   *  name's list (see the component). */
  getLook?: () => LiveCardLook | null,
  /** Opens a card, as the detection's own name does. */
  onOpenCard?: (cardId: string) => void,
): void {
  const body = document.createElement('div');
  // showModal's closeModal() only removes the overlay from the DOM — it has
  // no idea a Preact tree is render()-ed into `body` and never tears it
  // down on its own. Harmless for a component with no ongoing effects (see
  // ShareSessionModal.tsx's identical bridge), but THIS component has a
  // live setInterval (the poll above) that would otherwise keep running
  // forever, invisibly, after every close — render(null, body) properly
  // unmounts it, running the interval's cleanup. Wired into BOTH exit paths:
  // showModal's own onDismiss (X/Escape/outside-click) and this wrapped
  // onSelect (an explicit choice, which closeModal()s itself — same "action
  // button" pattern showModal's own doc describes, deliberately bypassing
  // onDismiss for that path).
  const cleanup = () => render(null, body);
  const handleSelect = (pick: DetectionAlternate | null) => {
    onSelect(pick);
    closeModal();
    cleanup();
  };
  // Leaving for a card closes the window first, as a choice does (above).
  const openCard = onOpenCard && ((cardId: string) => {
    closeModal();
    cleanup();
    onOpenCard(cardId);
  });
  // Adding keeps the modal open: the tune is then ticked from the list.
  render(<AlternatesPopover initial={ann} getLatest={getLatest} getLook={getLook} onSelect={handleSelect} onAdd={onAdd} onRemove={onRemove} onOpenCard={openCard} rated={rated} />, body);
  showModal(t('sessions.alternates.title'), body, [], { maxWidth: MODAL_W.m, onDismiss: cleanup });
}
