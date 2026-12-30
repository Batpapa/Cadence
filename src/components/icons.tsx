import { render } from 'preact';
import type { ComponentType } from 'preact';
import { useEffect, useRef } from 'preact/hooks';
import { onLiveFrame } from './liveFrames';
import { PRESSABLE } from './pressable';

/** Renders a Preact icon component into a detached DOM element.
 *  For use in vanilla TS files that cannot use JSX syntax. */
export function iconElement(Comp: ComponentType<{ size?: number }>, size?: number): Element {
  const wrap = document.createElement('span');
  render(<Comp size={size} />, wrap);
  return wrap.firstElementChild ?? wrap;
}

/** HAL 9000-ish "recording in progress" marker: a pulsing outer ring plus a
 *  glowing solid core, instead of a flat dot. Shared between the header chrome
 *  and the Modules page module-picker card so both stay visually identical. */
export function RecordingPulseDot({ size = 12, onClick, title, class: className = '' }: {
  size?: number; onClick?: () => void; title?: string; class?: string;
}) {
  const c = size / 2;
  const coreR = size * 0.22;
  const ringR = size * 0.36;
  const ring = useRef<SVGCircleElement>(null);
  // Plain SVG, not stacked absolutely-positioned/translated <span>s: a circle's
  // center is just its cx/cy, so animating only `r` can never drift
  // off-center. An earlier attempt centering divs via `translate(-50%,-50%)`
  // broke because Tailwind's `animate-ping` keyframe hardcodes
  // `transform: scale(2)`, which clobbers any translate sharing that same
  // `transform` property mid-animation. By hand, not by SMIL, which draws at
  // every frame of the screen (liveFrames.ts).
  useEffect(() => onLiveFrame('dot', ms => {
    const at = (ms % 1400) / 1400;
    ring.current?.setAttribute('r', (ringR + (size * 0.62 - ringR) * at).toFixed(2));
    ring.current?.setAttribute('opacity', (0.8 * (1 - at)).toFixed(3));
  }), [size]);
  return (
    <span
      class={`inline-flex shrink-0 ${onClick ? 'pointer-events-auto cursor-pointer' : ''} ${className}`}
      title={title}
      {...(onClick ? PRESSABLE : {})}
      onClick={onClick}
    >
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} style={{ overflow: 'visible' }}>
        <circle ref={ring} cx={c} cy={c} r={ringR} class="fill-none stroke-danger" stroke-width="1" />
        <circle cx={c} cy={c} r={coreR} class="fill-danger" style={{ filter: 'drop-shadow(0 0 2px rgb(var(--color-danger-ch)))' }} />
      </svg>
    </span>
  );
}

export function TrashIcon({ size = 14 }: { size?: number }) {
  return (
    <svg viewBox="0 0 16 16" width={size} height={size} fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
      <path d="M2 4h12"/>
      <path d="M5 4V2.5a.5.5 0 0 1 .5-.5h5a.5.5 0 0 1 .5.5V4"/>
      <path d="M3.5 4l.9 9a.5.5 0 0 0 .5.5h6.2a.5.5 0 0 0 .5-.5l.9-9"/>
      <path d="M6.5 7v4M9.5 7v4"/>
    </svg>
  );
}

export function HelpIcon({ size = 14 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      <circle cx="12" cy="12" r="10"/>
      <path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/>
      <line x1="12" y1="17" x2="12.01" y2="17"/>
    </svg>
  );
}

export function ExternalLinkIcon({ size = 10 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>
      <polyline points="15 3 21 3 21 9"/>
      <line x1="10" y1="14" x2="21" y2="3"/>
    </svg>
  );
}

export function TuningForkIcon({ size = 14 }: { size?: number }) {
  return (
    <svg viewBox="0 0 16 16" width={size} height={size} fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
      <path d="M5.5 2v5.5a2.5 2.5 0 0 0 5 0V2"/>
      <path d="M8 10.5v3.5"/>
    </svg>
  );
}

export function ShareIcon({ size = 14 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      <circle cx="18" cy="5" r="3"/>
      <circle cx="6" cy="12" r="3"/>
      <circle cx="18" cy="19" r="3"/>
      <line x1="8.59" y1="13.51" x2="15.42" y2="17.49"/>
      <line x1="15.41" y1="6.51" x2="8.59" y2="10.49"/>
    </svg>
  );
}

/** The real brand mark: white glyph on WhatsApp green (#25D366), NOT
 *  `currentColor` like every other icon in this file. Two reasons it is the
 *  exception. A logo in the wrong colour reads as a knock-off, and this one is
 *  a promise about where the link goes. And the badge is what makes the row
 *  legible at a glance — a monochrome outline at this size is just a speech
 *  bubble. Fixed colours in both themes, same reasoning as the QR plate.
 *
 *  The 32-unit box is the badge; the 24-unit glyph is centred inside it at
 *  21/24 scale, hence translate(5.5) with (32 - 21) / 2 = 5.5. */
export function WhatsAppIcon({ size = 14 }: { size?: number }) {
  return (
    <svg viewBox="0 0 32 32" width={size} height={size} aria-hidden="true">
      <circle cx="16" cy="16" r="16" fill="#25D366" />
      <g transform="translate(5.5 5.5) scale(0.875)">
        <path fill="#fff" d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 0 1-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 0 1-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 0 1 2.893 6.994c-.003 5.45-4.437 9.884-9.885 9.884m8.413-18.297A11.815 11.815 0 0 0 12.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 0 0 5.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 0 0-3.48-8.413z"/>
      </g>
    </svg>
  );
}

/** The Google Play mark, in its own four colours — same exception as
 *  WhatsAppIcon above: a brand logo is a promise about where the link goes, and
 *  in monochrome it is just a "play" triangle. Simple Icons' "googleplay"
 *  outline, its four sub-paths split apart to colour each one: left blue, top
 *  green, tip yellow, bottom red, as on the store's own logo. */
