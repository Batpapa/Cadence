import type { Detection, DetectionAlternate, DetectionEvent, WindowCandidate } from '../model';

// ── What the live screen shows: the segmenter's list, through the tune trackers' look ──
// (2026-12-09.) A live recording is read once (unifiedRecognition.ts): one
// segmenter, whose detections are what is saved — an import's, by
// construction. The screen shows that list as the tune trackers see it
// (tuneTracker.ts): a name the segmenter puts on an open detection waits until
// the trackers rank its tune first, and the tune they hear clearly before the
// segmenter names it is shown as a detection of its own. Nothing here reaches
// what is saved: at the end (no look) the list shown is the segmenter's.
//
// The page keeps its list by id (detectionState.ts), and the user's hearts,
// notes and verdicts hang on those ids, so the ids shown are kept steady: the
// segmenter's detection of the tune a provisional detection showed, over the
// same stretch, is shown under the provisional one's id (from then on, its
// own id mapped onto it). The events sent are the difference between the list
// shown and the new one.

/** Where a detection ends as far as is known (detectionState.ts's provisionalEnd,
 *  not imported: that module brings the page's timeline with it). */
function endOf(d: Detection): number {
  if (d.end !== null) return d.end;
  const last = d.evidence[d.evidence.length - 1];
  return Math.max(d.start, last ? (last.tEnd ?? last.t) : d.start);
}

const overlaps = (a: Detection, b: Detection): boolean => a.start < endOf(b) && b.start < endOf(a);

/** The same plain data (a detection: numbers, strings, arrays, plain objects), a key whose value
 *  is undefined the same as no key. A view under another id, or the provisional detection, is a
 *  new object at every look: without this, an update with nothing changed, and the page's draft
 *  written again every second. */
function same(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const x = a as Record<string, unknown>, y = b as Record<string, unknown>;
  const keys = new Set([...Object.keys(x), ...Object.keys(y)]);
  for (const k of keys) if (!same(x[k], y[k])) return false;
  return true;
}

export class ScreenDetections {
  /** The segmenter's list, as its events left it. */
  private readonly heard = new Map<string, Detection>();
  /** The list shown, by its ids. */
  private shown = new Map<string, Detection>();
  /** Segmenter id -> the id it is shown under. */
  private readonly idOf = new Map<string, string>();
  /** Shown id -> the detection it was made from and the view made of it (unchanged: no event). */
  private readonly views = new Map<string, { raw: Detection; view: Detection }>();
  /** The names (shown id | tune) the trackers confirmed once: shown from then on. */
  private readonly confirmed = new Set<string>();
  /** The tune the trackers named before the segmenter, shown under this id since `start`. */
  private provisional: { id: string; tuneId: string; start: number } | null = null;

  /** The segmenter's events (a window read, or its end); the events that take the page's list to
   *  the list to show. `look`: what the tune trackers say (none: the segmenter's list as it is —
   *  the end of a recording). */
  refresh(events: readonly DetectionEvent[], look?: ScreenLook): DetectionEvent[] {
    for (const e of events) {
      if (e.type === 'retract') { this.heard.delete(e.id); this.idOf.delete(e.id); } else this.heard.set(e.detection.id, e.detection);
    }
    return this.show(look);
  }

  /** The segmenter's list looked at again with what the trackers say now (between two windows: a
   *  name confirmed, the tune playing now heard). */
  relook(look: ScreenLook): DetectionEvent[] {
    return this.show(look);
  }

  /** The detections shown now. */
  list(): Detection[] {
    return [...this.shown.values()].sort((a, b) => a.start - b.start);
  }

  /** The tunes of the detections on the screen that are still open (the live searches between
   *  windows wait while one of them is still heard: unifiedRecognition.ts). */
  openTuneIds(): string[] {
    const out: string[] = [];
    for (const d of this.shown.values()) if (!d.finalized) out.push(d.tuneId);
    return out;
  }

  /** The id the tune the trackers named before the segmenter is shown under, null when none —
   *  told to the page beside the list (LiveLook), never written on the detection: the page's
   *  draft stores the list it shows. */
  get provisionalId(): string | null {
    return this.provisional && this.shown.has(this.provisional.id) ? this.provisional.id : null;
  }

