import { signal, computed, type Signal } from '@preact/signals';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { render, Fragment } from 'preact';
import type { ComponentChildren, JSX } from 'preact';
import type { AppContext, IncipitDisplay } from '../types';
import { generateId } from '../utils';
import { emptyState } from '../services/migration';
import { ownFormatAccept } from '../services/device';
import { deleteLocalSessionData, localSessionAudioStats, freeableSessionAudio, freeSyncedSessionAudio } from '../session/db';
import { deleteLocalAttachmentData, localAttachmentBytes } from '../services/attachmentDb';
import { deleteLocalTranscriptionData, localTranscriptionAudioStats } from '../transcription/audioDb';
import { transcriptionAudio } from '../transcription/audioSync';
import { TrashIcon, ResetIcon, ExpandIcon, CollapseIcon, CrossIcon, PlusIcon, MinusIcon, UploadIcon, ImportTrayIcon, studyIconSvg } from './icons';
import { IconButton, Switch, ExplainButton, ExplainText } from './ui';
import { initialsOf } from './initials';
import { workUnderWay } from '../session/sessionStore';
import { capturing } from '../services/audioSession';
import { confirmModal, closeModal, closeModalOf, closeAllModals, showModal, renderModalBody, alertModal, useBackdropClose, useDialogFrame, MODAL_BACKDROP, MODAL_TITLE_CLASS, MODAL_W } from './modal';
import { getZoom, zoomIn, zoomOut, canZoomIn, canZoomOut, modalMaxH, modalMaxW, zoomWorks } from '../services/zoomService';
import { playbackVolumePercent, setPlaybackVolumePercent, DEFAULT_VOLUME_PERCENT } from '../services/playbackVolume';
import { getTheme, setTheme, type Theme } from '../services/themeService';
import { updateUser, ensureCurrentUser, ensureCurrentProfile, navLabels } from '../services/userService';
import { replaceState } from '../services/migration';
import { exportBackup, exportSnapshotBackup } from '../services/importExport';
import { exportFullBackup, fullBackupSize, checkBackup, BackupTooLarge, MAX_FULL_BACKUP_BYTES } from '../services/fullBackup';
import { importBackup } from './restoreBackup';
import { orphanRecordings, downloadOrphans, deleteOrphans, type OrphanRecording } from '../services/orphanRecordings';
import {
  uploadPendingAttachments, externalAttachmentBytes, attachmentBacklog, refreshAttachmentBacklog,
  conversionPlan, applyConversion, freeableAttachments, freeUploadedAttachments, sweepLocalAttachments,
  purgeCondemnedFiles, DEFAULT_THRESHOLD_KB, type ConversionPlan,
} from '../services/attachmentStore';
import { askIncompleteExport } from './incompleteExportModal';
import { findDriveOrphans, trashDriveOrphans, driveStorageUsage, OrphanScanUnavailable, type DriveOrphan } from '../services/driveOrphans';
import { listSnapshots, getSnapshotState, deleteSnapshot, type SnapshotMeta } from '../services/snapshotService';
import { t, setLanguage } from '../services/i18nService';
import { NewerVersionError, updateHeld } from '../services/updateRequired';
import { initDriveClient, isDriveFeatureEnabled, isDriveConnected, getDriveStatus, onStatusChange, connectDrive, disconnectDrive, clearDriveOwner, syncToCloud, manualSync, isLikelyInAppBrowser, hasUnpushedChanges, isConflictPending, lastDriveSyncError, driveLayoutNotice, type DriveStatus } from '../services/driveService';
import { chooseDriveData } from './driveChoice';
import { CONTACT_EMAIL } from '../config';
import { isDriveAuthFailure } from '../services/driveAuthFailure';
import { applyDriveState, showDriveConflictModal } from './driveConflictModal';
import { connectFailureMessage } from './driveFailure';
import { syncFromClick } from './syncFromClick';
import { describeFailure, isOffline, networkCause, NetworkFailure } from '../services/networkRequest';
import type { Lang } from '../services/i18nService';
import { appState, getContext, settleLocalSaves } from '../store';
import { confirmLosingChanges } from './leaveSafely';
import { CustomSelect } from './customSelect';
import { clearLastUserId } from '../db';
import { removeUserData } from '../services/userRemoval';
import { defaultTuneRepeat, MAX_REPEAT, addTunesetAbcOnConvert } from '../services/abcService';
import { setsMatchTuneTags } from '../services/cardRefService';
import { EXTENSIONS, extensionEnabled, extensionOption, extensionSwitch, type Extension } from '../services/extensions';
import { refreshStorageEstimate, storageUsage } from '../services/storageService';
import { formatBytes } from '../utils';
import { registerOverlay } from './overlayStack';
import { fmtDateTime, dateFormatOf, DATE_FORMATS, type DateFormat } from '../services/dateFormat';
import { PRESSABLE } from './pressable';
import { NO_AUTOFILL } from './noAutofill';

// ── Profiles ──────────────────────────────────────────────────────────────────

function ProfileRow({ ctx, pid, name, canDelete }: { ctx: AppContext; pid: string; name: string; canDelete: boolean }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(name);
  const inputRef = useRef<HTMLInputElement>(null);
  // As in AddProfileRow: the blur of the unmounting field must not act a
  // second time — nor save what Escape just cancelled.
  const settled = useRef(false);

  useEffect(() => { if (editing) { settled.current = false; inputRef.current?.focus(); inputRef.current?.select(); } }, [editing]);

  const commit = () => {
    if (settled.current) return;
    settled.current = true;
    const val = draft.trim();
    if (val && val !== name) void ctx.mutate(s => { s.profiles[pid]!.name = val; });
    setEditing(false);
  };

  return (
    <div class="flex items-center gap-3 px-3 py-2.5 rounded-lg border border-border bg-bg hover:border-muted transition-colors">
      <div class="w-6 h-6 rounded-md flex items-center justify-center shrink-0" style="background:rgb(var(--color-accent-ch) / 0.18)">
        <span class="text-2xs font-mono font-bold text-accent">{initialsOf(name)}</span>
      </div>
      {editing ? (
        <input
          autocomplete={NO_AUTOFILL}
          ref={inputRef}
          type="text"
          value={draft}
          aria-label={t('settings.profiles.nameLabel')}
          class="text-sm bg-transparent border-b border-accent outline-none flex-1 min-w-0"
          onInput={(e) => setDraft((e.target as HTMLInputElement).value)}
          onBlur={commit}
          onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); commit(); } if (e.key === 'Escape') { e.stopPropagation(); settled.current = true; setEditing(false); } }}
        />
      ) : (
        <span
          class="text-sm flex-1 truncate cursor-text text-primary"
          title={t('common.clickToRename')}
          {...PRESSABLE}
          onClick={() => { setDraft(name); setEditing(true); }}
        >
          {name}
        </span>
      )}
      {canDelete && (
        <IconButton
          class="shrink-0 hover:text-danger"
          data-tour={`profile-delete-${pid}`}
          label={t('settings.profiles.delete.title')}
          onClick={() => confirmModal(t('settings.profiles.delete.title'), t('settings.profiles.delete.message', { name }), t('common.delete'), () => {
            void ctx.mutate(s => {
              s.profileIds = (s.profileIds ?? []).filter(id => id !== pid);
              if (s.currentProfileId === pid) s.currentProfileId = s.profileIds[0] ?? '';
              for (const key of Object.keys(s.cardWorks)) { if (key.startsWith(`${pid}:`)) delete s.cardWorks[key]; }
              delete s.profiles[pid];
            });
          })}
        >
          <TrashIcon size={14} />
        </IconButton>
      )}
    </div>
  );
}

function AddProfileRow({ ctx }: { ctx: AppContext }) {
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  // Enter commits and unmounts the field, and the unmount blurs it: without
  // this, the blur committed the same name again — two profiles from one
  // Enter (found 2026-10-27 through the profiles walkthrough).
  const settled = useRef(false);

  useEffect(() => { if (adding) { settled.current = false; inputRef.current?.focus(); } }, [adding]);

  const commit = () => {
    if (settled.current) return;
    settled.current = true;
    const trimmed = name.trim();
    setName('');
    setAdding(false);
    if (!trimmed) return;
    const pid = generateId();
    void ctx.mutate(s => {
      s.profiles[pid] = { id: pid, name: trimmed };
      if (!s.profileIds) s.profileIds = [];
      s.profileIds.push(pid);
    });
  };

  if (!adding) {
    return (
      <button
        class="w-full flex items-center gap-3 px-3 py-2.5 rounded-lg border border-dashed border-border bg-transparent text-dim hover:border-muted hover:text-primary transition-colors cursor-pointer"
        onClick={() => setAdding(true)}
      >
        <div class="w-6 h-6 rounded-md flex items-center justify-center shrink-0 bg-border"><PlusIcon size={14} /></div>
        <span class="text-sm flex-1 text-left">{t('settings.profiles.new')}</span>
      </button>
    );
  }

  return (
    <div class="flex items-center gap-3 px-3 py-2.5 rounded-lg border border-accent bg-bg">
      <div class="w-6 h-6 rounded-md flex items-center justify-center shrink-0 text-dim bg-border">
        <PlusIcon size={14} />
      </div>
      <input
        autocomplete={NO_AUTOFILL}
        ref={inputRef}
        type="text"
        placeholder={t('settings.profiles.nameLabel')}
        class="flex-1 min-w-0 bg-transparent border-none outline-none text-sm text-primary placeholder-dim"
        value={name}
        onInput={(e) => setName((e.target as HTMLInputElement).value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') { e.preventDefault(); commit(); }
          // Settled too: the blur that follows must not create what Escape
          // just dropped.
          if (e.key === 'Escape') { e.stopPropagation(); settled.current = true; setName(''); setAdding(false); }
        }}
      />
    </div>
  );
}

function ProfileModalBody({ ctx }: { ctx: AppContext }) {
  const user = appState.value;
  const canDelete = (user.profileIds?.length ?? 0) > 1;

  return (
    <div class="space-y-1">
      {(user.profileIds ?? []).map(pid => {
        const profile = user.profiles[pid];
        if (!profile) return null;
        return <ProfileRow key={pid} ctx={ctx} pid={pid} name={profile.name} canDelete={canDelete} />;
      })}
      <div class="mt-2" data-tour="profile-add">
        <AddProfileRow ctx={ctx} />
      </div>
    </div>
  );
}

export function showProfileModal(ctx: AppContext): void {
  const { el, cleanup } = renderModalBody(<ProfileModalBody ctx={ctx} />);
  showModal(t('settings.profiles.modalTitle'), el, [], { maxWidth: MODAL_W.m, onDismiss: cleanup });
}

// ── Settings ──────────────────────────────────────────────────────────────────

export type SectionId = 'study' | 'user' | 'storage' | 'display' | 'extensions' | 'misc';