export function GooglePlayIcon({ size = 14 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} aria-hidden="true">
      <path fill="#00A0FF" d="M1.337.924a1.486 1.486 0 0 0-.112.568v21.017c0 .217.045.419.124.6l11.155-11.087L1.337.924z"/>
      <path fill="#00D26A" d="M13.544 10.989l3.258-3.238L3.45.195a1.466 1.466 0 0 0-.946-.179l11.04 10.973z"/>
      <path fill="#FFC400" d="M22.018 13.298l-3.919 2.218-3.515-3.493 3.543-3.521 3.891 2.202a1.49 1.49 0 0 1 0 2.594z"/>
      <path fill="#FF3A44" d="M13.544 13.056l-11 10.933c.298.036.612-.016.906-.183l13.324-7.54-3.23-3.21z"/>
    </svg>
  );
}

export function WarningTriangleIcon({ size = 14 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      <path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/>
      <line x1="12" y1="9" x2="12" y2="13"/>
      <line x1="12" y1="17" x2="12.01" y2="17"/>
    </svg>
  );
}

export function PlusIcon({ size = 14 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      <line x1="12" y1="5" x2="12" y2="19"/>
      <line x1="5" y1="12" x2="19" y2="12"/>
    </svg>
  );
}

/** PlusIcon's other half: a stepper's −. */
export function MinusIcon({ size = 14 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      <line x1="5" y1="12" x2="19" y2="12"/>
    </svg>
  );
}

export function HomeIcon({ size = 14 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
      <path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>
      <polyline points="9 22 9 12 15 12 15 22"/>
    </svg>
  );
}

/** Magic wand — smart edit, on Home. */
export function WandIcon({ size = 14 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
      <path d="m21.64 3.64-1.28-1.28a1.21 1.21 0 0 0-1.72 0L2.36 18.64a1.21 1.21 0 0 0 0 1.72l1.28 1.28a1.2 1.2 0 0 0 1.72 0L21.64 5.36a1.2 1.2 0 0 0 0-1.72"/>
      <path d="m14 7 3 3"/>
      <path d="M5 6v4M19 14v4M10 2v2M7 8H3M21 16h-4M11 3H9"/>
    </svg>
  );
}

export function LibraryIcon({ size = 14 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
      <line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/>
      <line x1="3" y1="6" x2="3.01" y2="6"/><line x1="3" y1="12" x2="3.01" y2="12"/><line x1="3" y1="18" x2="3.01" y2="18"/>
    </svg>
  );
}

export function FolderIcon({ size = 12 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
      <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
    </svg>
  );
}

export function SearchIcon({ size = 14 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      <circle cx="11" cy="11" r="8"/>
      <line x1="21" y1="21" x2="16.65" y2="16.65"/>
    </svg>
  );
}

export function SettingsIcon({ size = 14 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      <circle cx="12" cy="12" r="3"/>
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>
    </svg>
  );
}

export function CloudUpIcon({ size = 13 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      <polyline points="16 16 12 12 8 16"/>
      <line x1="12" y1="12" x2="12" y2="21"/>
      <path d="M20.39 18.39A5 5 0 0 0 18 9h-1.26A8 8 0 1 0 3 16.3"/>
    </svg>
  );
}

export function CloudDownIcon({ size = 13 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      <polyline points="8 17 12 21 16 17"/>
      <line x1="12" y1="12" x2="12" y2="21"/>
      <path d="M20.88 18.09A5 5 0 0 0 18 9h-1.26A8 8 0 1 0 3 16.29"/>
    </svg>
  );
}

/** A plain filled cloud, small enough to sit on another glyph as a badge:
 *  "this is on Drive, not here". */
export function CloudIcon({ size = 13 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="currentColor" aria-hidden="true">
      <path d="M18 10h-1.26A8 8 0 1 0 9 20h9a5 5 0 0 0 0-10z"/>
    </svg>
  );
}

export function ChevronDownIcon({ size = 10 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
      <polyline points="6 9 12 15 18 9"/>
    </svg>
  );
}

/** Previous in a list — an analysis's neighbours in its folder. Not the
 *  arrows: ← → are back and forward in the header. */
export function ChevronLeftIcon({ size = 10 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
      <polyline points="15 6 9 12 15 18"/>
    </svg>
  );
}

export function ChevronRightIcon({ size = 10 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
      <polyline points="9 6 15 12 9 18"/>
    </svg>
  );
}

/** Language. */
export function GlobeIcon({ size = 14 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      <circle cx="12" cy="12" r="10"/>
      <line x1="2" y1="12" x2="22" y2="12"/>
      <path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/>
    </svg>
  );
}

/** Theme: a circle half light, half dark. */
export function ThemeIcon({ size = 14 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      <circle cx="12" cy="12" r="10"/>
      <path d="M12 2a10 10 0 0 1 0 20z" fill="currentColor"/>
    </svg>
  );
}

export function CheckIcon({ size = 11 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
      <polyline points="20 6 9 17 4 12"/>
    </svg>
  );
}

/** `glyph`: the same drawing as an icon among the 24-unit glyphs — `size` is
 *  then its WIDTH. The full mark only fills a flat band of its square box, in
 *  hairlines (3.3 of 154 units): at menu size it came out as a faint smudge
 *  next to the gear (2026-10-23). Cropped to the drawing (bounding box
 *  measured in Chromium, plus half the heavier stroke) and drawn at a stroke
 *  that lands near the other icons' 1.5 px. */
