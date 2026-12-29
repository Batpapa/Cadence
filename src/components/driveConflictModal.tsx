import { signal, computed, type Signal } from '@preact/signals';
import { useState, useMemo } from 'preact/hooks';
import type { AppState } from '../types';
import { t } from '../services/i18nService';
import { showModal, closeModalOf, confirmModal, renderModalBody, MODAL_W } from './modal';
import { ChevronDownIcon } from './icons';
import { applyExternalData, replaceState } from '../services/migration';
import { normaliseState } from '../services/stateNormalise';
import {
  markSyncedAfterApply, currentEditCount, adoptDriveVersionAsBase, setConflictPending,
  syncToCloud, manualSync, getLocalTimestamp, getDeviceId,
} from '../services/driveService';
import { applyFromDrive, appState } from '../store';
import { copyText } from '../services/fileTransfer';
import { saveSnapshot, countReviews, type SnapshotReason } from '../services/snapshotService';
import { reuploadResurrected } from '../services/attachmentStore';
import { statesEqual, diffStates, statePathDiff, briefValue, type StateDiff, type CollectionDiff, type PathDiff } from '../services/stateDiff';
import { fmtDateTime } from '../services/dateFormat';

// ── Shared Drive-state application + conflict resolution ─────────────────────
// Used by both the settings connect flow and the startup reconciliation, so a
// conflict at boot gets the exact same explicit choice as a manual reconnect.

/** ON since 2026-09-06: a divergence whose two copies hold identical content
 *  resolves itself, without a modal — see showDriveConflictModal for what that
 *  case is and why nothing can be lost by settling it.
 *
 *  It spent three days off (2026-09-03 → 09-06, the user's call) so the reports
 *  would come in rather than be resolved invisibly. They did, and they all read
 *  the same: one device, no difference, "written by this device". The one other
 *  route to that exact screen is a manual reconnect, which voids both merge
 *  bases by design — and the users confirmed they had not reconnected. So the
 *  cause is the one the screen named: our own push, committed by Drive, whose
 *  acknowledgement never came back.
 *
 *  driveSync.simulation.test.ts walks every route to this screen and every
 *  route that cannot reach it, including the two that matter for this flag:
 *  an edit made AFTER the unrecorded write leaves the copies DIFFERENT, so the
 *  user is still asked; and adopting silently keeps every local edit.
 *
 *  Flip to false to get the observation back; nothing else needs to change. */
const RESOLVE_IDENTICAL_SILENTLY = true;

/** Apply a Drive copy locally and record the new merge base. The local copy is
 *  about to be wholesale-replaced (IndexedDB included), so it is snapshotted
 *  FIRST — no sync decision is allowed to be an irreversible loss. `aside`:
 *  the state the caller has already dealt with.
 *
 *  False, and nothing applied, when the library changed while its snapshot was
 *  being written (half a second for a large one, the screen already usable):
 *  the decision to apply was taken without that change, which is in no copy.
 *  The caller decides again, and the user is asked. Until 2026-12-29 it was
 *  erased without a word, and called synced. When the user has just chosen
 *  Drive's copy, there is nothing left to ask: the change is put in a
 *  snapshot too, and Drive's copy taken. */
export async function applyDriveState(
  raw: AppState, driveTs: number, version: string, reason: SnapshotReason = 'apply-drive', aside: AppState | null = null,
): Promise<boolean> {
  // Read before anything is touched: it may be refused.
  const incoming = applyExternalData(raw as unknown as Record<string, unknown>, appState.value.id);
  for (let copied = aside; copied !== appState.value;) {
    if (copied && reason === 'apply-drive') return false;
    copied = appState.value;
    await saveSnapshot(copied.id, reason, copied);
  }
  // Nothing may be awaited between the check above and the replacement, which
  // applyFromDrive does before it returns.
  const seq = currentEditCount();
  await applyFromDrive(s => replaceState(s, incoming));
  markSyncedAfterApply(driveTs, version, seq);
  return true;
}

/** What applying this Drive copy would actually put in place — the same
 *  migration `applyDriveState` runs, on a clone so nothing here can disturb the
 *  copy the caller still holds. Comparing anything else would be unfair: a
 *  pre-migration Drive file differs from local in FORM, not in content.
 *
 *  Falls back to the raw payload if the migration chokes on it. This function
 *  only feeds a comparison and a read-only screen, so degrading is fine —
 *  whereas throwing would leave the user with no conflict screen at all, which
 *  is strictly worse than the behaviour this replaced. */
