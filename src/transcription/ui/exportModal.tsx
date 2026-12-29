import { useState } from 'preact/hooks';
import { t } from '../../services/i18nService';
import { showModal, closeModalOf, renderModalBody } from '../../components/modal';
import { copyText, downloadCadenceFile } from '../../services/fileTransfer';
import { ShareChoiceCard, SHARE_ICON_TXT, SHARE_ICON_CLIPBOARD } from '../../session/ui/ShareSessionModal';

// ── Exporting a transcription's ABC ──────────────────────────────────────────
// A file or the clipboard, as the detections' text is exported
// (ExportDetectionsModal.tsx — the user, 2026-11-28: "like elsewhere").

function ExportAbc({ text, fileName, close }: { text: string; fileName: string; close: () => void }) {
  const [copied, setCopied] = useState<'no' | 'yes' | 'failed'>('no');
  return (
    <div class="space-y-2">
      {/* A text file: the written page, as every text export's « Fichier »
          (2026-12-22, the user). */}
      <ShareChoiceCard
        icon={SHARE_ICON_TXT}
        label={t('library.export.file')}
        desc={t('transcription.export.fileDesc', { name: fileName })}
        onClick={() => { downloadCadenceFile(text, fileName); close(); }}
      />
      <ShareChoiceCard
        icon={SHARE_ICON_CLIPBOARD}
        label={copied === 'no' ? t('common.copyToClipboard') : t(copied === 'yes' ? 'common.copied' : 'common.copyFailed')}
        desc={t('common.copyToClipboardDesc')}
        onClick={() => {
          void copyText(text).then(ok => {
            setCopied(ok ? 'yes' : 'failed');
            // a failure keeps the dialog open: closing would read as success
            if (ok) setTimeout(close, 900);
          });
        }}
      />
    </div>
  );
}

export function showExportAbcModal(text: string, fileName: string): void {
  // This window, not whichever is in front 900 ms after a copy.
  const { el, cleanup } = renderModalBody(<ExportAbc text={text} fileName={fileName} close={() => { closeModalOf(el); cleanup(); }} />);
  showModal(t('transcription.menu.export'), el, [], { onDismiss: cleanup });
}