export function CadenceLogo({ size = 22, glyph = false }: { size?: number; glyph?: boolean }) {
  return (
    <svg
      viewBox={glyph ? '2.5 33.5 149 86.5' : '0 0 154 154'}
      width={size}
      height={glyph ? Math.round(size * 86.5 / 149) : size}
      fill="none"
      stroke="currentColor"
      stroke-width={glyph ? 9 : 3.3}
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <g transform="translate(-27.564509,-147.72464)">
        <path d="m 34.938038,224.24193 h 10.133205 c 1.692805,0.10418 2.467388,2.8912 3.546623,2.91329 2.519211,0.059 5.745988,-14.81212 8.23323,-14.69314 4.502632,-0.13544 4.030544,32.52667 8.866558,32.55292 4.826937,0.1718 2.180009,-18.57973 8.106564,-38.88618 4.102301,-11.90735 14.733752,-17.72954 24.461728,-19.40917 10.274454,-1.57623 18.489864,1.90532 26.287504,7.83787" />
        <path d="m 98.480177,220.92875 c 0.911732,-3.01425 2.599123,-5.4052 6.607143,-5.32315 5.03033,0.18731 8.56327,3.7084 8.82115,9.29411 0.10954,4.84835 -3.36941,9.73281 -9.25204,10.8233 -6.81755,0.98296 -15.452109,-2.92859 -17.514598,-13.7119 -1.710174,-14.80596 11.955842,-20.09785 18.376398,-20.042 12.17048,0.0505 23.53117,10.26188 23.26864,23.84318 -0.18698,16.28832 -15.16462,23.78684 -23.20916,23.95198 -11.725849,0.41409 -21.101004,-7.15282 -27.113393,-16.75287" />
        <path d="m 174.01374,224.85436 h -10.1332 c -1.69281,-0.10418 -2.46739,-2.8912 -3.54663,-2.91329 -2.51921,-0.059 -5.74599,14.81212 -8.23323,14.69314 -4.50263,0.13544 -4.03054,-32.52667 -8.86655,-32.55292 -4.82694,-0.1718 -2.18001,18.57973 -8.10657,38.88618 -4.1023,11.90735 -14.73375,17.72954 -24.46172,19.40917 -10.27446,1.57623 -18.489872,-1.90532 -26.287512,-7.83787" />
      </g>
    </svg>
  );
}

export function SortAlphaIcon({ size = 14 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} stroke="none" fill="currentColor">
      <text x="12" y="17" font-size="16" font-weight="700" text-anchor="middle" font-family="IBM Plex Mono, monospace">AZ</text>
    </svg>
  );
}

export function ClockIcon({ size = 14 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
      <circle cx="12" cy="12" r="9"/>
      <polyline points="12 7 12 12 16 14"/>
    </svg>
  );
}

/** A closed-but-not-yet-finalized detection: the Viterbi decoder could still
 *  retract or revise it as later windows arrive. See DetectionCard.tsx's
 *  "pending" state. */
export function HourglassIcon({ size = 14 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
      <path d="M6 2h12"/>
      <path d="M6 22h12"/>
      <path d="M6 2c0 5 5 6 6 8 1-2 6-3 6-8"/>
      <path d="M6 22c0-5 5-6 6-8 1 2 6 3 6 8"/>
    </svg>
  );
}

/** The glyph a native date field shows at its right (Material's
 *  "calendar_today", Apache 2.0), so the app's own date field reads as the
 *  field it replaced (components/dateField.tsx). Solid, unlike the stroked
 *  icons around it, because the native one is. */
export function CalendarFieldIcon({ size = 14 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="currentColor">
      <path d="M19 4h-1V2h-2v2H8V2H6v2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2zm0 16H5V10h14v10z"/>
    </svg>
  );
}

export function CalendarPlusIcon({ size = 14 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
      <rect x="3" y="4" width="18" height="17" rx="2"/>
      <line x1="3" y1="9" x2="21" y2="9"/>
      <line x1="8" y1="2" x2="8" y2="6"/>
      <line x1="16" y1="2" x2="16" y2="6"/>
      <line x1="12" y1="13" x2="12" y2="18"/>
      <line x1="9.5" y1="15.5" x2="14.5" y2="15.5"/>
    </svg>
  );
}

export function StarIcon({ size = 14, filled = false }: { size?: number; filled?: boolean }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill={filled ? 'currentColor' : 'none'} stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
      <polygon points="12 2.5 15.1 8.6 22 9.6 17 14.4 18.2 21.2 12 17.9 5.8 21.2 7 14.4 2 9.6 8.9 8.6 12 2.5"/>
    </svg>
  );
}

export function HeartIcon({ size = 14, filled = false }: { size?: number; filled?: boolean }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill={filled ? 'currentColor' : 'none'} stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
      <path d="M12 21s-7.5-4.6-10.2-9.1C.2 8.9 1.5 5 5.2 4.2c2.1-.5 4.1.5 5.3 2.3l1.5 2.1 1.5-2.1c1.2-1.8 3.2-2.8 5.3-2.3 3.7.8 5 4.7 3.4 7.7C19.5 16.4 12 21 12 21z"/>
    </svg>
  );
}

/** Like iconElement, but for StarIcon's extra `filled` prop — a vanilla-TS
 *  caller can't pass it through iconElement's size-only signature. */
export function starIconElement(filled: boolean, size = 13): Element {
  const wrap = document.createElement('span');
  render(<StarIcon size={size} filled={filled} />, wrap);
  return wrap.firstElementChild ?? wrap;
}

/** The Transcription module: a sound becoming a note — the waveform's bars on
 *  the left, a quaver on the right. */
export function TranscribeIcon({ size = 14 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
      <line x1="2" y1="10" x2="2" y2="14"/>
      <line x1="5" y1="6" x2="5" y2="18"/>
      <line x1="8" y1="9" x2="8" y2="15"/>
      <path d="M15 18V5l6 2"/>
      <circle cx="13" cy="18" r="2.2"/>
    </svg>
  );
}

/** Aligning the bars on a note (the Transcription module, 2026-11-28): a bar
 *  line drawn up to a note head, an arrow bringing it there. */
export function AlignBarIcon({ size = 14 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
      <line x1="13" y1="4" x2="13" y2="20"/>
      <circle cx="18" cy="15" r="2.4"/>
      <path d="M20.4 15V6"/>
      <path d="M3 12h6M6.5 9.5 9 12l-2.5 2.5"/>
    </svg>
  );
}

/** Transposing (the editor's tool): the tuning fork of the transposition,
 *  chevrons up and down beside it (the user, 2026-12-29). */
export function TransposeIcon({ size = 14 }: { size?: number }) {
  return (
    <svg viewBox="0 0 16 16" width={size} height={size} fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
      <path d="M1.8 2v5.5a2.5 2.5 0 0 0 5 0V2"/>
      <path d="M4.3 10.5v3.5"/>
      <path d="M10.2 6l2.2-2.2L14.6 6M10.2 10l2.2 2.2 2.2-2.2"/>
    </svg>
  );
}