function normalisedDrive(raw: AppState): AppState {
  try {
    const state = applyExternalData(structuredClone(raw) as unknown as Record<string, unknown>, appState.value.id);
    // And normalised, as every applied state is (commitState): what an older
    // bundle wrote — a note in the old text field, an attachment with no id
    // (services/notes.ts, attachmentIds.ts) — is settled on the way in, so
    // leaving it unsettled here would show a difference that is none (the
    // review, 2026-12-15).
    normaliseState(state);
    return state;
  } catch {
    return raw;
  }
}

// ── The difference screen ────────────────────────────────────────────────────

function Row({ label, local, drive, changed }: { label: string; local: number; drive: number; changed: number }) {
  if (local === 0 && drive === 0 && changed === 0) return null;
  const cell = (n: number, emphasise: boolean) => (
    <td class={'text-right py-1 tabular-nums ' + (n === 0 ? 'text-dim' : emphasise ? 'text-primary font-semibold' : 'text-muted')}>
      {n === 0 ? '—' : n}
    </td>
  );
  return (
    <tr class="border-t border-border">
      <td class="py-1 pr-3 text-muted">{label}</td>
      {cell(local, true)}
      {cell(drive, true)}
      {cell(changed, false)}
    </tr>
  );
}

const counts = (c: CollectionDiff) => ({ local: c.onlyLocal.length, drive: c.onlyDrive.length, changed: c.changed.length });

/** Every leaf on which the two copies disagree, whatever it is.
 *
 *  The summary above answers "how much work would each choice cost", which is
 *  the right question when the categories have something to say. This answers
 *  "what actually differs", which is the only question left when they do not —
 *  and that is not a rare corner: the conflict that prompted this had identical
 *  counts on both sides and every category at zero.
 *
 *  Collapsed by default, because on a normal conflict it is noise under a
 *  summary that already explains things; one tap away, because when it matters
 *  it is the whole screen. */
function ExhaustiveDiff({ local, drive }: { local: AppState; drive: AppState }) {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState<'no' | 'yes' | 'failed'>('no');
  // Computed once, and only when asked: a full walk of two states is cheap
  // next to rendering them, but there is no reason to pay it unopened.
  const result = useMemo(() => (open ? statePathDiff(local, drive) : null), [open, local, drive]);

  const copy = () => {
    if (!result) return;
    const lines = [
      'Cadence — conflit de synchronisation',
      new Date().toISOString(),
      result.paths.length + ' difference(s)' + (result.truncated ? ' (+' + result.truncated + ' non listees)' : ''),
      '',
      ...result.paths.map(d => d.path + '  |  local: ' + briefValue(d.local, 300) + '  |  drive: ' + briefValue(d.drive, 300)),
    ];
    void copyText(lines.join(String.fromCharCode(10))).then(ok => {
      setCopied(ok ? 'yes' : 'failed');
      setTimeout(() => setCopied('no'), 2500);
    });
  };

  return (
    <div class="space-y-2 pt-1 border-t border-border">
      <button
        class="btn-ghost text-xs w-full text-left flex items-center gap-1.5 px-0"
        onClick={() => setOpen(o => !o)}
      >
        <span class={`text-dim flex transition-transform ${open ? '' : '-rotate-90'}`}><ChevronDownIcon size={12} /></span>
        {t('settings.sync.diff.exhaustive')}
      </button>

      {open && result && (
        <>
          {/* A disagreement between the total comparison and this walk would be
              a bug in one of them, and hiding it is how the original blank
              panel happened. Say it instead. */}
          {result.paths.length === 0 ? (
            <p class="text-xs text-warn leading-relaxed">{t('settings.sync.diff.exhaustiveEmpty')}</p>
          ) : (
            <>
              <div class="max-h-64 overflow-y-auto space-y-1.5 pr-1">
                {result.paths.map((d: PathDiff) => (
                  <div key={d.path} class="text-xs">
                    <div class="font-mono text-dim break-all">{d.path}</div>
                    <div class="pl-2 text-muted break-all">
                      <span class="text-dim">{t('settings.sync.conflict.local')} : </span>{briefValue(d.local)}
                    </div>
                    <div class="pl-2 text-muted break-all">
                      <span class="text-dim">{t('settings.sync.conflict.drive')} : </span>{briefValue(d.drive)}
                    </div>
                  </div>
                ))}
              </div>
              {result.truncated > 0 && (
                <p class="text-xs text-dim">{t('settings.sync.diff.exhaustiveTruncated', { count: String(result.truncated) })}</p>
              )}
              {/* The point of the whole section, for a report: the person on the
                  phone can send this rather than describe it. */}
              <button class="btn-primary text-xs w-full" onClick={copy}>
                {t(copied === 'no' ? 'settings.sync.diff.copyDetail' : copied === 'yes' ? 'common.copied' : 'common.copyFailed')}
              </button>
            </>
          )}
        </>
      )}
    </div>
  );
}

