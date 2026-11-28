import { useEffect, useState } from 'preact/hooks';
import { t } from '../../services/i18nService';
import { appState, navigate } from '../../store';
import { confirmModal } from '../../components/modal';
import { openOnArrival } from '../../components/attachmentList';
import { errorLine } from '../../components/importAtoms';
import { currentAbc, transcriptionModuleOf, type TranscriptionRecord } from '../model';
import { IconButton, TARGET_RING } from '../../components/ui';
import { fromAttrs } from '../../components/navOrigin';
import { UpdateIcon, PlusIcon, TrashIcon } from '../../components/icons';
import {
  placementsOf, placementFile, placementKey, readPlacement, replaceVersion, addVersion, removePlacement,
  type Placement, type PlacementRead,
} from '../cardLinks';

// ── "Added to" (2026-11-28, the user) ────────────────────────────────────────
// Under the score, the versions of the cards' files the transcription went to
// (cardLinks.ts), each saying how it stands against the transcription as it
// is now — and, while it is not that, what may be done: replaced, while the
// card has left it as it was added; added again as a new version of the same
// file in any case. Taken off the card whatever its state. Nothing while it
// went nowhere.

/** A placement's identity in this list — and the route's `target`. */
const keyOf = (p: Placement): string => placementKey(p.cardId, p.index, p.mark.x);
/** Its row's key (navOrigin.ts): lit on the way back from the card. */
const rowKey = (p: Placement): string => `added:${keyOf(p)}`;

/** To the card, its file open on the version (2026-11-28, the user: the
 *  card's page, not a dialog over the transcription) — opened by the card's
 *  own list, so as on the card in every way, its way back here included. */
function openPlacement(p: Placement, version: number): void {
  openOnArrival({ cardId: p.cardId, index: p.index, name: p.fileName, version });
  navigate({ view: 'card', cardId: p.cardId }, rowKey(p));
}

function Row({ record, p, read, settled, targeted, act }: {
  record: TranscriptionRecord; p: Placement; read: PlacementRead | 'error' | undefined;
  /** A later version of the same file came from the transcription: this one
   *  is an earlier one, kept — nothing to offer but its removal, either of
   *  the others would make the file hold the same version twice. */
  settled: boolean;
  /** The version the page was reached from: ringed in gold. */
  targeted: boolean;
  act: (go: () => void) => void;
}) {
  const [busy, setBusy] = useState(false);
  /** An act that did not go through, said under the row — until the
   *  transcription changes again. One that did needs no word: the row says
   *  it, "Up to date", a new version, or gone (2026-11-28, the user). */
  const [failure, setFailure] = useState<string>('');
  const text = currentAbc(record);
  useEffect(() => setFailure(''), [text]);
  const ok = read && read !== 'error' ? read : null;
  const where = [
    p.cardName,
    p.fileName,
    ok && ok.count > 1 ? t('transcription.addedTo.version', { n: ok.version + 1 }) : '',
  ].filter(Boolean).join(' · ');

  /** The record as it is when the button is pressed: a correction saved
   *  since the page was drawn is what goes. */
  const fresh = (): TranscriptionRecord => transcriptionModuleOf(appState.value)?.transcriptions[record.id] ?? record;

  /** `work` resolves to the reason it did not go through, '' when it did. */
  const run = (work: () => Promise<string>) => act(() => {
    if (busy) return;
    setBusy(true);
    setFailure('');
    void work()
      .then(setFailure)
      .catch((e: unknown) => { console.warn('[transcription] card version not written', e); setFailure(t('transcription.toCard.failed')); })
      .finally(() => setBusy(false));
  });

  // Replacing is not red: an earlier state of the same transcription goes,
  // nothing of the card's (an edited version is never replaced) — as "Back to
  // the draft" and "Transcribe again".
  const replace = () => {
    if (!ok) return;
    confirmModal(
      t('transcription.addedTo.replace.title'),
      t('transcription.addedTo.replace.message', { name: p.cardName, file: p.fileName }),
      t('transcription.addedTo.replace'),
      () => run(async () => ((await replaceVersion(fresh(), p)) ? '' : t('transcription.addedTo.changed'))),
      { destructive: false },
    );
  };
  const add = () => run(async () => ((await addVersion(fresh(), p)) >= 0 ? '' : t('transcription.addedTo.gone')));
  // Removing is red: what goes may have been worked on, on the card.
  const remove = () => {
    if (!ok) return;
    confirmModal(
      t('transcription.addedTo.remove.title'),
      ok.count > 1
        ? t('transcription.addedTo.remove.version', { n: ok.version + 1, file: p.fileName, name: p.cardName })
        : t('transcription.addedTo.remove.file', { file: p.fileName, name: p.cardName }),
      t('transcription.addedTo.remove.confirm'),
      () => run(async () => ((await removePlacement(p)) ? '' : t('transcription.addedTo.gone'))),
    );
  };

  // Framed, one row each, as a card's attachments are (attachmentList.tsx).
  return (
    <li class={`flex flex-col px-3 py-0.5 rounded border border-border ${targeted ? TARGET_RING : ''}`} {...fromAttrs(rowKey(p))}>
      <div class="flex flex-wrap items-center gap-x-2 min-w-0">
        <button
          type="button"
          class="min-w-0 max-w-full truncate text-left text-xs text-muted hover:text-primary cursor-pointer bg-transparent border-0 p-0 min-h-8"
          title={t('transcription.addedTo.open')}
          disabled={!ok}
          onClick={() => ok && act(() => openPlacement(p, ok.version))}
        >
          {where}
        </button>
        {ok?.state === 'current' && <span class="text-xs text-success">{t('transcription.addedTo.current')}</span>}
        {ok?.state === 'edited' && <span class="text-xs text-dim">{t('transcription.addedTo.edited')}</span>}
        {read === 'error' && <span class="text-xs text-dim">{t('transcription.addedTo.unread')}</span>}
        {/* Icons (2026-11-28, the user): ↻ replaces, + adds a version, the
            bin removes — neutral on the row, red under the pointer, the
            confirmation carrying the red (the UI charter). */}
        {ok && (
          <span class="flex items-center ml-auto">
            {!settled && ok.state === 'untouched' && (
              <IconButton label={t('transcription.addedTo.replace.label')} disabled={busy} onClick={replace}>
                <UpdateIcon size={14} />
              </IconButton>
            )}
            {!settled && (ok.state === 'untouched' || ok.state === 'edited') && (
              <IconButton label={t('transcription.addedTo.addVersion')} disabled={busy} onClick={add}>
                <PlusIcon size={14} />
              </IconButton>
            )}
            <IconButton label={t('transcription.addedTo.remove')} class="hover:text-danger" disabled={busy} onClick={remove}>
              <TrashIcon size={14} />
            </IconButton>
          </span>
        )}
      </div>
      {failure && <div class="text-xs pb-1.5">{errorLine(failure)}</div>}
    </li>
  );
}

