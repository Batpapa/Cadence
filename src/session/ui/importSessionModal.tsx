import { useEffect, useRef, useState } from 'preact/hooks';
import type { AppContext } from '../../types';
import { t } from '../../services/i18nService';
import { focusIfDesktop, ownFormatAccept } from '../../services/device';
import { showModal, closeModal, closeModalOf, renderModalBody, alertModal, MODAL_W } from '../../components/modal';
import { ChoiceCard as UiChoiceCard, InlineStatus } from '../../components/ui';
import { downloadSharedPackage, importSharedPackage, importSessionFile, type ImportedPackage } from '../../services/sessionShareService';
import { shareFailure } from '../../services/shareService';
import { keepRecordings } from '../keepRecordings';
import { ArrowRightIcon } from '../../components/icons';
import { showBlockingProgress } from './batchRunner';
import { describeFailure } from '../../services/networkRequest';
import { NO_AUTOFILL } from '../../components/noAutofill';

// The "import a shared session" dialog. Out of sessionModule.tsx since 2026-11-26.

// Same icon glyphs as the card import and export windows, a copy of its own.
const SHARE_ICON_FILE_DOWN = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="3" x2="12" y2="15"/></svg>';
const SHARE_ICON_SHARE = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><line x1="8.59" y1="13.51" x2="15.42" y2="17.49"/><line x1="15.41" y1="6.51" x2="8.59" y2="10.49"/></svg>';

// ── Share a session (annotations + optionally the audio) via a short key —
// same mechanism as card sharing (shareService.ts). ─────────────────────────

/** One way in, as every dialog of the app offers them (ChoiceCard): the
 *  description on screen, not in a tooltip a finger never sees. The icons are
 *  the HTML strings above, hence the span. */
function ShareChoiceCard({ icon, label, desc, onClick }: {
  icon: string; label: string; desc: string; onClick: () => void;
}) {
  return (
    <UiChoiceCard
      icon={<span class="flex items-center" dangerouslySetInnerHTML={{ __html: icon }} />}
      label={label}
      desc={desc}
      trailing={<ArrowRightIcon size={16} />}
      onClick={onClick}
    />
  );
}

/** What the file did not hold as announced, over the analyses it brought. */
function sayWhatIsMissing({ soundless, damagedSounds, damaged }: ImportedPackage): void {
  const lines = [
    damaged ? t('sessions.share.damaged') : '',
    soundless.length ? t('sessions.share.soundMissing', { names: soundless.join(', ') }) : '',
    damagedSounds.length ? t('sessions.share.soundDamaged', { names: damagedSounds.join(', ') }) : '',
  ].filter(Boolean);
  if (lines.length) alertModal(t('sessions.share.importTitle'), lines.join(' '));
}

/** Runs an import in view, and not to be left half done (a package of thirty
 *  evenings with their recordings takes a while): the blocking dialog, which
 *  keeps the page from being left meanwhile. `say`: a failure in words. */
function bringIn(label: string, run: () => Promise<ImportedPackage>, onImported: (done: ImportedPackage) => void, say = (e: unknown) => describeFailure(e, words => words)): void {
  let result: ImportedPackage | null = null;
  let failure: unknown = null;
  void showBlockingProgress(t('sessions.share.importTitle'), [{
    label,
    run: async () => {
      try { result = await run(); } catch (e) { failure = e; }
      return { status: 'done' };
    },
  }]).then(() => {
    if (result) { onImported(result); return; }
    alertModal(t('sessions.share.importTitle'), say(failure));
  });
}

/** The field of the share key.
 *  `onDownloaded`: this window is over, the import begins. */