/** The settings as Settings names them. Those without a name there have theirs
 *  here; a field added to stateDiff's list and forgotten here shows as itself. */
const SETTING_LABELS: Record<string, string> = {
  name: 'settings.username', language: 'settings.language', availabilityThreshold: 'settings.availabilityThreshold',
  weightByImportance: 'settings.weightByImportance', excludeMastered: 'study.excludeMastered',
  forgettingRate: 'settings.forgettingRate', currentProfileId: 'settings.sync.diff.field.profile',
  schemaVersion: 'settings.sync.diff.field.format', rootFolderIds: 'settings.sync.diff.folders', rootDeckIds: 'settings.sync.diff.decks',
};

/** A setting's value in words; the identifiers and the JSON are for the
 *  exhaustive list below. */
function settingValue(field: string, value: unknown, state: AppState): string {
  if (value === undefined || value === null || value === '') return t('settings.sync.diff.absent');
  if (typeof value === 'boolean') return t(value ? 'settings.sync.diff.yes' : 'settings.sync.diff.no');
  if (field === 'language') return value === 'fr' ? 'Français' : 'English';
  if (field === 'currentProfileId') return state.profiles[String(value)]?.name ?? t('settings.sync.diff.absent');
  return typeof value === 'object' ? JSON.stringify(value) : String(value);
}

/** The home page's folders or decks: the same ones in another order, or not
 *  the same — a list of identifiers says neither. */
function listDifference(a: unknown, b: unknown): string {
  const sorted = (v: unknown) => JSON.stringify([...((v as string[] | undefined) ?? [])].sort());
  return t(sorted(a) === sorted(b) ? 'settings.sync.diff.otherOrder' : 'settings.sync.diff.otherList');
}

