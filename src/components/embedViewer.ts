import type { EmbedEntry } from '../types';
import { detectPlatform, playerUrl, safeExternalUrl, IFRAME_DIMS } from '../services/embedService';
import { t } from '../services/i18nService';
import { modalMaxH } from '../services/zoomService';
import { showModal } from './modal';
import { pauseSound } from '../services/audioSession';

// ── Preview modal ─────────────────────────────────────────────────────────────
// Delegates the overlay/dialog/close/outside-click/Escape shell to the shared
// Preact modal (modal.tsx, 2026-08-26) instead of building its own — only the
// iframe-vs-error body is still hand-built here.

export function showEmbedModal(entry: EmbedEntry): void {
  const platform = detectPlatform(entry.url);
  const dims = platform ? IFRAME_DIMS[platform] : { width: '600px', height: '400px' };

  const body = document.createElement('div');
  body.className = 'flex-1 flex items-center justify-center';

  const player = playerUrl(entry);
  if (player) {
    // The player inside tells the page nothing of its play button: whatever
    // plays is paused as the window opens, which would hide its own button.
    pauseSound();
    const iframe = document.createElement('iframe');
    iframe.src = player;
    iframe.style.cssText = `width:100%;height:min(${dims.height}, calc(${modalMaxH(0.85)} - 80px));border:none;`;
    iframe.allow = 'autoplay; clipboard-write; encrypted-media; fullscreen; picture-in-picture';
    body.appendChild(iframe);
  } else {
    const msg = document.createElement('p');
    msg.className = 'text-sm text-dim';
    msg.textContent = t('embed.error');
    body.appendChild(msg);
    // The link itself still opens, where its address can be read.
    const href = safeExternalUrl(entry.url);
    if (href) {
      body.classList.add('flex-col', 'gap-2');
      const link = document.createElement('a');
      link.className = 'text-sm text-accent hover:underline';
      link.href = href;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = t('embed.open');
      body.appendChild(link);
    }
  }

  showModal(entry.title ?? entry.url, body, [], { maxWidth: dims.width, nameTitle: 'line', viewer: true });
}