export function MusicNoteIcon({ size = 12 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      <path d="M9 18V5l12-2v13"/>
      <circle cx="6" cy="18" r="3"/>
      <circle cx="18" cy="16" r="3"/>
    </svg>
  );
}

/** A score with a cursor running through it — the score following the
 *  recording (session/ui/ScoreFollowView.tsx), told apart from the plain
 *  score's note. */
export function ScoreFollowIcon({ size = 12 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round">
      <path d="M2 7h20M2 12h20M2 17h20" opacity=".55"/>
      <path d="M15 3v18" stroke-width="2.6"/>
      <ellipse cx="8.5" cy="14.5" rx="2.6" ry="2" fill="currentColor" stroke="none" transform="rotate(-20 8.5 14.5)"/>
      <path d="M10.9 14V6.5" stroke-width="1.8"/>
    </svg>
  );
}

export function GaugeIcon({ size = 14 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
      <path d="M4 14a8 8 0 1 1 16 0"/>
      <line x1="12" y1="14" x2="16" y2="8"/>
      <path d="M4 18h16"/>
    </svg>
  );
}

export function FlameIcon({ size = 14 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
      <path d="M12 2c1 4-4 6-4 10a4 4 0 0 0 8 .5C16 9 13 7 12 2z"/>
      <path d="M12 22a6 6 0 0 0 6-6c0-1.5-.5-3-1.5-4"/>
      <path d="M12 22a6 6 0 0 1-6-6c0-1.5.5-3 1.5-4"/>
    </svg>
  );
}

export function ScatterPlotIcon({ size = 14 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
      <path d="M3 3v18h18"/>
      <circle cx="9" cy="8" r="1.4" fill="currentColor" stroke="none"/>
      <circle cx="13" cy="13" r="1.4" fill="currentColor" stroke="none"/>
      <circle cx="7.5" cy="15" r="1.4" fill="currentColor" stroke="none"/>
      <circle cx="17" cy="16" r="1.4" fill="currentColor" stroke="none"/>
      <circle cx="18" cy="7" r="1.4" fill="currentColor" stroke="none"/>
    </svg>
  );
}

// Two overlapping circles — intersection filled solid (AND)
export function VennAndIcon({ size = 12 }: { size?: number }) {
  return (
    <svg viewBox="0 0 20 14" width={size} height={size} fill="none">
      <circle cx="7" cy="7" r="5.5" stroke="currentColor" stroke-width="1.2"/>
      <circle cx="13" cy="7" r="5.5" stroke="currentColor" stroke-width="1.2"/>
      <path d="M10 2.4 A5.5 5.5 0 0 1 10 11.6 A5.5 5.5 0 0 1 10 2.4Z" style="fill:currentColor;fill-opacity:0.5"/>
    </svg>
  );
}

// Two overlapping circles — union filled as single path (OR)
export function VennOrIcon({ size = 12 }: { size?: number }) {
  return (
    <svg viewBox="0 0 20 14" width={size} height={size} fill="none">
      <path d="M10 2.4 A5.5 5.5 0 1 0 10 11.6 A5.5 5.5 0 1 0 10 2.4Z" style="fill:currentColor;fill-opacity:0.5"/>
      <circle cx="7" cy="7" r="5.5" stroke="currentColor" stroke-width="1.2"/>
      <circle cx="13" cy="7" r="5.5" stroke="currentColor" stroke-width="1.2"/>
    </svg>
  );
}

/** The left and right arrows of every control — never the ← → ‹ › characters:
 *  a phone draws those in a font, or as emoji, at a size and weight of its own
 *  (the user's rule). */
export function ArrowLeftIcon({ size = 14 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      <polyline points="15 18 9 12 15 6"/>
    </svg>
  );
}

export function ArrowRightIcon({ size = 14 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      <polyline points="9 18 15 12 9 6"/>
    </svg>
  );
}

/** ArrowRightIcon against a bar: to the end — the latest tune of an import
 *  (the Focus view). Not the ⏭ glyph: drawn, as every arrow is. */
export function SkipToEndIcon({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      <polyline points="7 18 13 12 7 6"/>
      <line x1="17" y1="6" x2="17" y2="18"/>
    </svg>
  );
}

export function ResetIcon({ size = 13 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/>
      <path d="M3 3v5h5"/>
    </svg>
  );
}

/** A horseshoe magnet — a bound clicking onto the marks near it (the bound
 *  editor's snapping). */
export function MagnetIcon({ size = 13 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      <path d="M5 3h4v8a3 3 0 0 0 6 0V3h4v8a7 7 0 0 1-14 0z"/>
      <path d="M5 7.5h4M15 7.5h4"/>
    </svg>
  );
}

/** A wrench — "something here is broken and can be put right". */
export function WrenchIcon({ size = 12 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>
    </svg>
  );
}

/** A pushpin — "keep this one ticked for the next time". Used by the deck
 *  choice modal for the third state of a deck row, and by the modules page to
 *  pin one module to the navigation bars (`filled` = pinned, so the state
 *  reads without colour alone). */
export function PinIcon({ size = 12, filled = false }: { size?: number; filled?: boolean }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill={filled ? 'currentColor' : 'none'} stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      <path d="M12 17v5"/>
      <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/>
    </svg>
  );
}

/** Corners pushing outward — "give this the whole page". */
export function ExpandIcon({ size = 14 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      <path d="M15 3h6v6"/>
      <path d="M9 21H3v-6"/>
      <path d="M21 3l-7 7"/>
      <path d="M3 21l7-7"/>
    </svg>
  );
}

/** The same corners pulled back in — the way out of the expanded state. */
export function CollapseIcon({ size = 14 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      <path d="M14 10h6V4"/>
      <path d="M10 14H4v6"/>
      <path d="M21 3l-7 7"/>
      <path d="M3 21l7-7"/>
    </svg>
  );
}