function DiffBody({ diff, driveDeviceId, identical, local, drive }: { diff: StateDiff; driveDeviceId: string | null; identical: boolean; local: AppState; drive: AppState }) {
  const sameDevice = driveDeviceId !== null && driveDeviceId === getDeviceId();
  const fmtDate = (ts: number | null) => (ts ? fmtDateTime(ts, { seconds: true }) : null);
  const moduleTotals = diff.modules.reduce(
    (a, m) => ({ local: a.local + m.onlyLocal, drive: a.drive + m.onlyDrive, changed: a.changed + m.changed }),
    { local: 0, drive: 0, changed: 0 },
  );

  return (
    <div class="space-y-4">
      <p class="text-sm text-muted leading-relaxed">
        {identical
          ? t('settings.sync.diff.verdictIdentical')
          : diff.oneSided
            ? t(diff.oneSided === 'local' ? 'settings.sync.diff.verdictOnlyLocal' : 'settings.sync.diff.verdictOnlyDrive')
            : t('settings.sync.diff.verdictBoth')}
      </p>

      {/* The strongest diagnostic on this screen: a Drive copy written by THIS
          device means the divergence is almost certainly our own earlier push
          whose acknowledgement was lost, not a second writer. */}
      {sameDevice && (
        <p class="text-xs text-dim leading-relaxed border-l-2 border-border pl-3">
          {t('settings.sync.diff.sameDeviceHint')}
        </p>
      )}

      <div class="overflow-x-auto">
        <table class="w-full text-xs">
          <thead>
            <tr class="text-dim">
              <th class="text-left font-medium pb-1" />
              <th class="text-right font-medium pb-1 pl-3">{t('settings.sync.conflict.local')}</th>
              <th class="text-right font-medium pb-1 pl-3">{t('settings.sync.conflict.drive')}</th>
              <th class="text-right font-medium pb-1 pl-3">{t('settings.sync.diff.changed')}</th>
            </tr>
          </thead>
          <tbody>
            <Row label={t('settings.sync.diff.reviews')} local={diff.reviews.onlyLocal} drive={diff.reviews.onlyDrive} changed={0} />
            <Row label={t('settings.sync.diff.cards')} {...counts(diff.cards)} />
            <Row label={t('settings.sync.diff.decks')} {...counts(diff.decks)} />
            <Row label={t('settings.sync.diff.folders')} {...counts(diff.folders)} />
            <Row label={t('settings.sync.diff.profiles')} {...counts(diff.profiles)} />
            <Row label={t('settings.sync.diff.modules')} {...moduleTotals} />
          </tbody>
        </table>
      </div>

      {(diff.reviews.latestOnlyLocal || diff.reviews.latestOnlyDrive) && (
        <div class="text-xs text-dim space-y-0.5">
          {diff.reviews.latestOnlyLocal && (
            <div>{t('settings.sync.diff.latestLocal', { date: fmtDate(diff.reviews.latestOnlyLocal)! })}</div>
          )}
          {diff.reviews.latestOnlyDrive && (
            <div>{t('settings.sync.diff.latestDrive', { date: fmtDate(diff.reviews.latestOnlyDrive)! })}</div>
          )}
        </div>
      )}

      {diff.settings.length > 0 && (
        <div class="space-y-1">
          <div class="text-xs font-semibold text-primary">{t('settings.sync.diff.settings')}</div>
          {diff.settings.map(s => (
            <div key={s.field} class="text-xs text-muted">
              <span class="text-dim">{SETTING_LABELS[s.field] ? t(SETTING_LABELS[s.field]!) : s.field}{' : '}</span>
              {s.field === 'rootFolderIds' || s.field === 'rootDeckIds'
                ? listDifference(s.local, s.drive)
                : t('settings.sync.diff.settingValues', { local: settingValue(s.field, s.local, local), drive: settingValue(s.field, s.drive, drive) })}
            </div>
          ))}
        </div>
      )}

      {/* The categories found nothing, so the summary above is empty. Say why,
          and let the exhaustive list below answer it — that combination is what
          the panel was missing when it simply shrugged. */}
      {diff.summarised && !identical && (
        <p class="text-xs text-dim leading-relaxed">{t('settings.sync.diff.outsideCategories')}</p>
      )}

      {!identical && <ExhaustiveDiff local={local} drive={drive} />}
    </div>
  );
}

function showDiffModal(diff: StateDiff, driveDeviceId: string | null, identical: boolean, local: AppState, drive: AppState): void {
  const { el, cleanup } = renderModalBody(<DiffBody diff={diff} driveDeviceId={driveDeviceId} identical={identical} local={local} drive={drive} />);
  showModal(
    t('settings.sync.diff.title'), el,
    // No footer button: the ✕, Escape and click-outside are the way out, and
    // all three run cleanup through onDismiss below.
    [],
    { maxWidth: MODAL_W.m, onDismiss: cleanup },
  );
}

// ── The choice ───────────────────────────────────────────────────────────────

type Side = 'local' | 'drive';

/** One side of the choice, as a selectable card: which copy, how much is in it,
 *  when it was last touched, and what picking it costs the other side. */