function KeyEntryStep({ onDownloaded }: { onDownloaded: (key: string, pkg: Blob) => void }) {
  const [key, setKey] = useState('');
  const [status, setStatus] = useState('');
  /** The status line is an error, shown as one. */
  const [failed, setFailed] = useState(false);
  const [importing, setImporting] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  /** The window closed while the package was coming: nothing is imported. */
  const left = useRef(false);

  useEffect(() => { focusIfDesktop(inputRef.current!); return () => { left.current = true; }; }, []);

  const doImport = () => {
    const wanted = key.trim();
    setImporting(true);
    setFailed(false);
    setStatus(t('newCard.import.importing'));
    void downloadSharedPackage(wanted).then(pkg => {
      if (!left.current) onDownloaded(wanted, pkg);
    }).catch(e => {
      setStatus(shareFailure(e));
      setFailed(true);
      setImporting(false);
    });
  };

  return (
    <>
      <div class="flex gap-2">
        <input
          autocomplete={NO_AUTOFILL}
          ref={inputRef}
          type="text"
          maxLength={6}
          class="input flex-1 min-w-0"
          placeholder={t('newCard.share.placeholder')}
          value={key}
          onInput={(e) => setKey((e.target as HTMLInputElement).value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && key.trim().length === 6) doImport(); }}
        />
        <button class="btn-primary text-xs shrink-0" disabled={importing || key.trim().length !== 6} onClick={doImport}>
          {t('newCard.share.importBtn')}
        </button>
      </div>
      {/* No line kept for it while it says nothing (the user, 2026-12-06). */}
      {status && (failed
        ? <InlineStatus tone="error">{status}</InlineStatus>
        : <p class="text-xs text-muted">{status}</p>)}
    </>
  );
}

/** `into`: the folder on screen, where what comes in is filed — its folders
 *  made there (2026-12-16). `onImported`: the list re-read, when the screen
 *  stays (more than one analysis came in). */
function ImportSessionBody({ ctx, into, onImported, close }: { ctx: AppContext; into: string | null; onImported: () => void; close: () => void }) {
  const [step, setStep] = useState<'choice' | 'key'>('choice');
  // Whether the audio a package may carry comes in too (2026-11-04). Not known
  // to be there until the package is read, so asked for both ways in, and
  // ticked as "Keep the recordings" is on this device (keepRecordings.ts).
  const [withAudio, setWithAudio] = useState(() => keepRecordings.peek());
  const audioBox = (
    <label class="flex items-center gap-2 cursor-pointer select-none">
      <input
        type="checkbox"
        class="card-checkbox"
        checked={withAudio}
        onChange={(e) => setWithAudio((e.target as HTMLInputElement).checked)}
      />
      <span class="text-xs text-muted">{t('sessions.share.importAudio')}</span>
    </label>
  );

  // One analysis: opened, as it always was. More: the screen stays where
  // they were filed, and shows them.
  const done = (imported: ImportedPackage) => {
    const { sessions } = imported;
    if (sessions.length === 1) ctx.navigate({ view: 'sessions', sessionId: sessions[0]!.id });
    else onImported();
    sayWhatIsMissing(imported);
  };

  if (step === 'key') {
    return (
      <div class="space-y-2">
        {audioBox}
        <KeyEntryStep onDownloaded={(key, pkg) => { close(); bringIn(key, () => importSharedPackage(pkg, withAudio, into), done, shareFailure); }} />
      </div>
    );
  }

  // The box above the choices, as in the export window (ShareSessionModal).
  return (
    <div class="space-y-2">
      {audioBox}
      <ShareChoiceCard
        icon={SHARE_ICON_FILE_DOWN}
        label={t('library.export.file')}
        desc={t('sessions.share.fileImportDesc')}
        onClick={() => {
          closeModal();
          const inp = document.createElement('input');
          inp.type = 'file';
          const accept = ownFormatAccept('.cds');
          if (accept) inp.accept = accept;
          inp.onchange = () => {
            const file = inp.files?.[0];
            if (file) bringIn(file.name, () => importSessionFile(file, withAudio, into), done);
          };
          inp.click();
        }}
      />
      <ShareChoiceCard
        icon={SHARE_ICON_SHARE}
        label={t('newCard.share.label')}
        desc={t('newCard.share.desc')}
        onClick={() => setStep('key')}
      />
    </div>
  );
}

export function showImportSessionModal(ctx: AppContext, into: string | null, onImported: () => void): void {
  const { el, cleanup } = renderModalBody(
    <ImportSessionBody ctx={ctx} into={into} onImported={onImported} close={() => { closeModalOf(el); cleanup(); }} />,
  );
  showModal(t('sessions.share.importTitle'), el, [], { maxWidth: MODAL_W.m, onDismiss: cleanup });
}