// ── The four swing settings ───────────────────────────────────────────────────
// A rhythm, and beside it a gauge of three bars: how MUCH it swings.
//
// Redrawn 2026-10-22, at the user's request, after a tester pressed once, heard
// the tune swing and saw nothing change: the light 3:2 wore the straight pair's
// glyph (2026-09-21, because a third rhythm drawn at 15 px could not be told
// from the triplet), and the lit chip alone did not say it. The setting is an
// indication of feel, not a notation — "swing de 72 %" has no written form — so
// the three swung settings share the triplet's rhythm, and the gauge counts.
// Straight keeps its beamed pair and an empty gauge: same width in every state,
// so the chip does not shift under the thumb as it cycles.
//
// Shared geometry, so the four read as one family: heads on the same line,
// stems the same height, the same weight throughout.
const NOTE_HEAD = { cy: 16.5, rx: 2.8, ry: 2.1 };
const STEM_TOP = 5.5;
/** Wider than the 24 of the other glyphs: the notes keep their 24, the gauge
 *  takes the rest. */
const SWING_VIEW_W = 33;
/** The gauge's bars, rising like a signal meter, their feet on the heads' line. */
const SWING_BARS = [{ x: 23, h: 5 }, { x: 26.6, h: 8.5 }, { x: 30.2, h: 12 }];
const SWING_BAR_FOOT = NOTE_HEAD.cy + NOTE_HEAD.ry;

function SwingGlyph({ size, level }: { size: number; level: 0 | 1 | 2 | 3 }) {
  return (
    <svg viewBox={`0 0 ${SWING_VIEW_W} 24`} width={Math.round(size * SWING_VIEW_W / 24)} height={size} fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round">
      <ellipse cx="5" cy={NOTE_HEAD.cy} rx={NOTE_HEAD.rx} ry={NOTE_HEAD.ry} fill="currentColor" stroke="none" />
      <ellipse cx="15" cy={NOTE_HEAD.cy} rx={NOTE_HEAD.rx} ry={NOTE_HEAD.ry} fill="currentColor" stroke="none" />
      {level === 0 ? (
        // Two quavers under one beam: played as written.
        <>
          <path d={`M7.6 ${NOTE_HEAD.cy}V${STEM_TOP}M17.6 ${NOTE_HEAD.cy}V${STEM_TOP}`} />
          <path d={`M7.6 ${STEM_TOP}h10`} stroke-width="2.6" />
        </>
      ) : (
        // A crotchet and a quaver under a 3: the swung pair.
        <>
          <path d={`M7.6 ${NOTE_HEAD.cy}V8M17.6 ${NOTE_HEAD.cy}V8`} />
          <path d="M17.6 8c2.2 1 3.2 2.2 3.2 4" />
          <text x="11" y="6" text-anchor="middle" font-size="8" font-weight="600" font-family="Georgia, serif" fill="currentColor" stroke="none">3</text>
        </>
      )}
      {SWING_BARS.map((b, i) => (
        <rect x={b.x} y={SWING_BAR_FOOT - b.h} width="2.2" height={b.h} rx="0.6"
          fill="currentColor" stroke="none" opacity={i < level ? 1 : 0.3} />
      ))}
    </svg>
  );
}

/** Straight: the beamed pair, the gauge empty. */
export function SwingStraightIcon({ size = 14 }: { size?: number }) {
  return <SwingGlyph size={size} level={0} />;
}

/** Light swing: one bar of three. */
export function SwingLightIcon({ size = 14 }: { size?: number }) {
  return <SwingGlyph size={size} level={1} />;
}

/** Medium swing: two bars of three. */
export function SwingMediumIcon({ size = 14 }: { size?: number }) {
  return <SwingGlyph size={size} level={2} />;
}

/** Strong swing: the gauge full. */
export function SwingStrongIcon({ size = 14 }: { size?: number }) {
  return <SwingGlyph size={size} level={3} />;
}

/** A metronome: the case, and the pendulum caught off centre. */
export function MetronomeIcon({ size = 14 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
      <path d="M10 3h4l5 18H5z"/>
      <path d="M15 8l-6 8"/>
    </svg>
  );
}

/** "Put this clip on the card": the same waveform as below, cut short to make
 *  room for a plus. A pair with ClipAttachedIcon — one asks, the other answers,
 *  and they have to read as the same object in two states.
 *
 *  Drawn edge to edge (y 4→20, x 2→23) and at stroke-width 2, to carry the same
 *  optical weight as playbackIcons' download, which is what it sits beside. A
 *  first version kept to the middle third of the box and read as a smaller
 *  icon at the same nominal size — the box is not what the eye measures. */
export function AddClipIcon({ size = 14 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
      <line x1="2"  y1="9"  x2="2"  y2="15"/>
      <line x1="6"  y1="4"  x2="6"  y2="20"/>
      <line x1="10" y1="7"  x2="10" y2="17"/>
      <line x1="18" y1="7"  x2="18" y2="17"/>
      <line x1="13" y1="12" x2="23" y2="12"/>
    </svg>
  );
}

/** The clip is already on the card. Same waveform, a tick instead of a plus. */
export function ClipAttachedIcon({ size = 14 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      <line x1="2"  y1="9"  x2="2"  y2="15"/>
      <line x1="6"  y1="4"  x2="6"  y2="20"/>
      <line x1="10" y1="7"  x2="10" y2="17"/>
      <polyline points="13 13 16.5 16.5 23 7"/>
    </svg>
  );
}

export function WaveformIcon({ size = 14 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round">
      <line x1="3"  y1="10" x2="3"  y2="14"/>
      <line x1="6"  y1="7"  x2="6"  y2="17"/>
      <line x1="9"  y1="4"  x2="9"  y2="20"/>
      <line x1="12" y1="2"  x2="12" y2="22"/>
      <line x1="15" y1="5"  x2="15" y2="19"/>
      <line x1="18" y1="8"  x2="18" y2="16"/>
      <line x1="21" y1="10" x2="21" y2="14"/>
    </svg>
  );
}

export function FileAudioIcon({ size = 12 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/>
      <polyline points="14 2 14 8 20 8"/>
      <path d="M9 16v-3l3 1v3"/>
      <circle cx="8" cy="17" r="1.2" fill="currentColor" stroke="none"/>
      <circle cx="11" cy="18" r="1.2" fill="currentColor" stroke="none"/>
    </svg>
  );
}

/** Two chain links — two sets joined by hand across a silence; UnlinkIcon is
 *  its pair (2026-10-20: it used to stand for decks and for an import from a
 *  link, which now show DeckAddIcon and ExternalLinkIcon). */