  private show(look?: ScreenLook): DetectionEvent[] {
    const raw = [...this.heard.values()].sort((a, b) => a.start - b.start);
    const used = new Set<string>();
    const idFor = new Map<Detection, string>();
    // The detections already shown under an id keep it.
    for (const d of raw) {
      const id = this.idOf.get(d.id);
      if (id !== undefined && !used.has(id)) { idFor.set(d, id); used.add(id); }
    }
    // The others: their own id when shown; else the same tune over an overlapping stretch of the
    // list shown (the provisional detection) lends its id; else their own.
    for (const d of raw) {
      if (idFor.has(d)) continue;
      let id: string | undefined;
      if (this.shown.has(d.id) && !used.has(d.id)) id = d.id;
      for (const p of id === undefined ? this.shown.values() : []) {
        if (!used.has(p.id) && p.tuneId === d.tuneId && overlaps(p, d)) { id = p.id; break; }
      }
      if (id === undefined) id = used.has(d.id) ? crypto.randomUUID() : d.id;
      idFor.set(d, id);
      used.add(id);
      this.idOf.set(d.id, id);
    }

    const next = new Map<string, Detection>();
    for (const d of raw) {
      const id = idFor.get(d)!;
      const held = this.views.get(id);
      let view = held && held.raw === d ? held.view : id === d.id ? d : { ...d, id };
      // made again as it was: the view shown stays, no event
      if (held && view !== held.view && same(view, held.view)) view = held.view;
      this.views.set(id, { raw: d, view });
      next.set(id, view);
    }
    if (look) this.lookAt(next, look);
    else this.provisional = null;
    const events: DetectionEvent[] = [];
    for (const id of this.shown.keys()) {
      if (next.has(id)) continue;
      events.push({ type: 'retract', id });
      this.views.delete(id);
    }
    for (const [id, d] of next) {
      const before = this.shown.get(id);
      if (!before) events.push({ type: 'open', detection: d });
      else if (before !== d) events.push({ type: d.finalized && !before.finalized ? 'close' : 'update', detection: d });
    }
    this.shown = next;
    return events;
  }

  /** What the tune trackers change in the list about to be shown (tuneTracker.ts): an open
   *  detection under a name not confirmed yet is left out until the trackers rank its tune first
   *  (then it stays); and the tune they hear clearly while the segmenter names another, or none,
   *  is shown as a detection of its own from PROVISIONAL_BACK_S before it was heard, the open one
   *  before it shown as ending there. When the segmenter names that tune over that stretch, its
   *  detection takes the provisional one's id (show's rule): the name stays where it was. */
  private lookAt(next: Map<string, Detection>, look: ScreenLook): void {
    for (const [id, d] of next) {
      if (d.end !== null) continue;
      const key = `${id}|${d.tuneId}`;
      if (this.confirmed.has(key)) continue;
      if (look.confirms(d.tuneId)) this.confirmed.add(key);
      else { next.delete(id); this.views.delete(id); }
    }
    const p = look.playing;
    let open: Detection | null = null;
    for (const d of next.values()) if (d.end === null && (!open || d.start > open.start)) open = d;
    if (!p || open?.tuneId === p.candidate.tuneId) { this.provisional = null; return; }
    const c = p.candidate;
    if (this.provisional?.tuneId !== c.tuneId) {
      let id = crypto.randomUUID();
      while (next.has(id)) id = crypto.randomUUID();
      this.provisional = { id, tuneId: c.tuneId, start: Math.max(0, p.at - PROVISIONAL_BACK_S) };
    }
    const { id, start } = this.provisional;
    const at = Math.max(start, p.at);
    const pick = candidatePick(c);
    const view: Detection = {
      // LEGACY until 2027-01-11 — Detection.bucket, not read since 2026-12-11 (display reads certaintyOf): stop writing it.
      id, ...pick, start, end: null, confidence: c.score, bucket: 'low',
      evidence: [{ t: start, tEnd: at, score: c.score, margin: 0 }],
      alternates: [], viterbiPick: pick, userConfirmed: false, liked: false, finalized: false,
    };
    if (open) {
      const closed = { ...open, end: Math.max(open.start, start) };
      const before = this.shown.get(open.id);
      next.set(open.id, before && same(before, closed) ? before : closed);
    }
    const before = this.shown.get(id);
    next.set(id, before && same(before, view) ? before : view);
  }
}

/** A window's candidate as a detection's tune (a variant): its score as the mean score. The
 *  provisional name's, and a tune the trackers follow ticked in its picker. */
export function candidatePick(c: WindowCandidate): DetectionAlternate {
  return { tuneId: c.tuneId, settingId: c.settingId, ...(c.title !== undefined ? { title: c.title } : {}), dance: c.dance, meter: c.meter, meanScore: c.score, ...(c.transpose !== undefined ? { transpose: c.transpose } : {}) };
}

/** What the live screen's look said, about once a second (unifiedRecognition.ts): for the page
 *  only — the cards' bars and the provisional name's pill and picker — and never stored. */
export interface LiveLook {
  /** ScreenDetections.provisionalId. */
  provisional: string | null;
  /** The tunes the trackers follow, best evidence first (TuneTracker.followedNow). */
  followed: { candidate: WindowCandidate; evidence: number }[];
}

/** A provisional name's detection starts this long before the trackers heard the tune clearly:
 *  their evidence is the last TuneTrackerOptions.evidenceS seconds. */
const PROVISIONAL_BACK_S = 10;

/** What the tune trackers say (tuneTracker.ts), for the screen's look at its list. */
export interface ScreenLook {
  /** Whether a name the segmenter puts on the screen may be shown: its tune first for them. */
  confirms(tuneId: string): boolean;
  /** The tune heard playing now, as a window offered it, and when (s), or none. */
  playing: { candidate: WindowCandidate; at: number } | null;
}
