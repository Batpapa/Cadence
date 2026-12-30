// ── The steps of the end of an analysis (finishingModal) ─────────────────────
// Stopping a live recording of hours took one to three minutes on a phone,
// shown as one line, « saving » (2026-12-13, the user): the modal now lists
// each step, done (with how long it took), in hand (with how far it is, when
// that can be told) or to come — people wait more readily for what they see
// moving, and a slow step names itself.

/** A step, in the order they come. `last`: the recognition's end, the last
 *  bounds put on their passes with it. `check`, then `repair` or `copy`: the
 *  recording's file, only when it is kept — its holes filled, or (none) its
 *  chunks copied. `drive`: what another device wrote, taken in first (only
 *  with Drive). `join`: put at the end of the recording it goes on from
 *  (resume.ts). */
export type FinishingStepKey = 'last' | 'check' | 'repair' | 'copy' | 'write' | 'join' | 'drive' | 'save';

export interface FinishingStep {
  key: FinishingStepKey;
  status: 'done' | 'current' | 'todo';
  /** How far the step in hand is, 0 to 1 — null when that cannot be told. */
  ratio: number | null;
  /** How long a done step took, in seconds. */
  seconds: number | null;
}

interface Entry { key: FinishingStepKey; start: number | null; end: number | null; ratio: number | null }

/** The steps of one end, told to `changed` as they go: a step begun, ended,
 *  or its share moved by a hundredth. */
export class FinishingSteps {
  private readonly entries: Entry[];
  private readonly changed: () => void;
  private readonly now: () => number;
  constructor(keys: readonly FinishingStepKey[], changed: () => void, now: () => number = () => performance.now()) {
    this.entries = keys.map(key => ({ key, start: null, end: null, ratio: null }));
    this.changed = changed;
    this.now = now;
  }

  private current(): Entry | undefined {
    return this.entries.find(e => e.start !== null && e.end === null);
  }

  /** Ends the step in hand and begins `key`. A step planned before it and
   *  never begun did not happen, and goes; a step not planned is put right
   *  after the one in hand (the repair, known once the holes are looked for). */
  begin(key: FinishingStepKey): void {
    const t = this.now();
    let cur = this.current();
    // The copy is what a repair that did not go through falls back on
    // (recorder.ts file): the repair's line becomes the copy's, never shown
    // done — nothing was repaired — and its time counts in the copy's.
    let from = t;
    if (cur?.key === 'repair' && key === 'copy') {
      from = cur.start!;
      this.entries.splice(this.entries.indexOf(cur), 1);
      cur = undefined;
    }
    if (cur) cur.end = t;
    let at = this.entries.findIndex(e => e.key === key);
    if (at < 0) {
      const after = cur ? this.entries.indexOf(cur) + 1 : this.entries.findIndex(e => e.start === null);
      at = after < 0 ? this.entries.length : after;
      this.entries.splice(at, 0, { key, start: null, end: null, ratio: null });
    }
    for (let i = at - 1; i >= 0; i--) if (this.entries[i]!.start === null) this.entries.splice(i, 1);
    const e = this.entries.find(x => x.key === key)!;
    e.start = from;
    e.end = null;
    e.ratio = null;
    this.changed();
  }

  /** How far the step in hand is, 0 to 1. */
  progress(ratio: number): void {
    const cur = this.current();
    if (!cur) return;
    const r = Math.min(1, Math.max(0, ratio));
    const moved = cur.ratio === null || Math.floor(r * 100) !== Math.floor(cur.ratio * 100);
    cur.ratio = r;
    if (moved) this.changed();
  }

  /** Ends the step in hand (the last one). */
  end(): void {
    const cur = this.current();
    if (!cur) return;
    cur.end = this.now();
    this.changed();
  }

  /** The steps, for the modal. */
  view(): FinishingStep[] {
    return this.entries.map(e => ({
      key: e.key,
      status: e.end !== null ? 'done' : e.start !== null ? 'current' : 'todo',
      ratio: e.end === null && e.start !== null ? e.ratio : null,
      seconds: e.end !== null && e.start !== null ? (e.end - e.start) / 1000 : null,
    }));
  }
}

/** The bounds' work at the end of an analysis: the tune in hand, its rank
 *  among the tunes of this end and how many those are in all (done, in hand
 *  and waiting), how far its work is (0 to 1). */
export interface FinishingTune { index: number; total: number; ratio: number }

/** What the end of an analysis is doing: its steps, and the bounds' work
 *  during the recognition's end (its step's progress). */
export interface FinishingState { steps: FinishingStep[]; aligning: FinishingTune | null }