export function LinkIcon({ size = 12 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
      <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/>
      <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>
    </svg>
  );
}

export function FileIcon({ size = 14 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/>
      <polyline points="14 2 14 8 20 8"/>
    </svg>
  );
}

/** A written page — an analysis's notes. FileIcon plus its lines, which is
 *  what tells "something written" apart from "a file". */
export function NotesIcon({ size = 14 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/>
      <polyline points="14 2 14 8 20 8"/>
      <line x1="8" y1="13" x2="16" y2="13"/>
      <line x1="8" y1="17" x2="14" y2="17"/>
    </svg>
  );
}

export function ClipboardIcon({ size = 14 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
      <rect x="8" y="2" width="8" height="4" rx="1"/>
      <path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/>
    </svg>
  );
}

export function ImportTrayIcon({ size = 13 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
      <polyline points="7 10 12 15 17 10"/>
      <line x1="12" y1="3" x2="12" y2="15"/>
    </svg>
  );
}

/** The tray's reverse: a file going up — loading one into the app. */
export function UploadIcon({ size = 14 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
      <polyline points="17 8 12 3 7 8"/>
      <line x1="12" y1="3" x2="12" y2="15"/>
    </svg>
  );
}

/** A spreadsheet grid — the CSV row of every export window (2026-12-22: was
 *  drawn twice, in library.tsx and ShareSessionModal.tsx). */
export function CsvIcon({ size = 14 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
      <rect x="3" y="3" width="18" height="18" rx="2"/>
      <line x1="3" y1="9" x2="21" y2="9"/>
      <line x1="3" y1="15" x2="21" y2="15"/>
      <line x1="9" y1="9" x2="9" y2="21"/>
    </svg>
  );
}

/** Scissors — an analysis's clips, cut out of its recording. */
export function ScissorsIcon({ size = 14 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
      <circle cx="6" cy="6" r="3"/>
      <circle cx="6" cy="18" r="3"/>
      <line x1="20" y1="4" x2="8.12" y2="15.88"/>
      <line x1="14.47" y1="14.48" x2="20" y2="20"/>
      <line x1="8.12" y1="8.12" x2="12" y2="12"/>
    </svg>
  );
}

export function CopyIcon({ size = 14 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
      <rect x="9" y="9" width="12" height="12" rx="2"/>
      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>
    </svg>
  );
}

export function LogoutIcon({ size = 14 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
      <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/>
      <polyline points="16 17 21 12 16 7"/>
      <line x1="21" y1="12" x2="9" y2="12"/>
    </svg>
  );
}

export function ModulesIcon({ size = 14 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
      <rect x="3" y="3" width="7" height="7" rx="1.2"/>
      <rect x="14" y="3" width="7" height="7" rx="1.2"/>
      <rect x="3" y="14" width="7" height="7" rx="1.2"/>
      <rect x="14" y="14" width="7" height="7" rx="1.2"/>
    </svg>
  );
}

export function MicIcon({ size = 14 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      <rect x="9" y="2" width="6" height="11" rx="3"/>
      <path d="M19 10a7 7 0 0 1-14 0"/>
      <line x1="12" y1="19" x2="12" y2="22"/>
      <line x1="8" y1="22" x2="16" y2="22"/>
    </svg>
  );
}

/** The device's own sound — a screen with sound coming out of it. Deliberately
 *  NOT a browser-tab glyph: what this source captures may be a tab, a window,
 *  or the whole machine's output, and the screen reads as all three. */
export function DeviceAudioIcon({ size = 14 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
      <rect x="2" y="4" width="14" height="10" rx="1.5"/>
      <line x1="6" y1="18" x2="12" y2="18"/>
      <line x1="9" y1="14" x2="9" y2="18"/>
      <path d="M18.5 9.2a3 3 0 0 1 0 4.6"/>
      <path d="M21 6.8a6.5 6.5 0 0 1 0 9.4"/>
    </svg>
  );
}

/** ⋮ — the header's overflow menu. */
export function MoreVerticalIcon({ size = 14 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="currentColor" aria-hidden="true">
      <circle cx="12" cy="5" r="1.9"/>
      <circle cx="12" cy="12" r="1.9"/>
      <circle cx="12" cy="19" r="1.9"/>
    </svg>
  );
}

export function PanelLeftIcon({ size = 14 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
      <rect x="3" y="3" width="18" height="18" rx="2"/>
      <path d="M9 3v18"/>
    </svg>
  );
}

/** Rising line with a corner arrow — the trending module, everywhere it is
 *  named: the welcome screen's feature list, the module card, its own header,
 *  and the pinned shortcut.
 *
 *  It used to be the flame on the module and this only on the welcome screen.
 *  The flame said "hot", which is a mood; this says "going up", which is what
 *  the module actually measures — the tunes gaining tunebooks fastest. The
 *  user picked it for that reason (2026-09-10). FlameIcon stays where it still
 *  means intensity: the library's difficulty sort. */
export function TrendIcon({ size = 14 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
      <polyline points="22 7 13.5 15.5 8.5 10.5 2 17"/>
      <polyline points="16 7 22 7 22 13"/>
    </svg>
  );
}

/** A screen taking an arrow in — "put this on your device", distinct from
 *  ImportTrayIcon's plain download tray (which already means "import data").
 *  Deliberately near-square rather than tall: a portrait rectangle reads as a
 *  phone specifically, and this offer is for desktops too. */
export function InstallIcon({ size = 14 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
      <rect x="4" y="3" width="16" height="18" rx="2"/>
      <path d="M12 7v8"/>
      <polyline points="9 12 12 15 15 12"/>
    </svg>
  );
}

export function UpdateIcon({ size = 14 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
      <path d="M20 12a8 8 0 1 1-2.34-5.66"/>
      <polyline points="20 4 20 8.5 15.5 8.5"/>
    </svg>
  );
}

export function GithubIcon({ size = 12 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.07-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82a7.4 7.4 0 0 1 2-.27c.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.15 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A7.99 7.99 0 0 0 16 8c0-4.42-3.58-8-8-8Z"/>
    </svg>
  );
}

