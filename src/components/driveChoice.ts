import { showModal, closeModal } from './modal';
import { t } from '../services/i18nService';

/** Several data sets found on one Google account (duplicates an old bug left,
 *  2026-12-06): which one to bind to. Resolves to its file id, or null when
 *  cancelled. For Settings' connect and the welcome screen's restore alike —
 *  the press that answers is the gesture the second connect needs. */
export function chooseDriveData(candidates: Array<{ fileId: string; name: string | null }>): Promise<string | null> {
  return new Promise(resolve => {
    const body = document.createElement('div');
    body.className = 'space-y-2';
    const intro = document.createElement('p');
    intro.className = 'text-sm text-muted leading-relaxed';
    intro.textContent = t('settings.sync.choose.message');
    body.appendChild(intro);
    candidates.forEach((c, i) => {
      const btn = document.createElement('button');
      btn.className = 'btn-ghost text-sm w-full text-left';
      btn.textContent = c.name ?? t('settings.sync.choose.unnamed', { n: String(i + 1) });
      btn.onclick = () => { closeModal(); resolve(c.fileId); };
      body.appendChild(btn);
    });
    showModal(t('settings.sync.choose.title'), body, [
      { label: t('common.cancel'), onClick: () => { closeModal(); resolve(null); } },
    ], { dismissable: false });
  });
}