/** The section, when the transcription went somewhere. `act` runs an action
 *  once the edit on screen is written (the page's `leave`): what goes to the
 *  card is the transcription as it reads. */
export function AddedTo({ record, act, target }: { record: TranscriptionRecord; act: (go: () => void) => void; target?: string }) {
  const placements = placementsOf(appState.value, record.id).filter(p => placementFile(p));
  // The version the page was reached from, ringed in gold until the next
  // gesture, as the detection "Detected in" leads to (SessionSummary's
  // targetId): an answer to "which one was it", not a state to keep.
  const [ringed, setRinged] = useState<string | null>(target ?? null);
  useEffect(() => {
    if (!ringed) return;
    const drop = () => setRinged(null);
    document.addEventListener('pointerdown', drop, { capture: true, once: true });
    document.addEventListener('keydown', drop, { capture: true, once: true });
    return () => {
      document.removeEventListener('pointerdown', drop, { capture: true });
      document.removeEventListener('keydown', drop, { capture: true });
    };
  }, [ringed]);
  /** What the states are read from: the marks, the files' contents, the
   *  transcription's text — read again when any of them changes. */
  const basis = [
    currentAbc(record),
    ...placements.map(p => { const f = placementFile(p)!; return `${keyOf(p)}:${p.mark.sum}:${f.external?.id ?? f.data}`; }),
  ].join('\n');
  const [reads, setReads] = useState<Record<string, PlacementRead | 'error'>>({});
  useEffect(() => {
    let live = true;
    void Promise.all(placements.map(p => readPlacement(record, p).then(r => [keyOf(p), r] as const, () => [keyOf(p), 'error' as const] as const)))
      .then(rs => { if (live) setReads(Object.fromEntries(rs)); });
    return () => { live = false; };
    // eslint-disable-next-line
  }, [basis]);

  const stateOf = (p: Placement) => (reads[keyOf(p)] as PlacementRead | undefined)?.state;
  const shown = placements.filter(p => stateOf(p) !== 'gone');
  if (!shown.length) return null;
  /** Each file's latest version from the transcription (the highest `X:`,
   *  numbered past the others when added): the one a correction goes to. */
  const fileOf = (p: Placement) => `${p.cardId}:${p.index}`;
  const latest = new Map<string, number>();
  for (const p of shown) latest.set(fileOf(p), Math.max(latest.get(fileOf(p)) ?? -Infinity, p.mark.x));
  return (
    <section class="shrink-0" data-tour="transcription-added-to">
      <div class="label">{t('transcription.addedTo.title')}</div>
      <ul class="flex flex-col gap-1">
        {shown.map(p => (
          <Row key={keyOf(p)} record={record} p={p} read={reads[keyOf(p)]} act={act}
            settled={p.mark.x !== latest.get(fileOf(p))} targeted={ringed === keyOf(p)} />
        ))}
      </ul>
    </section>
  );
}