const SECTION_ICONS: Record<SectionId, string> = {
  study: studyIconSvg(16),
  user: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>`,
  storage: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M21 12c0 1.66-4 3-9 3s-9-1.34-9-3"/><path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5"/></svg>`,
  display: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg>`,
  extensions: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M10 3.5a2 2 0 1 1 4 0V5h4a1 1 0 0 1 1 1v4h-1.5a2 2 0 1 0 0 4H19v4a1 1 0 0 1-1 1h-4v-1.5a2 2 0 1 0-4 0V19H6a1 1 0 0 1-1-1v-4h1.5a2 2 0 1 0 0-4H5V6a1 1 0 0 1 1-1h4z"/></svg>`,
  misc: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/><line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/><line x1="1" y1="14" x2="7" y2="14"/><line x1="9" y1="8" x2="15" y2="8"/><line x1="17" y1="16" x2="23" y2="16"/></svg>`,
};


/** One setting per row: label on the left, control on the right. An explanation
 *  is opt-in — a `?` pinned to the end of the label toggles it open below the
 *  row, instead of every setting carrying a permanent paragraph, which turned
 *  this screen into a wall of small grey text. Only rows that actually pass a
 *  `hint` get the button. */
function Row({ label, hint, stacked, children }: {
  label: string; hint?: string | null; stacked?: boolean; children: ComponentChildren;
}) {
  const [hintOpen, setHintOpen] = useState(false);
  return (
    // A group named by its label: said before whatever control it holds, a
    // switch or a select, which has no name of its own.
    <div class="py-2" role="group" aria-label={label}>
      <div class="flex items-center justify-between gap-4">
        <div class="flex items-center gap-1.5 min-w-0">
          <span class="text-sm text-primary">{label}</span>
          {hint && <ExplainButton open={hintOpen} onToggle={() => setHintOpen(o => !o)} />}
        </div>
        {!stacked && <div class="flex items-center gap-2 shrink-0">{children}</div>}
      </div>
      {/* `stacked`: the control is too wide to share the label's line (the
          forgetting-rate slider) — give it the full width underneath instead
          of squeezing it into a fixed-width column. */}
      {stacked && <div class="mt-1.5">{children}</div>}
      {hint && hintOpen && <ExplainText class="mt-2">{hint}</ExplainText>}
    </div>
  );
}

function Sep() {
  return <hr class="border-border" />;
}

/** The trigger of every select in this dialog: the look of `.input`, on the
 *  page's background like the number fields beside it. One string, not four
 *  copies (UI charter, 2026-11-11); each caller adds its own width. */
const SELECT_TRIGGER = 'flex items-center gap-2 text-sm bg-bg border border-border rounded px-3 py-1.5 text-primary cursor-pointer hover:border-accent';

/** Every number field of the dialog at one height. */
const NUMBER_INPUT = 'input px-2 py-1 text-right font-mono text-sm';

// ── Study section ─────────────────────────────────────────────────────────────

/** How long the forgetting-rate slider stays still before its value is saved. */
const LAMBDA_REST_MS = 400;

function StudySection({ ctx }: { ctx: AppContext }) {
  const user = appState.value;
  const saveField = (patch: Parameters<typeof updateUser>[1]) => ctx.mutate(s => updateUser(s, patch));

  const [threshDraft, setThreshDraft] = useState(String(Math.round(user.availabilityThreshold * 100)));
  useEffect(() => { setThreshDraft(String(Math.round(user.availabilityThreshold * 100))); }, [user.availabilityThreshold]);

  const commitThresh = () => {
    // Left as it was: nothing to write, and no rounding of a finer value.
    if (threshDraft === String(Math.round(user.availabilityThreshold * 100))) return;
    const pct = parseFloat(threshDraft);
    if (!isNaN(pct) && pct >= 0 && pct <= 100) void saveField({ availabilityThreshold: pct / 100 });
    else setThreshDraft(String(Math.round(user.availabilityThreshold * 100)));
  };

  const currentLambda = user.forgettingRate ?? 1;
  const [lambdaDraft, setLambdaDraft] = useState(currentLambda);
  useEffect(() => { setLambdaDraft(currentLambda); }, [currentLambda]);

  // Written once the slider rests, not at each step it goes through: a write
  // is the whole library saved, then sent to Drive. Leaving the section writes
  // what is still waiting.
  const waiting = useRef<{ rate: number; timer: number } | null>(null);
  const writeLambda = () => {
    const w = waiting.current;
    if (!w) return;
    clearTimeout(w.timer);
    waiting.current = null;
    if (w.rate !== (appState.value.forgettingRate ?? 1)) void ctx.mutate(s => { s.forgettingRate = w.rate; });
  };
  useEffect(() => writeLambda, []);

  const setLambda = (v: number) => {
    const rate = Math.round(v * 100) / 100;
    setLambdaDraft(rate);
    if (waiting.current) clearTimeout(waiting.current.timer);
    waiting.current = { rate, timer: window.setTimeout(writeLambda, LAMBDA_REST_MS) };
  };

  return (
    <>
      <div data-tour="settings-threshold">
      <Row label={t('settings.availabilityThreshold')} hint={t('settings.availabilityThresholdHint')}>
        <input
          type="number" min="0" max="100" step="1"
          class={`${NUMBER_INPUT} w-12`}
          aria-label={t('settings.availabilityThreshold')}
          value={threshDraft}
          onInput={(e) => setThreshDraft((e.target as HTMLInputElement).value)}
          onBlur={commitThresh}
          onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }}
        />
      </Row>
      </div>
      <Sep />

      <div data-tour="settings-forgetting">
      <Row label={t('settings.forgettingRate')} hint={t('settings.forgettingRateHint')} stacked>
        <div class="flex items-center gap-2 w-full">
          <span class="text-sm font-mono w-10 text-right tabular-nums shrink-0">×{lambdaDraft.toFixed(2)}</span>
          <input
            type="range" min="0.3" max="3" step="0.05"
            class="flex-1 accent-accent cursor-pointer"
            aria-label={t('settings.forgettingRate')}
            value={lambdaDraft}
            onInput={(e) => setLambda(parseFloat((e.target as HTMLInputElement).value))}
          />
          <IconButton label={t('settings.forgettingRate.reset')} onClick={() => setLambda(1)}>
            <ResetIcon size={14} />
          </IconButton>
        </div>
      </Row>
      </div>
      <Sep />
    </>
  );
}

// ── User section ──────────────────────────────────────────────────────────────

function DriveRow() {
  const [status, setStatus] = useState<DriveStatus>(getDriveStatus);
  // Re-read after subscribing — see header.tsx: a status change between first
  // render and this effect would otherwise never reach the component.
  useEffect(() => { setStatus(getDriveStatus()); return onStatusChange(setStatus); }, []);
  // Google's sign-in script, loaded as soon as this row shows rather than by
  // the press on "Connect": the sign-in window has to open within the press,
  // and Safari only allows that for about a second after it — less than the
  // script can take to arrive. Same as the welcome screen (userSelector.tsx).
  useEffect(() => { void initDriveClient().catch(() => { /* retried by the press itself */ }); }, []);
  const backlog = attachmentBacklog.value;
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState('');
  useEffect(() => { void refreshAttachmentBacklog(); }, []);
  // The backlog line's colour reads the network (gold offline): redrawn when
  // it drops or comes back, as the header's cloud is.
  const [, redrawOnNetwork] = useState(0);
  useEffect(() => {
    const again = () => redrawOnNetwork(n => n + 1);
    window.addEventListener('online', again);
    window.addEventListener('offline', again);
    return () => { window.removeEventListener('online', again); window.removeEventListener('offline', again); };
  }, []);

  const handleConnect = async (chosen?: string) => {
    try {
      const result = await connectDrive(chosen);
      if (result.action === 'apply') {
        if (!(await applyDriveState(result.state, result.driveTs, result.version))) {
          showDriveConflictModal(result.state, result.driveTs, result.version, result.driveDeviceId);
        }
      } else if (result.action === 'conflict') {
        showDriveConflictModal(result.state, result.driveTs, result.version, result.driveDeviceId);
      } else if (result.action === 'none') {
        syncToCloud(getContext().user);
        void manualSync();
      } else if (result.action === 'identity_on_device') {
        // These data are already another user of this device: refused, with
        // no way to insist (the user's rule, 2026-12-06) — two local users on
        // one file overwrite each other.
        alertModal(t('settings.sync.onDevice.title'), t('settings.sync.onDevice.message', { name: result.name || '?' }));
      } else if (result.action === 'choose') {
        const fileId = await chooseDriveData(result.candidates);
        if (fileId) await handleConnect(fileId);
      } else if (result.action === 'wrong_account') {
        const body = document.createElement('p');
        body.className = 'text-sm text-muted leading-relaxed';
        body.textContent = t('settings.sync.wrongAccount.message', { existing: result.existingEmail || '?', new: result.newEmail || '?' });
        showModal(t('settings.sync.wrongAccount.title'), body, [
          { label: t('common.cancel'), onClick: closeModal },
          {
            label: t('settings.sync.wrongAccount.switchAnyway'), danger: true, onClick: async () => {
              closeModal();
              clearDriveOwner();
              await handleConnect();
            },
          },
        ], { dismissable: false });
      }
    } catch (e) {
      // Said every time (2026-12-06): a first connect that fails binds
      // nothing and leaves the row on « Connecter », so the row alone cannot
      // tell a failure from nothing having happened. Cancelling Google's
      // window is the one silence. The press asked: a dialog is fine.
      const message = connectFailureMessage(e);
      if (message === null) return;
      // The chat-browser title only over the chat-browser explanation: not
      // over Drive or the network having answered.
      alertModal(t(message === t('settings.sync.inAppBrowserError') ? 'settings.sync.inAppBrowserTitle' : 'settings.sync.connectFailed.title'), message);
    }
  };

  // `dot`: the status as a small disc in its colour, where the line used to
  // start with a ● ○ ✕ glyph (UI charter, 2026-11-11).
  const STATUS_UI: Record<DriveStatus, { text: string; cls: string; dot?: string; btnText: string; btnCls: string; btnDisabled: boolean; onClick?: () => void; also?: { text: string; onClick: () => void } }> = {
    disconnected: { text: '', cls: 'text-xs', btnText: t('settings.sync.connect'), btnCls: 'btn-primary text-xs shrink-0', btnDisabled: false, onClick: () => { void handleConnect(); } },
    connecting:   { text: t('settings.sync.connecting'), cls: 'text-xs text-muted', btnText: '', btnCls: 'btn-ghost text-xs shrink-0', btnDisabled: true },
    connected:    { text: t('settings.sync.connected'), cls: 'text-xs text-success', dot: 'bg-success', btnText: t('settings.sync.disconnect'), btnCls: 'btn-ghost text-xs shrink-0', btnDisabled: false, onClick: () => disconnectDrive() },
    // Original vanilla version's switch had no case at all for 'pending'
    // (a real, reachable status — see driveService.ts) — left whatever was
    // on screen before stale forever. A declarative re-render can't replicate
    // "leave the DOM untouched", so this treats it the same as 'syncing'
    // (closest existing state: a transitional, disabled, no-action moment)
    // rather than inventing new user-facing copy.
    pending:      { text: t('settings.sync.syncing'), cls: 'text-xs text-muted', dot: 'bg-dim', btnText: '', btnCls: 'btn-ghost text-xs shrink-0', btnDisabled: true },
    syncing:      { text: t('settings.sync.syncing'), cls: 'text-xs text-muted', dot: 'bg-dim', btnText: '', btnCls: 'btn-ghost text-xs shrink-0', btnDisabled: true },
    // Red: the cloud's own press (2026-12-06), not a reconnect — a whole new
    // connect wiped the merge base and ended a token that only needed a click
    // on the conflict modal (the reviewer). Disconnecting stays beside it: the
    // way to a fresh connect, chosen, when Drive's side is truly broken.
    error:        { text: t('settings.sync.error'), cls: 'text-xs text-danger', dot: 'bg-danger', btnText: t('settings.sync.syncNow'), btnCls: 'btn-ghost text-xs shrink-0', btnDisabled: false, onClick: () => { void syncFromClick(); },
                    also: { text: t('settings.sync.disconnect'), onClick: () => disconnectDrive() } },
  };
  const ui = STATUS_UI[status];

  return (
    <>
      <Sep />
      <div data-tour="settings-drive">
      <Row label="Google Drive">
        <div class="flex items-center gap-2">
          <span class={`inline-flex items-center gap-1.5 ${ui.cls}`}>
            {ui.dot && <span class={`w-1.5 h-1.5 rounded-full shrink-0 ${ui.dot}`} aria-hidden="true" />}
            {ui.text}
          </span>
          <button class={ui.btnCls} disabled={ui.btnDisabled} onClick={ui.onClick}>{ui.btnText}</button>
          {ui.also && <button class="btn-ghost text-xs shrink-0" onClick={ui.also.onClick}>{ui.also.text}</button>}
        </div>
      </Row>
      </div>
      {/* Proactive: don't wait for a connect attempt that may just hang on
         a blank screen inside an in-app browser (WhatsApp, Instagram…) —
         Cadence links commonly circulate that way. */}
      {status !== 'connected' && isLikelyInAppBrowser() && (
        <p class="text-xs text-warn leading-relaxed -mt-1 mb-1">{t('settings.sync.inAppBrowserWarning')}</p>
      )}
      {/* Grey, here and nowhere else: Cadence is meant to work without Drive,
          and someone who chose that should not be nagged about it. But the
          risk is real — Android wiped a tester's whole library on a nearly
          full phone, with no warning (2026-10-25) — so it is said once, where
          the choice is made. */}
      {status === 'disconnected' && (
        <p class="text-xs text-muted leading-relaxed -mt-1 mb-1">{t('settings.sync.localOnlyNote')}</p>
      )}
      {/* What the layout check found for a person to know (driveService's
          checkDriveLayout): nothing is lost either way, the sync goes on. */}
      {status !== 'disconnected' && driveLayoutNotice.value && (
        <p class="text-xs text-warn leading-relaxed -mt-1 mb-1">
          {t(driveLayoutNotice.value === 'duplicate' ? 'settings.sync.notice.duplicate' : 'settings.sync.notice.blocked', { email: CONTACT_EMAIL })}
        </p>
      )}
      {/* The attachments waiting for Drive (2026-12-06): counted, and a way
          to send them now — which, asked by a press, may open Google's
          window where the background passes never do. */}
      {status !== 'disconnected' && !!backlog?.count && (
        <div class="flex items-center gap-2 -mt-1 mb-1">
          <p class={`text-xs leading-relaxed flex-1 ${backlog.needsToken || (backlog.failed && !isOffline()) ? 'text-danger' : 'text-warn'}`}>
            {t(backlog.count === 1 ? 'settings.sync.attachments' : 'settings.sync.attachmentsPlural', { n: backlog.count, size: formatBytes(backlog.bytes) })}
            {sendError && <> — {sendError}</>}
          </p>
          <button class="btn-ghost text-xs shrink-0" disabled={sending} onClick={() => {
            if (isOffline()) { setSendError(t('common.network.offline')); return; }
            setSending(true); setSendError('');
            void uploadPendingAttachments(true).then(r => {
              // A Google window closed: the user's own answer, nothing to report.
              if (r.failed > 0 && !isDriveAuthFailure(r.error)) {
                setSendError(describeFailure(r.error, message => t('sidebar.sync.attachmentsFailedMessage', { message })));
              }
            }).finally(() => setSending(false));
          }}>{t('settings.sync.attachmentsSend')}</button>
        </div>
      )}
    </>
  );
}

/** Safety-net snapshots (the side set aside by a sync decision), downloadable
 *  as ordinary .cdb backups so restoring one reuses the battle-tested
 *  Backup → Import path. Renders nothing until a snapshot exists.
 *
 *  Deletable one at a time since 2026-09-29, asked for by someone short of
 *  space: a snapshot is a whole copy of the library, and one taken before the
 *  attachments moved out of the blob can weigh tens of megabytes. There is no
 *  "delete all" on purpose — this is the only net under the sync, and the
 *  likeliest moment to tidy it is right after the conflict it was made for. */
function SnapshotsRow({ userId }: { userId: string }) {
  const [snaps, setSnaps] = useState<SnapshotMeta[]>([]);
  useEffect(() => { void listSnapshots(userId).then(setSnaps); }, [userId]);
  if (snaps.length === 0) return null;

  const remove = (s: SnapshotMeta) => confirmModal(
    t('settings.snapshots.delete.title'),
    t('settings.snapshots.delete.message', { date: fmtDateTime(s.ts, { seconds: true }) }),
    t('common.delete'),
    () => {
      void deleteSnapshot(s.key)
        .then(async () => {
          // A snapshot counts as a reference to the attachments it names, so
          // an attachment deleted since keeps its local bytes and its Drive
          // file until no snapshot names it any more — that is, now.
          await sweepLocalAttachments().catch(() => 0);
          void purgeCondemnedFiles().catch(() => 0);
          setSnaps(await listSnapshots(userId));
        })
        .catch(e => alertModal(t('settings.snapshots.delete.title'), e instanceof Error ? e.message : String(e)));
    },
  );

  return (
    <>
      <Sep />
      <Row label={t('settings.snapshots')} hint={t('settings.snapshotsHint')} stacked>
        <div class="flex flex-col gap-1">
          {snaps.map(s => (
            // Two lines: when and why, with the actions, on the first; what
            // the copy weighs and holds on the second. On one line the reason
            // was the part that got truncated.
            <div key={s.key} class="flex flex-col pl-2.5 pr-1 py-1 rounded-lg border border-border bg-bg">
              <div class="flex items-center gap-2">
                <span class="text-xs text-muted flex-1 min-w-0 truncate">
                  {fmtDateTime(s.ts, { seconds: true })} · {t(`settings.snapshots.reason.${s.reason}`)}
                </span>
                {/* Explicit download button: the whole line used to BE the button,
                    which gave no clue that clicking it saved a file. */}
                <IconButton
                  label={t('settings.snapshots.download')}
                  onClick={() => {
                    void getSnapshotState(s.key).then(state => state && exportSnapshotBackup(state, s.ts, askIncompleteExport));
                  }}
                >
                  <UploadIcon size={14} />
                </IconButton>
                {/* A whole copy of the library, asked for first — costly to
                    lose (the deletion rule, 2026-11-11). Neutral at rest all
                    the same: a bin on a row of a list, red under the pointer;
                    the confirmation carries the red. */}
                <IconButton
                  class="hover:text-danger"
                  label={t('settings.snapshots.delete')}
                  onClick={() => remove(s)}
                >
                  <TrashIcon size={14} />
                </IconButton>
              </div>
              <span class="text-2xs text-dim tabular-nums truncate">
                {s.bytes === null ? t('storage.unknown') : formatBytes(s.bytes)} · {t('settings.sync.conflict.stats', { cards: s.cards, reviews: s.reviews })}
              </span>
            </div>
          ))}
        </div>
      </Row>
    </>
  );
}

/** Applies a backup, of either kind (restoreBackup.tsx). */
async function runImport(file: File, setBusy: (b: boolean) => void): Promise<void> {
  setBusy(true);
  try { await importBackup(file, () => { closeAllModals(); closeSettingsModal?.(); }); }
  finally { setBusy(false); }
}

/** Whether everything here may go now. Not under a recording or an analysis
 *  running: it would go on into the emptied database — a recording without its
 *  head, an analysis back in a library just cleared (2026-12-29). */
function refusedWhileWorking(title: string): boolean {
  if (!workUnderWay() && !capturing() && !updateHeld.value) return false;
  alertModal(title, t('settings.busy'));
  return true;
}

async function runReset(): Promise<void> {
  closeAllModals(); closeSettingsModal?.();
  const ctx = getContext();
  const userId = ctx.user.id;
  await ctx.mutate(s => {
    const fresh = emptyState(); fresh.id = s.id;
    // A reset wipes DATA, not who you are. The confirmation enumerates exactly
    // what goes — tunes, decks, folders, history, analyses, recordings and
    // profiles — and says nothing about the account's name or the language the
    // interface is in, so both are carried over rather than reverting to
    // `emptyState()`'s 'Default' and 'en' (reported 2026-09-15). Carrying the
    // language is also what makes the profile `ensureCurrentProfile` recreates
    // just below come back named "Défaut" in a French interface: it names
    // it in `fresh.language`. Both still go through `ensureCurrentUser`, so an
    // old state that carries neither is filled in as it always was.
    fresh.name = s.name; fresh.language = s.language;
    // Nor which extensions are on: a preference, not data.
    if (s.extensions) fresh.extensions = { ...s.extensions };
    if (s.extensionOptions) fresh.extensionOptions = structuredClone(s.extensionOptions);
    // Nor which walkthroughs were done: the person learnt the app, not the data.
    if (s.walkthroughs) fresh.walkthroughs = { ...s.walkthroughs };
    ensureCurrentUser(fresh); ensureCurrentProfile(fresh);
    // What emptyState does not name is gone (replaceState).
    replaceState(s, fresh);
  });
  // The recordings themselves live outside the user blob, in a local-only
  // database — see deleteLocalSessionData for why leaving it would resurrect a
  // session rather than merely waste space.
  await deleteLocalSessionData(userId);
  // Same for the bytes of externalised attachments. Their Drive copies are
  // deliberately left alone: neither this nor removing a user has ever deleted
  // a companion file (verified 2026-09-23), and attachments follow that rule.
  await deleteLocalAttachmentData(userId);
  // And the recordings transcribed (transcription/audioDb.ts), for the same
  // reason as the analyser's.
  await deleteLocalTranscriptionData(userId);
  ctx.navigate({ view: 'folder', folderId: null });
}

/** Removes the whole local copy of a user (removeUserData, userRemoval.ts),
 *  then reloads.
 *
 *  Reloads instead of returning to the selector in-page, which is what the
 *  welcome screen used to do: here the user being erased is the one this tab has
 *  OPEN — the state signal, the debounced Drive flush and the route persistence
 *  all still hold them — and a reload is the only way to be certain that nothing
 *  writes the blob back after it has been deleted. */
async function removeUserFromDevice(userId: string): Promise<void> {
  closeAllModals(); closeSettingsModal?.();
  await removeUserData(userId);
  location.reload();
}

/** Export, import, reset — as icons, because the row they sit on already names
 *  what they act on and three labelled buttons would not fit beside a figure.
 *  Each keeps its title attribute; none is destructive without a confirmation.
 *
 *  Export asks which of the two formats, rather than guessing: the small one is
 *  what someone wants when moving a library between devices, the full one is
 *  what they want before wiping a phone, and the difference between them can be
 *  three orders of magnitude. */
function BackupButtons({ dataBytes, audioBytes }: { dataBytes: number; audioBytes: number | null }) {
  const [busy, setBusy] = useState(false);
  // A reset drops the local copies of externalised attachments too, so the
  // figure it announces has to include them.
  const attachmentBytes = externalAttachmentBytes(appState.value);

  const chooseExport = () => {
    const choice = signal<ExportKind | null>(null);
    const body = document.createElement('div');
    render(<ExportChoice dataBytes={dataBytes} choice={choice} />, body);
    showModal(t('settings.export'), body, [
      { label: t('common.cancel'), onClick: closeModal },
      {
        label: t('common.confirm'),
        primary: true,
        disabled: computed(() => choice.value === null),
        onClick: () => {
          const picked = choice.value;
          if (!picked) return;   // unreachable — the button is disabled until then
          closeModal();
          void runExport(picked === 'full', setBusy);
        },
      },
    ], { maxWidth: MODAL_W.s });
  };

  const doImport = async (file: File) => {
    // A backup from a newer Cadence is refused before anyone is asked to
    // replace their library with it (updateRequired.ts).
    let damaged = false;
    try { damaged = (await checkBackup(file)).damaged; } catch (e) {
      if (e instanceof NewerVersionError) { alertModal(t('settings.import.failed.title'), t('updateRequired.newerFile')); return; }
    }
    if (refusedWhileWorking(t('settings.import.title'))) return;
    // The confirmation differs by extension: only a .cdb leaves the
    // recordings behind, so only a .cdb has to say so.
    const full = file.name.toLowerCase().endsWith('.cdbf');
    confirmModal(
      t('settings.import.title'),
      (damaged ? t('settings.import.dataDamaged') + ' ' : '') + t(full ? 'settings.import.messageFull' : 'settings.import.message'),
      t('settings.import.confirm'),
      () => { void runImport(file, setBusy); },
    );
  };

  return (
    <>
      {/* Export and import together, for the walkthrough to light — not the
          reset beside them (walkthrough/). */}
      <span class="inline-flex items-center gap-1" data-tour="backup-buttons">
      <IconButton
        disabled={busy}
        label={t('settings.export')}
        onClick={chooseExport}
      >
        <UploadIcon size={14} />
      </IconButton>
      {/* A label, so that the press opens the file picker: dressed as the
          icon button beside it. */}
      <label class={`icon-btn ${busy ? 'opacity-40 cursor-not-allowed' : ''}`} title={t('settings.import')} aria-label={t('settings.import')}>
        <ImportTrayIcon size={14} />
        <input
          type="file"
          accept={ownFormatAccept('.cdb,.cdbf')}
          class="hidden"
          disabled={busy}
          onChange={(e) => {
            const input = e.currentTarget;
            const file = input.files?.[0];
            // Clear it, or picking the same file twice in a row fires no change
            // event and the second import silently does nothing.
            input.value = '';
            if (file) void doImport(file);
          }}
        />
      </label>
      </span>
      <IconButton
        variant="danger"
        disabled={busy || audioBytes === null}
        label={t('settings.reset')}
        onClick={() => refusedWhileWorking(t('settings.reset.title')) || confirmModal(
          t('settings.reset.title'),
          t('settings.reset.message', { size: formatBytes(dataBytes + attachmentBytes + (audioBytes ?? 0)) }),
          t('settings.reset.confirm'),
          () => { void runReset(); },
        )}
      >
        <TrashIcon size={14} />
      </IconButton>
    </>
  );
}

type ExportKind = 'data' | 'full';

/** Shared by both outcomes so the busy state and the failure path are one
 *  thing rather than two that have to agree. */
async function runExport(full: boolean, setBusy: (b: boolean) => void): Promise<void> {
  const user = getContext().user;
  // Busy for both kinds now: a .cdb no longer just serialises what is already
  // in memory — it may have to fetch externalised attachments back from Drive
  // first, which takes as long as the network takes.
  setBusy(true);
  try {
    if (full) await exportFullBackup(user, askIncompleteExport);
    else await exportBackup(user, askIncompleteExport);
  } catch (e) {
    alertModal(t('settings.export.failed.title'), e instanceof BackupTooLarge
      ? t('settings.export.tooBig', { size: formatBytes(e.bytes), max: formatBytes(MAX_FULL_BACKUP_BYTES) })
      : String(e));
  } finally {
    setBusy(false);
  }
}

/** The export choice, as a picked option plus a Confirm — the same shape the
 *  Drive conflict modal uses, and for the same reason: the two outcomes differ
 *  by two orders of magnitude, so neither is a safe default and one tap must
 *  not commit to either. Nothing is preselected on purpose.
 *
 *  The footer button lives outside this tree (showModal declares its actions up
 *  front), which is what `disabled` being a signal is for. */
function ExportChoice({ dataBytes, choice }: { dataBytes: number; choice: Signal<ExportKind | null> }) {
  // Measured, not inherited from the section: its figure walks the audio store
  // and so counts orphans too — blobs no analysis points at any more. Those are
  // not written to the archive, so announcing them here would put a size on the
  // option that the file never reaches.
  const [audioBytes, setAudioBytes] = useState<number | null>(null);
  useEffect(() => { void fullBackupSize(getContext().user).then(r => setAudioBytes(r.audioBytes)); }, []);
  // Read straight from the state, so no second measurement to wait for. These
  // bytes are in NEITHER figure above: out of the blob, and not recordings.
  const attachmentBytes = externalAttachmentBytes(appState.value);

  // Both are archives since 2026-11-15, carrying externalised attachments as
  // entries beside the state: their bytes, with no base64 third on top.
  const dataOnlyBytes = dataBytes + attachmentBytes;
  const fullBytes = audioBytes === null ? null : dataBytes + attachmentBytes + audioBytes;

  return (
    <div class="space-y-2" role="radiogroup" aria-label={t('settings.export')}>
      <ExportOption
        kind="data"
        choice={choice}
        label={t('settings.export.dataOnly', { size: formatBytes(dataOnlyBytes) })}
      />
      <ExportOption
        kind="full"
        choice={choice}
        disabled={audioBytes === null}
        label={audioBytes === null
          ? t('settings.export.measuring')
          : t('settings.export.full', { size: formatBytes(fullBytes!) })}
      />
      {/* The option that contains MORE can weigh LESS, whenever the
          attachments outweigh the recordings. Both figures are right and the
          pairing reads as a mistake, so it is explained where it happens
          rather than left to be puzzled over. */}
      {fullBytes !== null && dataOnlyBytes > fullBytes && (
        <p class="text-xs text-dim leading-relaxed pt-1">{t('settings.export.whyBigger')}</p>
      )}
    </div>
  );
}

function ExportOption({ kind, label, choice, disabled }: {
  kind: ExportKind; label: string; choice: Signal<ExportKind | null>; disabled?: boolean;
}) {
  const selected = choice.value === kind;
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      disabled={disabled}
      onClick={() => { choice.value = kind; }}
      class={'w-full text-left rounded-lg border px-3 py-2.5 transition-colors '
        + (disabled ? 'border-border opacity-40 cursor-default '
          : selected ? 'border-accent bg-accent/10 cursor-pointer ' : 'border-border bg-bg hover:border-accent/60 cursor-pointer ')}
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
        <span class={'text-sm ' + (selected ? 'text-accent' : 'text-primary')}>{label}</span>
      </div>
    </button>
  );
}

/** Everything this device holds, and the three things that can be done to it.
 *
 *  The buttons sit on the "User" line and nowhere else because that is exactly
 *  their scope: export writes both sub-lines, import replaces both, reset
 *  deletes both. Hanging them off "Data" — which is where they used to live,
 *  under a heading that said "all your data" — was the mislabelling that let a
 *  user believe their recordings were backed up when the .cdb had never carried
 *  a single byte of audio. */
function StorageSection({ userId }: { userId: string }) {
  const [audioBytes, setAudioBytes] = useState<number | null>(null);
  const [attachLocal, setAttachLocal] = useState<number | null>(null);
  const [snapBytes, setSnapBytes] = useState<number | null>(null);
  const [drive, setDrive] = useState<{ data: number | null; attachments: number | null; recordings: number | null } | null>(null);
  const [total, setTotal] = useState<number | null>(null);
  // Freeing space, or moving files in or out, changes none of the state these
  // figures are derived from — so nothing would tell them to look again. This
  // does.
  const [tick, setTick] = useState(0);
  // Counts the sweeps done: the attachments are weighed after one, never before.
  const [swept, setSwept] = useState(0);
  const driveOn = isDriveConnected();

  // What reads the snapshots — each a whole copy of the library — on opening
  // and after an action here, NOT on every mutation like the figures below: no
  // change of state on this screen writes one.
  useEffect(() => {
    // Swept before being counted. Deleting an attachment deliberately leaves
    // its bytes here — a snapshot taken before the deletion still needs them,
    // and the sweep is the only thing that knows — but until now that sweep
    // only ran at launch, so the panel showed a deleted file's weight with no
    // way to understand it. Looking at the figures is exactly the moment to
    // make them true. Snapshot-protected bytes legitimately survive it.
    void sweepLocalAttachments().catch(() => 0).then(() => setSwept(n => n + 1));
    // The one line the device total used to hide entirely: up to five whole
    // copies of the library. Unknown if any single one could not be measured.
    void listSnapshots(userId).then(snaps => setSnapBytes(
      snaps.reduce<number | null>((acc, s) => (acc === null || s.bytes === null ? null : acc + s.bytes), 0),
    ));
  }, [userId, tick]);

  useEffect(() => {
    if (swept === 0) return;
    void localAttachmentBytes().then(r => setAttachLocal(r.bytes)).catch(() => setAttachLocal(null));
  }, [userId, appState.value, swept]);

  useEffect(() => {
    // localSessionAudioStats, not fullBackupSize: this panel now answers
    // "where did the space go", and orphaned recordings — blobs no analysis
    // points at any more — are precisely the space nobody can otherwise
    // account for. The export figure, which counts only what it would write,
    // stays where it belongs, on the export dialog.
    // The transcriptions' recordings too (2026-11-28): the same kind of
    // bytes, which a reset deletes along.
    void Promise.all([localSessionAudioStats(userId), localTranscriptionAudioStats(userId)])
      .then(([s, tr]) => setAudioBytes((s?.bytes ?? 0) + (tr?.bytes ?? 0)));
    void refreshStorageEstimate().then(() => setTotal(storageUsage.value));
    // appState.value, not just userId: a fresh object on every mutation, so
    // the figures follow an import, a reset, or a Drive state landing while
    // this section is on screen. Nothing else here mutates, so it is not a
    // recount on every keystroke.
  }, [userId, appState.value, tick]);

  // Drive is asked on its own schedule and NOT on every mutation: it is three
  // network requests, and changing a threshold — which mutates — moves nothing
  // up there. The tick covers the actions that genuinely do.
  useEffect(() => {
    if (!driveOn) { setDrive(null); return; }
    void driveStorageUsage().then(setDrive).catch(() => setDrive(null));
  }, [userId, driveOn, tick]);

  // Structured clone is not JSON, so this is an approximation — stated as one
  // rather than dressed up with a precision it does not have.
  const user = appState.value;
  const dataBytes = useMemo(() => new Blob([JSON.stringify(user)]).size, [user]);
  const unknown = t('storage.unknown');
  // The local column adds up to what this device holds for this user, and the
  // Drive one to what the account holds up there. The data line carries the
  // attachments still inside the blob, by construction — they ARE the blob.
  const rows = [
    { label: t('settings.storage.data'), local: dataBytes, drive: drive ? drive.data : null },
    { label: t('settings.storage.attachments'), local: attachLocal, drive: drive ? drive.attachments : null },
    { label: t('settings.storage.audio'), local: audioBytes, drive: drive ? drive.recordings : null },
    // Never sent to Drive: snapshots exist for when the Drive copy is the
    // thing that went wrong.
    { label: t('settings.snapshots'), local: snapBytes, drive: undefined },
  ];

  return (
    <>
      {/* The title, its buttons and the column names share one line: the
          heading is the table's own header row, so naming the columns costs
          no height at all. */}
      <StorageMatrix
        rows={rows}
        driveOn={driveOn}
        heading={<>
          <span class="text-sm text-primary shrink-0">{t('settings.storage.user')}</span>
          <BackupButtons dataBytes={dataBytes} audioBytes={audioBytes} />
        </>}
      />

      {/* What Cadence holds on this device, every user together — and no quota
          beside it. Chromium reports a made-up one, usage + 10 GiB whatever the
          disk holds (CalculateReportedQuota, so that a site cannot measure the
          disk): « 56 MB / 10 GB » on a phone with 3 GB left (2026-10-25), the
          very phone whose data Android then evicted. */}
      <Row label={t('settings.storage.device')}>
        <span class="text-sm text-muted tabular-nums">
          {total === null ? unknown : formatBytes(total)}
        </span>
      </Row>

      <FreeSpaceRow tick={tick} onFreed={() => setTick(n => n + 1)} />
      <OrphanRecordingsRow tick={tick} onDeleted={() => setTick(n => n + 1)} />
      <DriveOrphansRow />

      <Sep />
      <AttachmentRules onConverted={() => setTick(n => n + 1)} />
    </>
  );
}

/** The rule that decides where a newly attached file lives, and the one button
 *  that applies it to a library already built.
 *
 *  The two are deliberately apart. Changing the threshold converts nothing on
 *  its own — a setting that silently rewrote where thousands of files live,
 *  and uploaded them, would be a very expensive way to answer a question
 *  nobody asked. The line below simply says what the rule WOULD change, and
 *  the button is the answer. */
function AttachmentRules({ onConverted }: { onConverted: () => void }) {
  const user = appState.value;
  const current = user.attachmentThresholdKb ?? DEFAULT_THRESHOLD_KB;
  const [text, setText] = useState(String(current));
  const [plan, setPlan] = useState<ConversionPlan | null>(null);
  const [busy, setBusy] = useState(false);

  // The field keeps what is typed and is only ever rewritten from the state on
  // a change that did not come from it — the trap the Trending date fields
  // fell into on 2026-09-14, where every keystroke was echoed back mid-edit.
  useEffect(() => { setText(String(current)); }, [current]);
  useEffect(() => { void conversionPlan(appState.value).then(setPlan).catch(() => setPlan(null)); }, [appState.value]);

  const commit = () => {
    const n = Math.round(Number(text.replace(',', '.')));
    // Zero is allowed and means "keep nothing in the blob" — a deliberate
    // choice someone may want. A negative is not a size, and neither is a
    // word: both put the field back rather than storing nonsense.
    if (!Number.isFinite(n) || n < 0) { setText(String(current)); return; }
    if (n === current) { setText(String(n)); return; }
    void getContext().mutate(s => { s.attachmentThresholdKb = n; });
  };

  const convert = () => {
    setBusy(true);
    void applyConversion()
      .then(r => {
        if (r.failed > 0) {
          alertModal(t('settings.attachments.convert.partial.title'),
            t(r.full ? 'settings.attachments.convert.partial.full' : 'settings.attachments.convert.partial.message', { count: r.failed }));
        }
      })
      // What came back into the library left its bytes to the sweep.
      .finally(() => { setBusy(false); onConverted(); });
  };

  const lines: string[] = [];
  if (plan && plan.out.count > 0) {
    lines.push(t(plan.out.count === 1 ? 'settings.attachments.convert.outOne' : 'settings.attachments.convert.out',
      { count: plan.out.count, size: formatBytes(plan.out.bytes) }));
  }
  if (plan && plan.back.count > 0) {
    lines.push(t(plan.back.count === 1 ? 'settings.attachments.convert.backOne' : 'settings.attachments.convert.back',
      { count: plan.back.count, size: formatBytes(plan.back.bytes) }));
  }

  return (
    <>
      <Row label={t('settings.attachments.threshold')} hint={t('settings.attachments.thresholdHint')}>
        <div class="flex items-center gap-1.5">
          <input
            type="number"
            min="0"
            aria-label={t('settings.attachments.threshold')}
            class={`${NUMBER_INPUT} w-20`}
            value={text}
            onInput={(e) => setText(e.currentTarget.value)}
            onBlur={commit}
            onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }}
          />
          <span class="text-sm text-muted shrink-0">{t('settings.attachments.thresholdUnit')}</span>
        </div>
      </Row>
      {lines.length > 0 && (
        <div class="flex items-center justify-between gap-3 py-1 pl-4">
          <span class="text-xs text-dim">{lines.join(' · ')}</span>
          <button class="btn-ghost text-xs shrink-0" disabled={busy} onClick={convert}>
            {t(busy ? 'settings.attachments.convert.busy' : 'settings.attachments.convert.action')}
          </button>
        </div>
      )}
    </>
  );
}

/** Frees what Drive already holds a copy of — recordings and attachments
 *  alike, since they are the same promise made twice.
 *
 *  Proven file by file. The green cloud says the BLOB is up to date and says
 *  nothing about the companion files, which run on their own schedule;
 *  trusting it here would delete recordings that had never been uploaded.
 *  Anything without that proof is kept, silently and deliberately. */
function FreeSpaceRow({ tick, onFreed }: { tick: number; onFreed: () => void }) {
  const [bytes, setBytes] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const driveOn = isDriveConnected();

  useEffect(() => {
    if (!driveOn) { setBytes(null); return; }
    void Promise.all([freeableAttachments(appState.value), freeableSessionAudio(), transcriptionAudio.freeable()])
      .then(([a, s, tr]) => setBytes(a.bytes + s.bytes + tr.bytes))
      .catch(() => setBytes(null));
  }, [appState.value, driveOn, tick]);

  // Nothing to free is not a disabled button: it is a line with nothing to say.
  if (!driveOn || !bytes) return null;

  const free = () => {
    setBusy(true);
    void Promise.all([freeUploadedAttachments(appState.value), freeSyncedSessionAudio(), transcriptionAudio.freeSynced()])
      .then(([a, s, tr]) => {
        // Files whose copy Drive did not confirm just now stay here
        // (companionAudio's verifyCopies, attachmentStore's copiesOnDrive):
        // said, or the space announced would read as freed.
        const kept = a.kept + s.kept + tr.kept;
        if (kept > 0) alertModal(t('settings.free.title'), t(kept === 1 ? 'settings.free.keptOne' : 'settings.free.kept', { n: kept }));
      })
      .finally(() => { setBusy(false); onFreed(); });
  };

  return (
    <Row label={t('settings.free.label')} hint={t('settings.free.hint')}>
      <button
        class="btn-ghost text-xs"
        disabled={busy}
        onClick={() => confirmModal(
          t('settings.free.title'),
          t('settings.free.message', { size: formatBytes(bytes) }),
          t('settings.free.confirm'),
          free,
        )}
      >
        {t('settings.free.action', { size: formatBytes(bytes) })}
      </button>
    </Row>
  );
}

/** Recordings on this device that no analysis names any more
 *  (services/orphanRecordings.ts). Shown when there are some, never deleted
 *  but from here. */
function OrphanRecordingsRow({ tick, onDeleted }: { tick: number; onDeleted: () => void }) {
  const [list, setList] = useState<OrphanRecording[]>([]);
  const [busy, setBusy] = useState(false);
  useEffect(() => { void orphanRecordings().then(setList).catch(() => setList([])); }, [appState.value, tick]);
  if (list.length === 0) return null;

  const label = t(list.length === 1 ? 'settings.orphanAudio.labelOne' : 'settings.orphanAudio.label', { n: list.length });
  const size = formatBytes(list.reduce((n, o) => n + o.blob.size, 0));
  const run = (work: Promise<void>) => {
    setBusy(true);
    void work.catch(e => alertModal(label, e instanceof Error ? e.message : String(e))).finally(() => setBusy(false));
  };
  return (
    <Row label={label} hint={t('settings.orphanAudio.hint')}>
      <span class="text-sm text-muted tabular-nums">{size}</span>
      <IconButton label={t('settings.orphanAudio.download')} disabled={busy} onClick={() => run(downloadOrphans(list))}>
        <UploadIcon size={14} />
      </IconButton>
      <IconButton
        class="hover:text-danger"
        label={t('settings.orphanAudio.delete')}
        disabled={busy}
        onClick={() => confirmModal(
          label,
          t(list.length === 1 ? 'settings.orphanAudio.confirmOne' : 'settings.orphanAudio.confirm', { size }),
          t('common.delete'),
          () => run(deleteOrphans(list).finally(onDeleted)),
        )}
      >
        <TrashIcon size={14} />
      </IconButton>
    </Row>
  );
}

/** Companion files on Drive that nothing points at any more.
 *
 *  A scan, then a decision — never one button that both looks and deletes. The
 *  count and the size are shown first because a sweep can be wrong, and the
 *  files go to the Drive trash rather than away (see driveOrphans.ts for the
 *  three conditions that make this safe at all). */
function DriveOrphansRow() {
  const [busy, setBusy] = useState(false);
  if (!isDriveConnected()) return null;

  const purge = (orphans: DriveOrphan[]) => {
    setBusy(true);
    // The files that could not be trashed are said too (2026-12-06): offline,
    // this used to announce « 0 fichiers mis à la corbeille » and nothing else.
    void trashDriveOrphans(orphans)
      .then(r => {
        if (r.failed > 0 && r.count === 0) {
          alertModal(t('settings.orphans.trashFailed.title'), t(r.failed === 1 ? 'settings.orphans.trashFailedOne' : 'settings.orphans.trashFailed', { failed: r.failed }));
          return;
        }
        const done = t(r.count === 1 ? 'settings.orphans.done.messageOne' : 'settings.orphans.done.message', { count: r.count, size: formatBytes(r.bytes) });
        const failed = r.failed ? ' ' + t(r.failed === 1 ? 'settings.orphans.trashFailedOne' : 'settings.orphans.trashFailed', { failed: r.failed }) : '';
        alertModal(t('settings.orphans.done.title'), done + failed);
      })
      .catch(e => alertModal(t('settings.orphans.failed.title'), describeFailure(e, message => t('theSession.error', { message }))))
      .finally(() => setBusy(false));
  };

  const scan = () => {
    setBusy(true);
    void findDriveOrphans(appState.value.id)
      .then(({ orphans, bytes, tooYoung, inSnapshots }) => {
        // Said whenever it applies. Without it, "nothing to delete" reads as a
        // broken search to anyone who can see an unreferenced file sitting
        // there — the age rule is what makes this safe, and a safety rule
        // nobody can see is one they assume is a bug. The snapshot rule too.
        const reasons: string[] = [];
        if (tooYoung) reasons.push(t(tooYoung === 1 ? 'settings.orphans.tooYoungOne' : 'settings.orphans.tooYoung', { count: tooYoung }));
        if (inSnapshots) reasons.push(t(inSnapshots === 1 ? 'settings.orphans.inSnapshotsOne' : 'settings.orphans.inSnapshots', { count: inSnapshots }));
        const spared = reasons.map(s => ' ' + s).join('');
        if (orphans.length === 0) {
          // NOT both sentences. "Everything on Drive is referenced by the
          // library" and "47 files are referenced by nothing" contradict each
          // other flatly, and that is what the two of them said together —
          // seen on a real Drive on 2026-09-24. When the spared files are the
          // only reason nothing is being deleted, they are the whole answer.
          alertModal(t('settings.orphans.none.title'),
            reasons.length === 0 ? t('settings.orphans.none.message') : spared.trim());
          return;
        }
        confirmModal(
          t('settings.orphans.found.title'),
          t(orphans.length === 1 ? 'settings.orphans.foundOne' : 'settings.orphans.found',
            { count: orphans.length, size: formatBytes(bytes) }) + spared,
          t('settings.orphans.confirm'),
          () => purge(orphans),
        );
      })
      .catch(e => alertModal(t('settings.orphans.failed.title'),
        // "Could not read the library from Drive" is the one failure worth
        // wording, because it is the condition that makes the scan safe: an
        // unreadable blob makes every file look unreferenced.
        e instanceof OrphanScanUnavailable && e.reason === 'unreadable'
          ? t('settings.orphans.failed.unreadable')
          : e instanceof OrphanScanUnavailable && e.reason === 'snapshots'
            ? t('settings.orphans.failed.snapshots')
            : describeFailure(e, message => t('theSession.error', { message }))))
      .finally(() => setBusy(false));
  };

  return (
    <Row label={t('settings.orphans.label')} hint={t('settings.orphans.hint')}>
      <button class="btn-ghost text-xs" disabled={busy} onClick={scan}>
        {t(busy ? 'settings.orphans.busy' : 'settings.orphans.action')}
      </button>
    </Row>
  );
}

/** Where the space actually is: one line per kind of thing, one column per
 *  place it can be.
 *
 *  Both sides count ORPHANS — bytes nothing in the library points at any more.
 *  That is deliberate and it reverses what the audio figure used to do: the
 *  old one hid them on the grounds that they were space the user could not act
 *  on, but the panel's job is to explain where the space went, and space
 *  nothing points at is exactly the space nobody can otherwise account for.
 *  The two buttons below are what act on the difference.
 *
 *  A missing Drive figure shows as "?" and never as zero: "we could not ask"
 *  and "there is nothing there" are different answers, and only one of them
 *  would be a lie. A third answer, "this never goes there" (`drive: undefined`,
 *  the snapshots), shows as a dash and adds nothing: it is known, and it is
 *  not a figure that could turn out to be missing. */
function StorageMatrix({ rows, driveOn, heading }: {
  rows: Array<{ label: string; local: number | null; drive: number | null | undefined }>;
  driveOn: boolean;
  /** The section's own title and buttons, taking the first cell of the header
   *  row. In the grid rather than above it so the column names land exactly
   *  over the figures they name — and so naming the columns costs no line. */
  heading: ComponentChildren;
}) {
  const cell = (n: number | null | undefined) =>
    (n === undefined ? '—' : n === null ? t('storage.unknown') : formatBytes(n));
  /** Unknown is contagious on purpose: a total that silently skipped the one
   *  figure it could not read would be a smaller number presented as complete. */
  const sum = (pick: (r: typeof rows[number]) => number | null | undefined) =>
    rows.reduce<number | null>((acc, r) => {
      const v = pick(r);
      if (v === undefined) return acc;
      return acc === null || v === null ? null : acc + v;
    }, 0);

  // No indent on the grid itself: the heading sits flush left like every other
  // section title, and only the breakdown's own labels are stepped in under
  // it. `self-end` drops the column names onto the heading's baseline, where
  // they read as belonging to the figures below rather than to the title.
  const head = 'text-2xs font-medium uppercase tracking-wider text-dim text-right leading-none self-end pb-1';
  return (
    <div class={'grid gap-x-4 gap-y-1 pb-1 ' + (driveOn ? 'grid-cols-[1fr_auto_auto]' : 'grid-cols-[1fr_auto]')}>
      <div class="flex items-center gap-1 min-w-0 pt-2">{heading}</div>
      <span class={head}>{t('settings.storage.here')}</span>
      {driveOn && <span class={head}>{t('settings.storage.onDrive')}</span>}
      {rows.map(r => (
        <Fragment key={r.label}>
          <span class="text-xs text-dim pl-4">{r.label}</span>
          <span class="text-xs text-dim tabular-nums text-right">{cell(r.local)}</span>
          {driveOn && <span class="text-xs text-dim tabular-nums text-right">{cell(r.drive)}</span>}
        </Fragment>
      ))}
      {/* The total belongs at the foot of its own column, under a rule, where
          a column of figures is always added up — not off on the heading,
          where it read as a fourth unrelated number. */}
      <span class="col-span-full border-t border-border mt-0.5" />
      <span class="text-xs text-muted pl-4">{t('settings.storage.total')}</span>
      <span class="text-xs text-muted tabular-nums text-right">{cell(sum(r => r.local))}</span>
      {driveOn && <span class="text-xs text-muted tabular-nums text-right">{cell(sum(r => r.drive))}</span>}
    </div>
  );
}


function UserSection({ ctx }: { ctx: AppContext }) {
  const user = appState.value;
  const [nameDraft, setNameDraft] = useState(user.name ?? '');
  useEffect(() => { setNameDraft(user.name ?? ''); }, [user.name]);

  const commitName = () => {
    const val = nameDraft.trim();
    if (val && val !== user.name) void ctx.mutate(s => { s.name = val; });
    else setNameDraft(user.name ?? '');
  };

  // The question is assembled from what is true at the moment it is asked,
  // rather than picked from two fixed wordings:
  //   · synced    — the copy on Drive outlives this, so it really is a local
  //                 removal and nothing more;
  //   · notSynced — Drive was never connected for this user, so the local copy
  //                 IS the data. The ✕ this button replaces promised "stays
  //                 available on your other devices" unconditionally, which was
  //                 simply false for everyone syncing nowhere;
  //   · unsynced  — connected, but the last edits have not landed yet (the
  //                 status the header's cloud is showing);
  //   · audio     — recordings live in a local-only database and never leave
  //                 this device even with Drive on. Unknown (null — Safari, or
  //                 an unreadable database) says nothing rather than guessing;
  //                 see localSessionAudioStats.
  // Not while something records or analyses: what it writes during the removal
  // would bring back a database of the user just removed. Asked again at the
  // answer.
  const confirmRemoval = async () => {
    if (refusedWhileWorking(t('settings.removeUser'))) return;
    const onDrive = isDriveFeatureEnabled() && isDriveConnected();
    const parts = [t('settings.removeUser.question', { name: user.name ?? '' })];
    if (!onDrive) parts.push(t('settings.removeUser.notSynced'));
    else {
      parts.push(t('settings.removeUser.synced'));
      if (getDriveStatus() !== 'connected') parts.push(t('settings.removeUser.unsynced'));
      if (await localSessionAudioStats(user.id) || await localTranscriptionAudioStats(user.id)) parts.push(t('settings.removeUser.audio'));
    }
    confirmModal(
      t('settings.removeUser'), parts.join(' '), t('settings.removeUser.confirm'),
      () => { if (!refusedWhileWorking(t('settings.removeUser'))) void removeUserFromDevice(user.id); },
    );
  };

  return (
    <>
      <Row label={t('settings.username')}>
        <input
          autocomplete={NO_AUTOFILL}
          type="text"
          class="input text-sm w-36 px-2 py-1"
          aria-label={t('settings.username')}
          value={nameDraft}
          onInput={(e) => setNameDraft((e.target as HTMLInputElement).value)}
          onBlur={commitName}
          // Enter commits; Escape does nothing special and closes the dialog,
          // as it does everywhere else in the app. It used to revert the field
          // — a leftover from before there was one Escape rule, and the only
          // text field in Cadence that behaved that way (removed 2026-09-10).
          onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }}
        />
      </Row>

      {isDriveFeatureEnabled() && <DriveRow />}


      <SnapshotsRow userId={user.id} />

      <Sep />

      {/* Last in the section, full width, and plainly visible: nothing follows
          the removal of the user whose settings these are, and a destructive
          action should not be something one has to hover to find — which is
          exactly what the welcome screen's ✕ was. */}
      <div class="py-2">
        <button
          class="btn-danger w-full flex items-center justify-center gap-2"
          onClick={() => void confirmRemoval()}
        >
          <TrashIcon size={14} />
          {t('settings.removeUser')}
        </button>
      </div>
    </>
  );
}

// ── Display section ───────────────────────────────────────────────────────────

/** `redrawShell` repaints the dialog AROUND this section — its title, its nav
 *  and its footer, which this section does not own. Two controls in here change
 *  them: the zoom (it re-measures the nav) and, since 2026-09-23, the language
 *  — switching to English used to leave "Paramètres — Affichage", the six tab
 *  labels and "Déconnexion" in French until the modal was reopened, because
 *  `setLanguage` writes a module variable that no signal watches. */
function DisplaySection({ ctx, redrawShell }: { ctx: AppContext; redrawShell: () => void }) {
  const user = appState.value;
  const [, bump] = useState(0);
  const [theme, setThemeState] = useState<Theme>(getTheme);

  const changeTheme = (th: Theme) => { setTheme(th); setThemeState(th); };
  const THEMES: Array<{ id: Theme; labelKey: string }> = [
    { id: 'dark', labelKey: 'settings.theme.dark' },
    { id: 'light', labelKey: 'settings.theme.light' },
    { id: 'green', labelKey: 'settings.theme.green' },
  ];

  return (
    <>
      {/* No zoom row where the browser's CSS zoom is the old kind: Cadence
          stays at 100 % there (zoomService.zoomWorks). */}
      {zoomWorks() && <>
        <Row label={t('settings.zoom')}>
          <div class="flex items-center gap-1">
            <IconButton label={t('settings.zoomOut')} disabled={!canZoomOut()} onClick={() => { zoomOut(); bump(x => x + 1); redrawShell(); }}><MinusIcon size={14} /></IconButton>
            <span class="text-sm font-mono w-12 text-center tabular-nums">{getZoom()}%</span>
            <IconButton label={t('settings.zoomIn')} disabled={!canZoomIn()} onClick={() => { zoomIn(); bump(x => x + 1); redrawShell(); }}><PlusIcon size={14} /></IconButton>
          </div>
        </Row>
        <Sep />
      </>}

      <Row label={t('settings.theme')}>
        <div style="flex:0 0 auto">
          <CustomSelect
            value={theme}
            options={THEMES.map(th => ({ value: th.id, label: t(th.labelKey) }))}
            onChange={(next) => changeTheme(next as Theme)}
            triggerClass={`${SELECT_TRIGGER} w-32`}
          />
        </div>
      </Row>
      <Sep />

      <Row label={t('settings.language')}>
        <div style="flex:0 0 auto">
          <CustomSelect
            value={user.language ?? 'en'}
            options={[{ value: 'en', label: 'English' }, { value: 'fr', label: 'Français' }]}
            onChange={(newLang) => {
              setLanguage(newLang as Lang);
              redrawShell();
              void ctx.mutate(s => updateUser(s, { language: newLang as Lang }));
            }}
            triggerClass={`${SELECT_TRIGGER} w-32`}
          />
        </div>
      </Row>
      <Sep />

      <Row label={t('settings.dateFormat')} hint={t('settings.dateFormatHint')}>
        <div style="flex:0 0 auto">
          <CustomSelect
            value={dateFormatOf(user.dateFormat)}
            options={DATE_FORMATS.map(f => ({ value: f, label: `${dateFormatLabel(f)} · ${fmtDateTime(DATE_FORMAT_SAMPLE, {}, f)}` }))}
            onChange={(next) => void ctx.mutate(s => {
              const to = dateFormatOf(next);
              // Absent for the default, like the other preferences.
              if (to === 'auto') delete s.dateFormat; else s.dateFormat = to;
              // Analysis names are NOT rewritten (2026-10-16): a generated
              // name is written once, at creation, and stays — see
              // sessionNaming.ts.
            })}
            triggerClass={`${SELECT_TRIGGER} min-w-[13rem]`}
          />
        </div>
      </Row>
      <Sep />

      {/* Listed on every screen, the wide one included where the bottom bar
          is not shown: a row that came and went as the window is resized
          would be one nobody could count on finding. */}
      <Row label={t('settings.navLabels')} hint={t('settings.navLabelsHint')}>
        <Switch
          checked={navLabels(user)}
          onChange={(v) => void ctx.mutate(s => updateUser(s, { navLabels: v }))}
        />
      </Row>
      <Sep />
    </>
  );
}

/** The date each format is shown with in the menu: the author's birth, 20
 *  August 1992 at 10:30 (a wink, asked for on 2026-10-13). It also does the
 *  job: a day past the 12th, so day-first and month-first cannot be mistaken
 *  for each other, and the 12-hour clock still shows itself by its AM. */
const DATE_FORMAT_SAMPLE = new Date(1992, 7, 20, 10, 30);

/** Literal keys, so the i18n test can see them. */
function dateFormatLabel(f: DateFormat): string {
  switch (f) {
    case 'dmy': return t('settings.dateFormat.dmy');
    case 'mdy': return t('settings.dateFormat.mdy');
    case 'ymd': return t('settings.dateFormat.ymd');
    default:    return t('settings.dateFormat.auto');
  }
}

// ── Misc. section ─────────────────────────────────────────────────────────────
// Where a setting goes that belongs to no other heading. Deliberately not a
// "Music" or "Irish" tab: Cadence is generalist first, and one number does not
// justify a section named after a repertoire — the label says what it is,
// which is the odds and ends.

// ── Extensions section ───────────────────────────────────────────────────────
// One block per extension (services/extensions.ts): its switch, what it adds,
// and its own options under it, so that everything an extension brings is
// found in one place. The options stay listed while it is off — greyed, so
// that what switching it on would bring is there to read.

function ExtensionsSection({ ctx }: { ctx: AppContext }) {
  const user = appState.value;
  // An extension, its options, then the extensions that are part of it, in
  // its frame (2026-11-28: Irish traditional music under Music). A child's
  // own switch is shown as it is, greyed and locked while its parent is off.
  const block = (ext: Extension): JSX.Element => {
    const on = extensionEnabled(ext.id, user);
    const parentOn = !ext.parent || extensionEnabled(ext.parent, user);
    const children = EXTENSIONS.filter(e => e.parent === ext.id);
    return (
      // Framed in the extension's own green, as its lines are in the help.
      <div key={ext.id} class={`rounded-lg border bg-bg px-3.5 py-3 transition-opacity ${ext.id === 'irishTrad' ? 'border-irish/50' : 'border-border'} ${parentOn ? '' : 'opacity-40'}`}>
        <div class="flex items-center justify-between gap-4">
          <span class="text-sm font-medium text-primary">{t(ext.labelKey)}</span>
          <Switch
            checked={extensionSwitch(ext.id, user)}
            disabled={!parentOn}
            onChange={(v) => void ctx.mutate(s => updateUser(s, { extensions: { ...s.extensions, [ext.id]: v } }))}
          />
        </div>
        <p class="text-xs text-muted leading-relaxed mt-1.5">{t(ext.descKey)}</p>
        <div class={`mt-2.5 pt-1 border-t border-border transition-opacity ${on || !parentOn ? '' : 'opacity-40'}`}>
          {ext.options.map(opt => (
            <div key={opt.id} class="flex items-center justify-between gap-4 py-1.5 pl-2">
              <span class="text-sm text-primary">
                {t(opt.labelKey)}
                {opt.forced && <span class="text-xs text-dim"> · {t('settings.extensions.always')}</span>}
              </span>
              <Switch
                checked={on && extensionOption(ext.id, opt.id, user)}
                disabled={!on || opt.forced}
                onChange={(v) => void ctx.mutate(s => updateUser(s, {
                  extensionOptions: { ...s.extensionOptions, [ext.id]: { ...s.extensionOptions?.[ext.id], [opt.id]: v } },
                }))}
              />
            </div>
          ))}
        </div>
        {children.length > 0 && <div class={`mt-2.5 space-y-2.5 transition-opacity ${on ? '' : 'opacity-60'}`}>{children.map(block)}</div>}
      </div>
    );
  };
  return (
    <>
      <p class="text-xs text-muted leading-relaxed pb-2">{t('settings.extensions.intro')}</p>
      {EXTENSIONS.filter(e => !e.parent).map(block)}
    </>
  );
}

function MiscSection({ ctx }: { ctx: AppContext }) {
  const user = appState.value;
  const current = defaultTuneRepeat(user);
  const [draft, setDraft] = useState(String(current));
  useEffect(() => { setDraft(String(current)); }, [current]);

  // Committed on blur, and a value outside the range snaps back to what is
  // stored rather than being silently clamped — clamping would accept a typo
  // and quietly mean something else.
  const commit = () => {
    const n = parseInt(draft, 10);
    if (isNaN(n) || n < 1 || n > MAX_REPEAT || n === current) setDraft(String(current));
    else void ctx.mutate(s => updateUser(s, { defaultTuneRepeat: n }));
  };

  return (
    <>
      <Row label={t('settings.defaultTuneRepeat')} hint={t('settings.defaultTuneRepeatHint')}>
        <input
          type="number" min="1" max={MAX_REPEAT} step="1"
          aria-label={t('settings.defaultTuneRepeat')}
          class={`${NUMBER_INPUT} w-12`}
          value={draft}
          onInput={(e) => setDraft((e.target as HTMLInputElement).value)}
          onBlur={commit}
          onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }}
        />
      </Row>
      <Sep />

      {/* Both values written explicitly, and the current one read through
          `addTunesetAbcOnConvert` rather than off the raw field: the absent
          state means "on", so a plain `!!user.addTunesetAbcOnConvert` would
          draw this switch off while the app kept adding the score. */}
      <Row label={t('settings.addTunesetAbc')} hint={t('settings.addTunesetAbcHint')}>
        <Switch
          checked={addTunesetAbcOnConvert(user)}
          onChange={(v) => void ctx.mutate(s => updateUser(s, { addTunesetAbcOnConvert: v }))}
        />
      </Row>
      <Sep />

      {/* Same both-values rule as the switch above. Here rather than as a
          checkbox in the library's tag section (the user's call, 2026-10-22):
          it is a standing way of reading the library, not a filter of the
          moment. */}
      <Row label={t('settings.setsMatchTuneTags')} hint={t('settings.setsMatchTuneTagsHint')}>
        <Switch
          checked={setsMatchTuneTags(user)}
          onChange={(v) => void ctx.mutate(s => updateUser(s, { setsMatchTuneTags: v }))}
        />
      </Row>
      <Sep />

      {/* Three values on one dial, least to most, rather than two switches:
          showing the opening bars in a review without showing them on the
          card is not a state anybody wants, and two checkboxes would have
          offered it. `card` is the default — a reminder nobody switches on is
          a reminder nobody has. */}
      <Row label={t('settings.incipit')} hint={t('settings.incipitHint')}>
        <CustomSelect
          value={user.incipitDisplay ?? 'card'}
          options={[
            { value: 'none',  label: t('settings.incipit.none') },
            { value: 'card',  label: t('settings.incipit.card') },
            { value: 'study', label: t('settings.incipit.study') },
          ]}
          onChange={(v) => void ctx.mutate(s => updateUser(s, { incipitDisplay: v as IncipitDisplay }))}
          // Wide enough for its longest option: the trigger truncates, and
          // "Card and review" arriving as "Card and…" is a menu that hides
          // the very choice it is offering.
          triggerClass={`${SELECT_TRIGGER} min-w-[10.5rem]`}
        />
      </Row>
      <Sep />

      {/* This device's, not the user's (playbackVolume.ts): applied while the
          slider moves, to whatever is playing right now. */}
      <Row label={t('settings.playbackVolume')} hint={t('settings.playbackVolumeHint')} stacked>
        <div class="flex items-center gap-2 w-full">
          <span class="text-sm font-mono w-12 text-right tabular-nums shrink-0">{playbackVolumePercent.value}%</span>
          <input
            type="range" min="0" max="100" step="5"
            class="flex-1 accent-accent cursor-pointer"
            aria-label={t('settings.playbackVolume')}
            value={playbackVolumePercent.value}
            onInput={(e) => setPlaybackVolumePercent(parseInt((e.target as HTMLInputElement).value, 10))}
          />
          <IconButton
            label={t('settings.playbackVolume.reset')}
            onClick={() => setPlaybackVolumePercent(DEFAULT_VOLUME_PERCENT)}
          >
            <ResetIcon size={14} />
          </IconButton>
        </div>
      </Row>
      <Sep />
    </>
  );
}
// ── Shell ─────────────────────────────────────────────────────────────────────

/** Below this dialog width the section list drops its labels and keeps only the
 *  icons. Measured on the dialog itself rather than the viewport: its width is
 *  `min(660px, 90dvw / zoom)`, so a media query would have to re-derive the
 *  zoom factor to say anything true about the space actually left inside. */
const NAV_LABELS_MIN_W = 420;

function SettingsModal({ ctx, initialSection, onClose }: { ctx: AppContext; initialSection?: SectionId; onClose: () => void }) {
  const [section, setSection] = useState<SectionId>(initialSection ?? 'study');
  const [, bumpDialog] = useState(0);
  const backdrop = useBackdropClose(onClose);
  // The same toggle as showModal's `expandable`, and like it not remembered:
  // a way to have more room now, on a phone above all, not a preference.
  const [expanded, setExpanded] = useState(false);

  const dialogRef = useRef<HTMLDivElement>(null);
  const overlayRef = useRef<HTMLDivElement>(null);
  const frame = useDialogFrame(overlayRef, dialogRef, t('settings.title'));
  const [compactNav, setCompactNav] = useState(false);
  useEffect(() => {
    const el = dialogRef.current;
    if (!el) return;
    const ro = new ResizeObserver(([entry]) => {
      setCompactNav((entry?.contentRect.width ?? 0) < NAV_LABELS_MIN_W);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Escape is handled once, in main.ts, through the overlay registry this
  // dialog registers with (see showSettingsModal). The listener that used to
  // live here fired whatever else was on top: a confirmation raised FROM this
  // dialog took the keypress and so did this, closing both at once.

  const SECTIONS: Array<{ id: SectionId; labelKey: string }> = [
    { id: 'study', labelKey: 'settings.study' },
    { id: 'user', labelKey: 'settings.user' },
    { id: 'storage', labelKey: 'settings.storage' },
    { id: 'display', labelKey: 'settings.display' },
    { id: 'extensions', labelKey: 'settings.extensions' },
    { id: 'misc', labelKey: 'settings.misc' },
  ];

  return (
    <div
      ref={overlayRef}
      class={`fixed inset-0 z-50 flex items-center justify-center ${MODAL_BACKDROP}`}
      {...backdrop}
    >
      <div
        ref={dialogRef}
        {...frame}
        class={`bg-elevated shadow-2xl flex flex-col overflow-hidden ${
          expanded ? 'w-full h-full safe-area-pad' : 'border border-border rounded-xl'
        }`}
        style={expanded ? undefined : { width: '660px', maxWidth: modalMaxW(0.9), height: '520px', maxHeight: modalMaxH(0.85) }}
      >
        {/* The shell's own header (modal.tsx): its backdrop, its padding, its
            small grey capitals and its two icon buttons — this frame had its
            own of each, none of them on purpose (UI charter, 2026-11-11). */}
        <div class="flex items-center justify-between gap-2 px-5 py-2.5 min-h-[3.25rem] border-b border-border shrink-0">
          <span class={MODAL_TITLE_CLASS}>
            {t('settings.title')} — {t(SECTIONS.find(s => s.id === section)!.labelKey)}
          </span>
          <div class="flex items-center gap-1 shrink-0">
            <IconButton
              label={t(expanded ? 'modal.collapse' : 'modal.expand')}
              onClick={() => setExpanded(e => !e)}
            >
              {expanded ? <CollapseIcon size={16} /> : <ExpandIcon size={16} />}
            </IconButton>
            <IconButton label={t('common.close')} onClick={onClose}>
              <CrossIcon size={16} />
            </IconButton>
          </div>
        </div>

        <div class="flex flex-1 overflow-hidden" style="min-height:0">
          <div
            class="shrink-0 flex flex-col gap-0.5 p-2 bg-surface border-r border-border overflow-y-auto"
            style={{ width: compactNav ? '48px' : '148px' }}
          >
            {SECTIONS.map(sec => (
              <button
                key={sec.id}
                data-tour={`settings-nav-${sec.id}`}
                class={`flex items-center gap-2.5 w-full px-2.5 py-2 rounded-md text-left transition-colors cursor-pointer ${
                  compactNav ? 'justify-center' : ''
                } ${
                  sec.id === section ? 'bg-accent/10 text-accent' : 'text-muted hover:bg-elevated hover:text-primary'
                }`}
                title={compactNav ? t(sec.labelKey) : undefined}
                onClick={() => setSection(sec.id)}
              >
                <span class="shrink-0 flex items-center" dangerouslySetInnerHTML={{ __html: SECTION_ICONS[sec.id] }} />
                {!compactNav && <span class={`text-sm ${sec.id === section ? 'font-medium' : ''}`}>{t(sec.labelKey)}</span>}
              </button>
            ))}
            {/* Logging out lives in the header's ⋮ menu since 2026-10-26
                (confirmLogout, below): it is not a setting. */}
          </div>

          <div class="flex-1 overflow-y-auto p-4 space-y-1">
            {section === 'study' && <StudySection ctx={ctx} />}
            {section === 'user' && <UserSection ctx={ctx} />}
            {section === 'storage' && <StorageSection userId={ctx.user.id} />}
            {section === 'display' && <DisplaySection ctx={ctx} redrawShell={() => bumpDialog(x => x + 1)} />}
            {section === 'extensions' && <ExtensionsSection ctx={ctx} />}
            {section === 'misc' && <MiscSection ctx={ctx} />}
          </div>
        </div>
      </div>
    </div>
  );
}

/** Back to the welcome screen, once confirmed: whatever is not on Drive yet
 *  is sent first, then the page starts over with no user open. From the
 *  header's ⋮ menu; it used to sit at the foot of this modal's sections. */
export function confirmLogout(): void {
  // Not red (UI charter, 2026-11-11): nothing is lost, the user is there to
  // open again — unless work under way is cut by it, which is then said.
  const work = workUnderWay();
  confirmModal(t('settings.logout'), t(work ? `settings.leave.${work}` : 'settings.logout.message'), t(work ? 'settings.logout.anyway' : 'settings.logout.confirm'), () => {
    closeModal(); closeSettingsModal?.();
    void logoutOnceSent();
  }, { destructive: work !== null });
}

/** Sends what is not on Drive yet, then leaves — or says it could not
 *  (2026-12-06). It used to reload whatever the push did: a failed one turned
 *  the cloud red for a split second before the page went, and whoever left
 *  believed the changes had gone. They stay on the device either way, and are
 *  sent the next time this user is opened here (resumePendingSync), so leaving
 *  anyway loses nothing — but the user must know it, and choose. */
async function logoutOnceSent(): Promise<void> {
  const leave = () => { clearLastUserId(); location.reload(); };
  // Not even on this device: « not deleted » would be false of those.
  if (!(await settleLocalSaves())) { confirmLosingChanges(t('settings.logout.anyway'), leave); return; }
  if (!hasUnpushedChanges()) { leave(); return; }
  let cause: unknown = new NetworkFailure('offline');
  if (!isOffline()) {
    const sending = document.createElement('p');
    sending.className = 'text-sm text-muted leading-relaxed';
    sending.textContent = t('settings.logout.sending');
    showModal(t('settings.logout'), sending, [], { dismissable: false });
    await manualSync();
    closeModalOf(sending);
    // The push found Drive moved on: the conflict modal is up and holds the
    // decision; the user logs out again once it is made.
    if (isConflictPending()) return;
    if (!hasUnpushedChanges()) { leave(); return; }
    cause = lastDriveSyncError();
  }
  const body = document.createElement('p');
  body.className = 'text-sm text-muted leading-relaxed';
  const why = cause ? networkCause(cause) : null;
  body.textContent = t('settings.logout.unsent.message', { cause: why ? ` (${why})` : '' });
  // Not red (UI charter): nothing is lost. Annuler keeps the user here, with
  // the cloud to retry.
  showModal(t('settings.logout.unsent.title'), body, [
    { label: t('common.cancel'), onClick: closeModal },
    { label: t('settings.logout.anyway'), primary: true, onClick: () => { closeModal(); leave(); } },
  ]);
}

/** Set while the settings modal is open. It renders into its own host
 *  rather than the shared stack, so nothing else can dismiss it — and two
 *  actions in it need to: import and reset both navigate elsewhere, and
 *  leaving the settings open over the result reads as nothing having
 *  happened. Module-level because only one can ever be open. */
let closeSettingsModal: (() => void) | null = null;

/** `section`: the one to open on (the Modules page sends people straight to
 *  Extensions). */
export function showSettingsModal(ctx: AppContext, section?: SectionId): void {
  const host = document.createElement('div');
  document.body.appendChild(host);
  // Registered like any modal, even though it is not in the shared stack:
  // the back gesture has one question and needs one answer.
  let unregister = () => {};
  const close = () => { unregister(); render(null, host); host.remove(); closeSettingsModal = null; };
  unregister = registerOverlay(close);
  closeSettingsModal = close;
  render(<SettingsModal ctx={ctx} initialSection={section} onClose={close} />, host);
}
