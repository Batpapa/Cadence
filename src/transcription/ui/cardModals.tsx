import type { ComponentChild } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { t } from '../../services/i18nService';
import { appState, navigate } from '../../store';
import { showModal, closeModalOf, renderModalBody, updateTopModal, MODAL_W } from '../../components/modal';
import { showDeckChoiceModal } from '../../components/deckSelector';
import { deckPins } from '../../components/deckPins';
import { CardSearchField } from '../../components/cardSearchField';
import { ChoiceCard } from '../../components/ui';
import { ArrowRightIcon, SearchIcon, MusicNoteIcon, CheckIcon } from '../../components/icons';
import { ICON_CREATE } from '../../components/theSessionImport';
import { successLine, errorLine } from '../../components/importAtoms';
import { transcriptionModuleOf, type TranscriptionRecord } from '../model';
import { createCard, addToCard } from '../cards';
import { placementsOf } from '../cardLinks';
import { PRESSABLE } from '../../components/pressable';

// ── Into the cards ───────────────────────────────────────────────────────────
// One way in, "Add to a card" (2026-11-28, the user: one button for both), as
// the app's own "New card" dialog is laid out (theSessionImport.tsx): a choice,
// then its step, back to the choice by the header's arrow.
//   - A new card: its name, Create, the deck choice every new card asks
//     (deckSelector.tsx) — the transcription's ABC its score.
//   - An existing card: picked in the search, which is the whole act — the
//     ABC added as a new file of its own. A version into a file that holds
//     one of it already is the page's "Added to" (AddedTo.tsx).
// Either way the dialog stays, saying what was done, the card's name the way to
// it — no going there of itself: the transcription is what is on screen. The
// transcription is read afresh at each act — a correction saved since is what
// goes.

const fresh = (id: string): TranscriptionRecord | undefined => transcriptionModuleOf(appState.value)?.transcriptions[id];

/** "« X » created." with X the way to the card. */
function doneLine(key: string, name: string, onOpenCard: () => void): ComponentChild {
  const [before, after] = t(key, { name: '\x00' }).split('\x00');
  return successLine(<>{before}<span class="text-accent cursor-pointer hover:underline" {...PRESSABLE} onClick={onOpenCard}>{name}</span>{after}</>);
}

type Step = 'root' | 'create' | 'existing';

function ToCard({ record, onOpenCard }: { record: TranscriptionRecord; onOpenCard: (cardId: string) => void }) {
  const [step, setStep] = useState<Step>('root');
  useEffect(() => {
    if (step === 'root') updateTopModal({ title: t('transcription.toCard.add'), onBack: undefined });
    else updateTopModal({ title: t(step === 'create' ? 'transcription.toCard.newCard' : 'transcription.toCard.existing'), onBack: () => setStep('root') });
  }, [step]);
  if (step === 'create') return <CreateStep record={record} onOpenCard={onOpenCard} />;
  if (step === 'existing') return <ExistingStep record={record} onOpenCard={onOpenCard} />;
  // The card it was transcribed from, first, one tap (2026-11-28, the user) —
  // while it exists.
  const origin = record.fromCardId ? appState.value.cards[record.fromCardId] : undefined;
  return (
    <div class="flex flex-col gap-3">
      {origin && <OriginChoice record={record} cardId={origin.id} name={origin.name} onOpenCard={onOpenCard} />}
      {/* The "New card" dialog's first row, its icon too; no line under
          either: the names say it (2026-11-28, the user). */}
      <ChoiceCard icon={<span class="flex" dangerouslySetInnerHTML={{ __html: ICON_CREATE }} />} label={t('transcription.toCard.newCard')} trailing={<ArrowRightIcon size={16} />} onClick={() => setStep('create')} />
      <ChoiceCard icon={<SearchIcon size={20} />} label={t('transcription.toCard.existing')} trailing={<ArrowRightIcon size={16} />} onClick={() => setStep('existing')} />
    </div>
  );
}

/** The card the transcription came from: the ABC added to it at once, as
 *  "An existing card" would — the row then says it was, its name the way to
 *  the card. Once: a second tap would add a second file. Ticked from the
 *  start when the card holds it already — a correction goes there from the
 *  page's "Added to" (cardLinks.ts). */