function SideCard({ side, state, ts, choice, deviceNote }: {
  side: Side; state: AppState; ts: number; choice: Signal<Side | null>; deviceNote?: string;
}) {
  const selected = choice.value === side;
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      onClick={() => { choice.value = side; }}
      class={'w-full text-left rounded-lg border px-3 py-2.5 cursor-pointer transition-colors '
        + (selected ? 'border-accent bg-accent/10' : 'border-border bg-bg hover:border-accent/60')}
    >
      <div class="flex items-center gap-2">
        {/* Drawn rather than a checkbox glyph so the whole card reads as one
            control; aria-checked above is what actually announces the state. */}
        <span
          class={'w-3.5 h-3.5 rounded-full border shrink-0 flex items-center justify-center '
            + (selected ? 'border-accent' : 'border-border')}
          aria-hidden="true"
        >
          {selected && <span class="w-1.5 h-1.5 rounded-full bg-accent" />}
        </span>
        <span class={'text-xs font-semibold ' + (selected ? 'text-accent' : 'text-primary')}>
          {t(side === 'local' ? 'settings.sync.conflict.local' : 'settings.sync.conflict.drive')}
        </span>
      </div>
      <div class="text-xs text-muted mt-1 ml-[22px]">
        {t('settings.sync.conflict.stats', {
          cards: Object.keys(state.cards ?? {}).length,
          reviews: countReviews(state),
        })}
      </div>
      <div class="text-xs text-dim mt-0.5 ml-[22px]">
        {ts > 0
          ? t('settings.sync.conflict.lastModified', { date: fmtDateTime(ts, { seconds: true }) })
          : t('settings.sync.conflict.lastModifiedUnknown')}
      </div>
      {deviceNote && <div class="text-xs text-dim mt-0.5 ml-[22px]">{deviceNote}</div>}
      <div class="text-xs text-dim mt-1 ml-[22px] italic">
        {t(side === 'local' ? 'settings.sync.conflict.localOverwrites' : 'settings.sync.conflict.driveOverwrites')}
      </div>
    </button>
  );
}

function ConflictBody({ drive, driveTs, choice, driveDeviceId, identical }: {
  drive: AppState; driveTs: number; choice: Signal<Side | null>; driveDeviceId: string | null; identical: boolean;
}) {
  const deviceNote = driveDeviceId === null
    ? t('settings.sync.conflict.deviceUnknown')
    : driveDeviceId === getDeviceId()
      ? t('settings.sync.conflict.deviceSame')
      : t('settings.sync.conflict.deviceOther');
  return (
    <div class="space-y-3">
      <p class="text-sm text-muted leading-relaxed">{t('settings.sync.conflict.message')}</p>
      {/* The bookkeeping says "both moved" while the contents match — the case
          RESOLVE_IDENTICAL_SILENTLY exists for. Saying so turns a worrying
          choice into a harmless one. */}
      {identical && (
        <p class="text-xs text-primary leading-relaxed border-l-2 border-accent pl-3">
          {t('settings.sync.conflict.identicalNote')}
        </p>
      )}
      <div class="space-y-2" role="radiogroup" aria-label={t('settings.sync.conflict.title')}>
        <SideCard side="local" state={appState.value} ts={getLocalTimestamp()} choice={choice} />
        <SideCard side="drive" state={drive} ts={driveTs} choice={choice} deviceNote={deviceNote} />
      </div>
      <p class="text-xs text-dim leading-relaxed">{t('settings.sync.conflict.snapshotNote')}</p>
    </div>
  );
}

/** The side kept may include files the discarded one had deleted from Drive
 *  along with their attachment or their recording: back out of the trash.
 *  Best-effort, in the background; the attachments' backlog retries. */
function bringBackFiles(discarded: AppState): void {
  void reuploadResurrected(discarded).catch(() => {});
  // Loaded on demand: the session module stays out of the main bundle.
  void import('../session/db')
    .then(({ untrashResurrectedAudio }) => untrashResurrectedAudio(discarded))
    .catch(() => {});
  void import('../transcription/audioSync')
    .then(({ transcriptionAudio }) => transcriptionAudio.untrashResurrected(discarded))
    .catch(() => {});
}

/** Resolve a Drive divergence — asking the user only if there is something to
 *  ask.
 *
 *  IDENTICAL COPIES ARE NOT A CONFLICT (2026-09-02). The bookkeeping can say
 *  "both sides moved" while the two files hold exactly the same thing: a push
 *  that reached Drive but whose acknowledgement never came back (tab killed,
 *  network dropped, PWA suspended mid-request) leaves Drive holding our own
 *  content under a version we never recorded, and the local edit counter still
 *  reads unsynced. `decideReconcile` cannot tell that apart from a second
 *  writer — it only sees counters — so the content itself is asked here, and
 *  when it matches there is nothing to arbitrate: adopt Drive's version as the
 *  new base and move on. Users on a SINGLE device were being handed this modal
 *  regularly, over two copies that were the same.
 *
 *  The check lives here rather than at either call site so the invariant holds
 *  for every caller, now and later, and it uses `statesEqual` (a total deep
 *  comparison) rather than the readable diff — a summary that missed a field
 *  would silently discard it.
 *
 *  Otherwise: non-dismissable BY DESIGN, and it has to stay that way. There is
 *  no sane default — one of the two copies is about to be overwritten either
 *  way — so an escape hatch would just mean answering later with less context
 *  while every flush path stays frozen. `showModal(..., dismissable: false)`
 *  removes the ✕, the Escape handler and the click-outside, and the single
 *  action is disabled until a side is chosen. While it is open,
 *  setConflictPending(true) freezes every flush path — a background push used
 *  to be able to answer in the user's place. */