// ── Study strategies ──────────────────────────────────────────────────────────
// One per StudyStrategy. Sized by their two callers: 20px in the strategy
// picker's tiles, 15px in the study header. The colour comes from the caller
// via currentColor (see STRATEGY_ICONS in studyModal.tsx).

/** Five pips on a die — a uniform draw. */
export function DiceIcon({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
      <rect x="2" y="2" width="20" height="20" rx="4"/>
      <circle cx="8.5" cy="8.5" r="1.5" fill="currentColor" stroke="none"/>
      <circle cx="15.5" cy="8.5" r="1.5" fill="currentColor" stroke="none"/>
      <circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none"/>
      <circle cx="8.5" cy="15.5" r="1.5" fill="currentColor" stroke="none"/>
      <circle cx="15.5" cy="15.5" r="1.5" fill="currentColor" stroke="none"/>
    </svg>
  );
}

/** Concentric rings on a filled centre — always the single best card. */
export function BullseyeIcon({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
      <circle cx="12" cy="12" r="10"/>
      <circle cx="12" cy="12" r="6"/>
      <circle cx="12" cy="12" r="2.5" fill="currentColor" stroke="none"/>
    </svg>
  );
}

/** Bars of unequal height — a draw weighted by learning gain. */
export function WeightedBarsIcon({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" stroke="none">
      <rect x="2" y="12" width="5" height="10" rx="1"/>
      <rect x="9.5" y="4" width="5" height="18" rx="1"/>
      <rect x="17" y="8" width="5" height="14" rx="1"/>
    </svg>
  );
}

/** A list read top to bottom: rows on the right, a down arrow running past
 *  them on the left. Deliberately not a repeat/loop glyph — the looping is
 *  the footnote, "the deck's own order" is what the mode actually is. */
export function SequentialIcon({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
      <line x1="10" y1="6" x2="21" y2="6"/>
      <line x1="10" y1="12" x2="21" y2="12"/>
      <line x1="10" y1="18" x2="21" y2="18"/>
      <path d="M4 4v15"/>
      <polyline points="1.8 16.6 4 19 6.2 16.6"/>
    </svg>
  );
}

/** A single quaver: filled head, stem, flag. Marks a card typed as one tune.
 *  The head is filled rather than outlined because at 11–14px a hollow circle
 *  at this stroke width fills in anyway, and a hollow head would read as a
 *  half note to anyone who does see it. */
export function TuneIcon({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
      <circle cx="7.5" cy="17.5" r="3.2" fill="currentColor" stroke="none"/>
      <path d="M10.7 17.5V4.6l6.2 2.3v3.3"/>
    </svg>
  );
}

/** A graduation cap: studying, wherever it is offered — the study buttons,
 *  the settings' study section, an analysis's "Study" switch (2026-10-30, the
 *  user's call: the ▶ it replaces also meant "play", everywhere). */
const STUDY_ICON_PATHS = '<path d="M21.4 10.9a1 1 0 0 0 0-1.8L12.8 5.2a2 2 0 0 0-1.6 0L2.6 9.1a1 1 0 0 0 0 1.8l8.6 3.9a2 2 0 0 0 1.6 0z"/><path d="M22 10v6"/><path d="M6 12.5V16a6 3 0 0 0 12 0v-3.5"/>';

export function StudyIcon({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" dangerouslySetInnerHTML={{ __html: STUDY_ICON_PATHS }} />
  );
}

/** StudyIcon as markup, for the places that hold their icons as strings. */
export const studyIconSvg = (size = 14): string =>
  `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${STUDY_ICON_PATHS}</svg>`;

/** Three quavers under one beam: a set. Deliberately the same note head and
 *  stroke weight as TuneIcon, so the two read as one shape repeated rather
 *  than two unrelated glyphs — "several of those" is exactly what a set is. */
export function TuneSetIcon({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
      <circle cx="4.4" cy="17.6" r="2.3" fill="currentColor" stroke="none"/>
      <circle cx="11.2" cy="17.6" r="2.3" fill="currentColor" stroke="none"/>
      <circle cx="18" cy="17.6" r="2.3" fill="currentColor" stroke="none"/>
      <path d="M6.5 17.6V6.4M13.3 17.6V6.4M20.1 17.6V6.4"/>
      <path d="M6.5 6.4h13.6"/>
    </svg>
  );
}

/** A broken chain — LinkIcon's pair: its two links, drawn the same, pulled
 *  apart (two tunes of a set unjoined by hand). Plain on purpose: no crack
 *  marks, which turned to noise at the size it is shown. */
export function UnlinkIcon({ size = 12 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
      <path d="m18.84 12.25 1.72-1.71a5 5 0 0 0-7.07-7.07l-1.72 1.71"/>
      <path d="m5.17 11.75-1.71 1.71a5 5 0 0 0 7.07 7.07l1.71-1.71"/>
    </svg>
  );
}

/** Stacked layers — a deck, as the sidebar lists them. */
export function DeckIcon({ size = 12 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
      <polygon points="12 2 2 7 12 12 22 7 12 2"/>
      <polyline points="2 17 12 22 22 17"/>
      <polyline points="2 12 12 17 22 12"/>
    </svg>
  );
}

/** DeckIcon as it is, with a small "+" on its top layer — a card laid on the
 *  pile: "manage this card's decks", wherever a card can be filed
 *  (2026-10-20: it was a chain, now the sets' join). */
export function DeckAddIcon({ size = 13 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
      <polygon points="12 2 2 7 12 12 22 7 12 2"/>
      <polyline points="2 17 12 22 22 17"/>
      <polyline points="2 12 12 17 22 12"/>
      <line x1="12" y1="4.6" x2="12" y2="9.4"/>
      <line x1="9" y1="7" x2="15" y2="7"/>
    </svg>
  );
}

/** Pencil — "edit this". Paired with SaveIcon on the notes toggle. */
export function PencilIcon({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
      <path d="M12 20h9"/>
      <path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/>
    </svg>
  );
}

/** Arrow rising to a bar — "put this at the top": an alias taking the name's
 *  place, the name dropping to where the alias was. */