function OriginChoice({ record, cardId, name, onOpenCard }: { record: TranscriptionRecord; cardId: string; name: string; onOpenCard: (cardId: string) => void }) {
  const [status, setStatus] = useState<ComponentChild>('');
  const [state, setState] = useState<'idle' | 'busy' | 'done'>(
    () => (placementsOf(appState.value, record.id).some(p => p.cardId === cardId) ? 'done' : 'idle'),
  );
  const add = () => {
    if (state !== 'idle') return;
    const r = fresh(record.id);
    if (!r) { setStatus(errorLine(t('transcription.notFound'))); return; }
    setState('busy');
    void addToCard(r, cardId)
      .then(() => { setState('done'); setStatus(doneLine('transcription.toCard.added', name, () => onOpenCard(cardId))); })
      .catch((e: unknown) => {
        console.warn('[transcription] not added', e);
        setState('idle');
        setStatus(errorLine(t(appState.value.cards[cardId] ? 'transcription.toCard.failed' : 'transcription.toCard.cardGone')));
      });
  };
  return (
    <div class="flex flex-col gap-1.5">
      <ChoiceCard
        icon={<MusicNoteIcon size={20} />}
        label={t('transcription.toCard.origin', { name })}
        // done is not disabled: the row stays as it was, the tick says it
        // (the review of 2026-11-28) — the state alone stops a second file
        trailing={state === 'done' ? <span class="text-success flex"><CheckIcon size={16} /></span> : undefined}
        onClick={add}
        // done: nothing more to press — no pointer, no hover (the clip's
        // "already attached", clips.tsx)
        class={state === 'busy' ? 'opacity-60' : state === 'done' ? 'cursor-default hover:border-border hover:bg-bg' : ''}
      />
      {status && <div class="text-xs text-muted">{status}</div>}
    </div>
  );
}

/** A new card, as the app's own card creation (CreateStep). */
function CreateStep({ record, onOpenCard }: { record: TranscriptionRecord; onOpenCard: (cardId: string) => void }) {
  const [name, setName] = useState(record.name);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<ComponentChild>('');
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => { inputRef.current?.focus(); inputRef.current?.select(); }, []);

  const create = () => {
    const chosen = name.trim();
    if (!chosen || busy) { inputRef.current?.focus(); return; }
    showDeckChoiceModal({
      pinned: deckPins('transcription'),
      onConfirm: (deckIds) => {
        const r = fresh(record.id);
        if (!r) { setStatus(errorLine(t('transcription.notFound'))); return; }
        setBusy(true);
        void createCard(r, chosen, deckIds)
          .then((cardId) => setStatus(doneLine('newCard.create.done', chosen, () => onOpenCard(cardId))))
          .catch((e: unknown) => { console.warn('[transcription] card not made', e); setStatus(errorLine(t('transcription.toCard.failed'))); })
          .finally(() => setBusy(false));
      },
    });
  };

  return (
    <div class="flex flex-col gap-3">
      <label class="label" for="transcription-card-name">{t('newCard.nameLabel')}</label>
      <input
        ref={inputRef}
        id="transcription-card-name"
        type="text"
        class="input"
        // Not a bank card: see the same field in theSessionImport.tsx.
        autocomplete="transaction-currency"
        placeholder={t('newCard.namePlaceholder')}
        value={name}
        onInput={(e) => setName((e.target as HTMLInputElement).value)}
        onKeyDown={(e) => { if (e.key === 'Enter') create(); }}
      />
      <button type="button" class="btn-primary w-full mt-1" disabled={busy || !name.trim()} onClick={create}>
        {t('newCard.createBtn')}
      </button>
      {status && <div class="text-xs text-muted">{status}</div>}
    </div>
  );
}

/** An existing card: the one picked gets the ABC, as a file of its own. */
function ExistingStep({ record, onOpenCard }: { record: TranscriptionRecord; onOpenCard: (cardId: string) => void }) {
  const [status, setStatus] = useState<ComponentChild>('');
  return (
    <div class="flex flex-col gap-3">
      <CardSearchField
        placeholder={t('transcription.toCard.search')}
        autoFocus
        onPick={(card) => {
          const r = fresh(record.id);
          if (!r) { setStatus(errorLine(t('transcription.notFound'))); return; }
          void addToCard(r, card.id)
            .then(() => setStatus(doneLine('transcription.toCard.added', card.name, () => onOpenCard(card.id))))
            .catch((e: unknown) => {
              console.warn('[transcription] not added', e);
              setStatus(errorLine(t(appState.value.cards[card.id] ? 'transcription.toCard.failed' : 'transcription.toCard.cardGone')));
            });
        }}
      />
      {status && <div class="text-xs text-muted">{status}</div>}
    </div>
  );
}

export function showAddToCard(record: TranscriptionRecord): void {
  const holder: { el?: HTMLElement } = {};
  const { el, cleanup } = renderModalBody(
    <ToCard record={record} onOpenCard={(cardId) => { if (holder.el) closeModalOf(holder.el); cleanup(); navigate({ view: 'card', cardId }); }} />,
  );
  holder.el = el;
  showModal(t('transcription.toCard.add'), el, [], { maxWidth: MODAL_W.m, onDismiss: cleanup });
}