export function showDriveConflictModal(
  remote: AppState, driveTs: number, version: string, driveDeviceId: string | null = null,
): void {
  const drive = normalisedDrive(remote);

  const identical = statesEqual(appState.value, drive);
  if (identical) {
    console.info('[drive] divergence sans différence de contenu'
      + (driveDeviceId === getDeviceId() ? ' — copie Drive écrite par cet appareil' : '')
      + (RESOLVE_IDENTICAL_SILENTLY ? ' — résolue sans intervention' : ' — modale affichée (résolution silencieuse désactivée)'));
    if (RESOLVE_IDENTICAL_SILENTLY) {
      // Nothing is applied: the two copies already hold the same thing, so only
      // the bookkeeping is behind. Recording the sync point adopts Drive's
      // version as the new base, which is what stops this recurring on every
      // boot, and settles the cloud indicator.
      markSyncedAfterApply(driveTs, version);
      return;
    }
  }

  setConflictPending(true);

  const choice = signal<Side | null>(null);
  const { el, cleanup } = renderModalBody(
    <ConflictBody drive={drive} driveTs={driveTs} choice={choice} driveDeviceId={driveDeviceId} identical={identical} />,
  );

  // The side being discarded is stashed while the dialog, which promises it, is
  // still there: a device with no room for it is where that promise would be
  // false, and the choice can then still be made the other way.
  let settingAside = false;
  const resolve = async () => {
    const picked = choice.value;
    if (!picked || settingAside) return; // no choice: unreachable — the button is disabled until then
    settingAside = true;
    const here = appState.value;
    const kept = picked === 'local'
      ? await saveSnapshot(here.id, 'conflict-keep-local', remote)
      : await saveSnapshot(here.id, 'conflict-use-drive', here);
    settingAside = false;
    if (kept) return settle(picked, here);
    confirmModal(t('settings.sync.conflict.title'), t('settings.sync.conflict.noSnapshot'), t('common.confirm'), () => { void settle(picked, here); });
  };

  const settle = async (picked: Side, aside: AppState) => {
    setConflictPending(false);
    closeModalOf(el);
    // renderModalBody's tree is ours to tear down: the shell only detaches the
    // node it was handed, and onDismiss never fires on a modal that cannot be
    // dismissed.
    cleanup();

    if (picked === 'local') {
      // The user arbitrated over exactly the version they were shown: adopt it
      // as base so the push's precondition passes over it — a THIRD write
      // landing meanwhile still fails it and re-asks.
      adoptDriveVersionAsBase(version, driveTs);
      // Local wins: push it to Drive now, which also re-establishes the base.
      syncToCloud(appState.value);
      void manualSync();
      bringBackFiles(remote);
    } else {
      const discarded = appState.value;
      // Also discards any buffered upload and settles the status (green) —
      // see markSyncedAfterApply. Applies the ORIGINAL payload, not the
      // normalised copy, so this path stays exactly what it has always been.
      await applyDriveState(remote, driveTs, version, 'conflict-use-drive', aside);
      // What was deleted on this device is back, and its files had already
      // gone to the trash — for the recordings, perhaps the last copy.
      bringBackFiles(discarded);
    }
  };

  showModal(t('settings.sync.conflict.title'), el, [
    {
      label: t('settings.sync.conflict.seeDifferences'),
      align: 'start',
      onClick: () => showDiffModal(diffStates(appState.value, drive), driveDeviceId, identical, appState.value, drive),
    },
    {
      label: t('common.confirm'),
      primary: true,
      disabled: computed(() => choice.value === null),
      onClick: resolve,
    },
  ], { dismissable: false });
}