export function PromoteIcon({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
      <path d="M5 4h14"/>
      <path d="M12 20V9"/>
      <path d="m7 13 5-5 5 5"/>
    </svg>
  );
}

/** Eye — "show this". With EyeOffIcon, the notes' hidden-text button. */
export function EyeIcon({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
      <path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7-10-7-10-7Z"/>
      <circle cx="12" cy="12" r="3"/>
    </svg>
  );
}

/** Eye struck through — "hide this", the notes' hidden-text button. */
export function EyeOffIcon({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
      <path d="M9.9 5.2A10.4 10.4 0 0 1 12 5c6.4 0 10 7 10 7a17.7 17.7 0 0 1-3.2 4.1"/>
      <path d="M6.6 6.6C3.9 8.4 2 12 2 12s3.6 7 10 7a9.7 9.7 0 0 0 5.4-1.6"/>
      <path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/>
      <path d="m2 2 20 20"/>
    </svg>
  );
}

/** A cross — "empty this field", inside a search box. */
/** The four review ratings' drawings, ✗ △ ○ ✓ (2026-11-18, the user's call:
 *  one set of SVGs wherever a rating is drawn, all behaving alike). They used
 *  to be two icons and two text glyphs — △ and ○ — which neither had the same
 *  size nor the same layout: text centres by text-align, an SVG is a block
 *  under the base stylesheet. Drawn on one grid: the same stroke, and each
 *  shape filling about the same 14 units of the 24, so that at one size the
 *  four read as one size. */
export function RatingIcon({ rating, size = 14 }: { rating: 'again' | 'hard' | 'good' | 'easy'; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      {/* The cross a little wider than the others' 14 units: two diagonals
          cover less than a ring or a triangle of the same span, and at 11
          it read smaller than its three neighbours (user's screenshot). */}
      {rating === 'again' && <><path d="M5.5 5.5l13 13" /><path d="M18.5 5.5l-13 13" /></>}
      {rating === 'hard' && <path d="M12 5L19.5 18H4.5z" />}
      {rating === 'good' && <circle cx="12" cy="12" r="7" />}
      {rating === 'easy' && <path d="M5 12.5l4.5 4.5L19 7.5" />}
    </svg>
  );
}

export function CrossIcon({ size = 12 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
      <path d="M18 6 6 18"/>
      <path d="m6 6 12 12"/>
    </svg>
  );
}

/** A funnel — the filter sections of a list, shown or hidden. */
export function FilterIcon({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
      <path d="M3 4h18l-7 8.5V19l-4 2v-8.5Z"/>
    </svg>
  );
}

/** The funnel with a cross beside it — "clear the filters", what the funnel's
 *  button does while one is active. */
export function FilterClearIcon({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
      <path d="M2 4h14l-5.5 6.7V18l-3 1.5v-8.8Z"/>
      <path d="m16 13 6 6"/>
      <path d="m22 13-6 6"/>
    </svg>
  );
}

/** Floppy disk — "save". Closes the notes editor, which is what saves them. */
export function SaveIcon({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
      <path d="M5 3h11l5 5v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z"/>
      <path d="M7 3v5h8V3"/>
      <path d="M7 21v-7h10v7"/>
    </svg>
  );
}

/** Gear, filled or hollow — "this is handled automatically" vs "this is yours
 *  to set". The body and the centre hole are ONE path with `fill-rule:
 *  evenodd`, which is what keeps the hole open when the shape is filled; two
 *  separate elements would fill the hole in along with everything else. */
export function GearIcon({ size = 13, filled = false }: { size?: number; filled?: boolean }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill={filled ? 'currentColor' : 'none'} stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" fill-rule="evenodd">
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1zM15 12a3 3 0 1 0-6 0 3 3 0 1 0 6 0z"/>
    </svg>
  );
}

// ── Added with the UI charter (2026-11-11) ───────────────────────────────────
// What text glyphs (⋯ ▶ ⏸ ■ ⟲ ▣) and inline SVG strings stood for, as
// components: a glyph is drawn in the phone's own font, sometimes as an emoji,
// and an inline string escapes every size and stroke rule. The playback ones
// are playbackIcons.ts's drawings, so the two cannot look different.

/** "More" for an OBJECT (a row, an analysis). The app's own menu, in the
 *  header, keeps the vertical one. */
/** FolderIcon, open: a folder of the sidebar whose content is shown. */
export function FolderOpenIcon({ size = 14 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M6 14l1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2" />
    </svg>
  );
}

/** Two chevrons down / up: show every folder of a tree, or fold them all. */
export function ExpandAllIcon({ size = 14 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <polyline points="7 13 12 18 17 13" /><polyline points="7 6 12 11 17 6" />
    </svg>
  );
}

export function CollapseAllIcon({ size = 14 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <polyline points="17 11 12 6 7 11" /><polyline points="17 18 12 13 7 18" />
    </svg>
  );
}

export function MoreHorizontalIcon({ size = 14 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="currentColor" aria-hidden="true">
      <circle cx="5" cy="12" r="1.9"/>
      <circle cx="12" cy="12" r="1.9"/>
      <circle cx="19" cy="12" r="1.9"/>
    </svg>
  );
}

export function PlayIcon({ size = 12 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="currentColor" aria-hidden="true"><polygon points="6 3 20 12 6 21"/></svg>
  );
}

export function PauseIcon({ size = 12 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="currentColor" aria-hidden="true"><rect x="5" y="4" width="5" height="16" rx="1"/><rect x="14" y="4" width="5" height="16" rx="1"/></svg>
  );
}

export function StopIcon({ size = 12 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="currentColor" aria-hidden="true"><rect x="5" y="5" width="14" height="14" rx="1.5"/></svg>
  );
}

/** Loop / repeat. */
export function RepeatIcon({ size = 14 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <polyline points="17 1 21 5 17 9"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/><polyline points="7 23 3 19 7 15"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/>
    </svg>
  );
}

export function ImageIcon({ size = 14 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.1-3.1a2 2 0 0 0-2.8 0L6 21"/>
    </svg>
  );
}

export function VideoIcon({ size = 14 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <rect x="2" y="6" width="14" height="12" rx="2"/><path d="m22 8-6 4 6 4V8z"/>
    </svg>
  );
}
