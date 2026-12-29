import { t } from '../../services/i18nService';
import { ChevronDownIcon } from '../../components/icons';
import { barCertainty, certaintyBlend, litBars } from '../recognition/certainty';
import type { LiveCardLook } from '../liveSession';

// ── What a live card says before the recognition has (2026-12-10) ────────────
// The mock-up the user kept (cadence-maquettes-confiance-v4, outside the repo):
// four signal bars where the open card had its pulsing dot — the trackers'
// certainty NOW that this is the tune playing (certainty.ts) — and, on the
// provisional name, a violet « Confirmation… » pill in place of the badge: it
// says what the app is doing, not what it thinks of the playing (« Probable »
// read as "you are playing it badly"). Violet: the app's "in progress", the
// open card's own frame, unlike any certainty level.

/** The bars' heights, shortest first (the mock-up's), in px. */
const HEIGHTS = { sm: [4, 6.5, 9, 12], lg: [5, 8.5, 12, 16] } as const;

/** The trackers' evidence of `tuneId` as four bars: lit only when it is their
 *  first tune (certainty.ts), coloured on the badge's palette at the certainty
 *  it stands for; dashed when they do not follow it at all — not known, which
 *  is not the same as nothing heard. The count says what the colour says, for
 *  whoever cannot tell the colours apart. */
export function EvidenceBars({ followed, tuneId, large = false }: {
  followed: LiveCardLook['followed'];
  tuneId: string;
  /** The picker's size. */
  large?: boolean;
}) {
  const at = followed.findIndex(f => f.candidate.tuneId === tuneId);
  const tracked = at >= 0;
  const evidence = at === 0 ? followed[0]!.evidence : 0;
  const lit = tracked ? litBars(evidence) : 0;
  const label = tracked ? t('sessions.certainty.bars', { n: lit }) : t('sessions.certainty.notFollowed');
  // A theme colour with another laid over it: the mix of the two in every
  // theme, and in every browser the app runs on (color-mix() needs Safari
  // 16.2, the floor is 15.4).
  const { from, over, amount } = certaintyBlend(barCertainty(evidence));
  const layer = `rgb(var(--color-${over}-ch) / ${amount.toFixed(3)})`;
  const lightStyle = { backgroundColor: `rgb(var(--color-${from}-ch))`, backgroundImage: `linear-gradient(${layer}, ${layer})` };
  const heights = HEIGHTS[large ? 'lg' : 'sm'];
  return (
    <span
      class={`inline-flex items-end shrink-0 ${large ? 'h-4 gap-[2px]' : 'h-3 gap-[1.5px] mx-0.5'}`}
      role="img"
      title={label}
      aria-label={label}
    >
      {heights.map((h, k) => (
        <span
          key={k}
          class={/* ui-ok: 1 px on a bar 2.5 px wide */ `block rounded-[1px] ${large ? 'w-[3.5px]' : 'w-[2.5px]'} ${
            !tracked ? 'outline-dashed outline-1 -outline-offset-1 outline-dim/70' : k < lit ? '' : 'bg-border'}`}
          style={{ height: `${h}px`, ...(tracked && k < lit ? lightStyle : {}) }}
        />
      ))}
    </span>
  );
}

/** The provisional name's pill: no level and no number — the recognition has
 *  not spoken yet. The word drops out on a narrow list like the badge's own
 *  (.detection-conf-word, styles.css), the spinner staying where the badge's
 *  percentage sits: right of the word (the user, 2026-12-10). The chevron when
 *  the picker opens from it. */
export function ProvisionalPill({ focus, chevron }: { focus: boolean; chevron: boolean }) {
  return (
    <span class={`${focus ? 'text-xs px-2.5 py-1' : 'text-2xs px-1.5 py-0.5'} rounded-full inline-flex items-center gap-1 bg-accent/15 text-accent ${
      chevron ? 'group-hover:brightness-110 transition-[filter]' : ''}`}>
      <span class="detection-conf-word">{t('sessions.certainty.waiting')}</span>
      {/* One line tall (both text sizes here have a 1rem line), as the badge's. */}
      <span class="h-4 inline-flex items-center" aria-hidden="true">
        <span class="w-2.5 h-2.5 rounded-full border-[1.5px] border-accent/30 border-t-accent animate-spin shrink-0" />
      </span>
      {chevron && <span class="flex items-center opacity-70"><ChevronDownIcon size={12} /></span>}
    </span>
  );
}
