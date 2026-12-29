import { useEffect, useState } from 'preact/hooks';
import { t } from '../../services/i18nService';
import { showModal, closeModalOf, updateTopModal, renderModalBody } from '../../components/modal';
import { copyText } from '../../services/fileTransfer';
import { exportDetectedTunesCSV, exportDetectedTunesTXT, detectedTunesTextReport, type DetectedTuneLine } from '../../services/analysisExport';
import { ShareChoiceCard, SHARE_ICON_CSV, SHARE_ICON_TXT, SHARE_ICON_CLIPBOARD } from './ShareSessionModal';

// ── Export the Detections tab's selection (2026-10-28) ───────────────────────
// The card library's export, minus the Cadence Cards package: a tune heard is
// often a tune with no card, and a set the same. Same title, same two levels —
// the formats, then TXT's two destinations — so a user who has exported cards
// has nothing to learn here.

function ExportDetectionsModal({ lines, close }: { lines: DetectedTuneLine[]; close: () => void }) {
  const [view, setView] = useState<'root' | 'txt'>('root');
  const [copied, setCopied] = useState<'no' | 'yes' | 'failed'>('no');

  useEffect(() => {
    if (view === 'txt') updateTopModal({ title: 'TXT', onBack: () => setView('root') });
    else updateTopModal({ title: t('library.exportSelected'), onBack: undefined });
  }, [view]);

  if (view === 'txt') {
    return (
      <div class="space-y-2">
        <ShareChoiceCard
          icon={SHARE_ICON_TXT}
          label={t('library.export.file')}
          desc={t('sessions.ranking.export.txtDesc')}
          onClick={() => { exportDetectedTunesTXT(lines); close(); }}
        />
        <ShareChoiceCard
          icon={SHARE_ICON_CLIPBOARD}
          label={copied === 'no' ? t('common.copyToClipboard') : t(copied === 'yes' ? 'common.copied' : 'common.copyFailed')}
          desc={t('common.copyToClipboardDesc')}
          onClick={() => {
            void copyText(detectedTunesTextReport(lines)).then(ok => {
              setCopied(ok ? 'yes' : 'failed');
              // A failure keeps the modal open: nothing reached the clipboard,
              // so closing would read as success.
              if (ok) setTimeout(close, 900);
            });
          }}
        />
      </div>
    );
  }

  return (
    <div class="space-y-2">
      <ShareChoiceCard
        icon={SHARE_ICON_CSV}
        label="CSV"
        desc={t('library.export.csvDesc')}
        onClick={() => { exportDetectedTunesCSV(lines); close(); }}
      />
      <ShareChoiceCard
        icon={SHARE_ICON_TXT}
        label="TXT"
        desc={t('sessions.ranking.export.txtDesc')}
        onClick={() => setView('txt')}
      />
    </div>
  );
}

export function showExportDetectionsModal(lines: DetectedTuneLine[]): void {
  // This window, not whichever is in front 900 ms after a copy.
  const { el, cleanup } = renderModalBody(<ExportDetectionsModal lines={lines} close={() => { closeModalOf(el); cleanup(); }} />);
  showModal(t('library.exportSelected'), el, [], { onDismiss: cleanup });
}
