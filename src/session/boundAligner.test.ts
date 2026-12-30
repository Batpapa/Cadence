import { describe, it, expect, vi } from 'vitest';
import type { AlignJob } from './boundSuggestClient';

// The BoundAligner's queue. The alignment itself is not what is tested: each
// run is recorded by the audio it read, and answers nothing.

const { runs, spans, gates, ratios } = vi.hoisted(() => ({
  /** Where each run read, in its audio. */
  spans: [] as Array<[number, number]>,
  runs: [] as Array<{ settingId: string; size: number; key?: string; worker?: object; bpm?: number }>,
  gates: new Map<string, Promise<void>>(),
  /** What a tune's run says of how far it is, before its gate. */
  ratios: new Map<string, number>(),
}));

vi.mock('./scoreFollowClient', () => ({
  followSpan: async (
    audio: Blob, _score: number[], settingId: string, from: number, to: number,
    _signal?: AbortSignal, onRatio?: (r: number) => void, kept?: { worker: object; key: string }, bpm?: number,
  ) => {
    spans.push([from, to]);
    runs.push({ settingId, size: audio.size, ...(kept ? { key: kept.key, worker: kept.worker } : {}), ...(bpm ? { bpm } : {}) });
    const r = ratios.get(settingId);
    if (r !== undefined) onRatio?.(r);
    await gates.get(settingId);
    return 'unsure';
  },
  FollowWorker: class { take() { return null; } dispose() { /* nothing to stop */ } },
}));
vi.mock('./recognition/indexStore', () => ({ getSettingAbcMeta: async () => null }));
vi.mock('./drawnScore', () => ({ scoreContour: async () => [], bareScore: (s: string) => s, meterOf: () => '4/4' }));

const job = (settingId: string, start: number): AlignJob => ({ key: `${settingId}|${start}`, start, end: start + 50, settingId, meter: '4/4' });
const audioOf = (size: number) => new Blob([new Uint8Array(size)]);

/** The jobs run since `from`, by tune and the size of the audio read — one
 *  alignment each, no pause cutting their stretch. */
function jobsRun(from = 0): string[] {
  return runs.slice(from).map(r => `${r.settingId}@${r.size}`);
}

// The end of an analysis (2026-12-11, the user): no time limit any more —
// the modal shows which tune is in hand, of how many, and how far its work
// is. Disposed (the analysis over, or cancelled), a tune in hand gets no
// answer at all, and nothing waits on the work it was doing: that work may
// never settle (a stopped worker's promise does not).

/** A gate that never opens: the run of that tune never settles by itself. */
const never = () => new Promise<void>(() => {});

describe('BoundAligner of a resumed analysis', () => {
  it('reads a tune where its recording has it, and none that is before it', async () => {
    const { BoundAligner } = await import('./boundSuggestClient');
    const read = async (leadS: number, jobs: AlignJob[], pauses: number[], duration: number) => {
      const from = spans.length;
      const aligner = new BoundAligner(async () => audioOf(50), () => duration, () => pauses, () => {}, () => {}, () => null, false, leadS);
      aligner.offer(jobs);
      await aligner.drain();
      return spans.slice(from);
    };
    const itself = await read(0, [job('l1', 60)], [70], 400);
    expect(itself.length).toBeGreaterThan(0);
    expect(await read(100, [job('l0', 20), job('l2', 160)], [100, 170], 500)).toEqual(itself);
  });
});

describe('BoundAligner at the end of an analysis', () => {
  it('tells which tune is in hand, of how many, and how far its work is', async () => {
    const { BoundAligner } = await import('./boundSuggestClient');
    const seen: Array<{ key: string; ratio: number; index: number; total: number } | null> = [];
    let release!: () => void;
    gates.set('p1', new Promise<void>(r => { release = r; }));
    ratios.set('p1', 0.4);
    let since = 0;
    const aligner = new BoundAligner(async () => audioOf(50), () => 1000, () => [], () => {}, () => {
      const s = aligner.standing(since);
      seen.push(s && { key: s.job.key, ratio: s.ratio, index: s.index, total: s.total });
    });
    // One done before the end began: not counted among its tunes.
    aligner.offer([job('p0', 0)]);
    await aligner.drain();
    since = aligner.endedSoFar();
    seen.length = 0;

    aligner.offer([job('p1', 60), job('p2', 120), job('p3', 180)]);
    await vi.waitFor(() => expect(aligner.standing(since)?.ratio).toBe(0.4));
    expect(aligner.standing(since)).toMatchObject({ job: { key: 'p1|60' }, index: 1, total: 3 });
    release();
    await aligner.drain();

    expect(seen.filter(s => s).map(s => `${s!.key} ${s!.index}/${s!.total}`)).toEqual([
      'p1|60 1/3', 'p1|60 1/3', 'p2|120 2/3', 'p3|180 3/3',
    ]);
    // Over: nothing in hand.
    expect(seen.at(-1)).toBeNull();
    expect(aligner.standing(since)).toBeNull();
    aligner.dispose();
  });

  it('disposed while waited for: the queue emptied, the wait over, nothing more taken', async () => {
    const { BoundAligner } = await import('./boundSuggestClient');
    gates.set('k1', never());
    const answered: string[] = [];
    const aligner = new BoundAligner(async () => audioOf(80), () => 1000, () => [], key => answered.push(key));
    const from = runs.length;
    aligner.offer([job('k1', 0), job('k2', 60), job('k3', 120)]);
    await vi.waitFor(() => expect(jobsRun(from)).toEqual(['k1@80']));
    let drained = false;
    const wait = aligner.drain().then(() => { drained = true; });
    await Promise.resolve();
    expect(drained).toBe(false);

    aligner.dispose();
    await wait;
    expect(aligner.standing(0)).toBeNull();
    // The loop lets go of k1 and ends.
    await vi.waitFor(() => expect(aligner.pending()).toBe(0));
    aligner.offer([job('k4', 180)]);
    await aligner.drain();
    expect(aligner.pending()).toBe(0);
    expect(jobsRun(from)).toEqual(['k1@80']);
    expect(answered).toEqual([]);
  });
});

// One worker for all the tunes of an analysis (2026-12-11): the recording
// opened there once, kept open while its key stays the same — moved on when
// the recording grows (live).
describe('BoundAligner, one worker for its tunes', () => {
  it('hands every tune the same worker, the recording keyed by its size', async () => {
    const { BoundAligner } = await import('./boundSuggestClient');
    let audio = audioOf(30);
    const aligner = new BoundAligner(async () => audio, () => 1000, () => [], () => {});
    const from = runs.length;
    aligner.offer([job('o1', 0), job('o2', 60)]);
    await aligner.drain();
    audio = audioOf(31);
    aligner.offer([job('o3', 120)]);
    await aligner.drain();
    const mine = runs.slice(from);
    expect(new Set(mine.map(r => r.worker)).size).toBe(1);
    expect(mine.map(r => r.key)).toEqual(['30', '30', '31']);
  });
});

// The tempo measured over a tune (2026-12-11): the alignment searches from it
// alone, in crotchets a minute (a quaver a contour symbol); every candidate
// where none was measured.
describe('BoundAligner, at the measured tempo', () => {
  it('asks each tune its tempo, over the recognition bounds, and aligns at 30 x its quavers a second', async () => {
    const { BoundAligner } = await import('./boundSuggestClient');
    const asked: string[] = [];
    const tempo = (span: { start: number; end: number }) => { asked.push(`${span.start}-${span.end}`); return span.start === 0 ? 7.2 : null; };
    const aligner = new BoundAligner(async () => audioOf(40), () => 1000, () => [], () => {}, () => {}, tempo);
    const from = runs.length;
    aligner.offer([job('t1', 0), job('t2', 60)]);
    await aligner.drain();
    expect(asked).toEqual(['0-50', '60-110']);
    expect(runs.slice(from).map(r => r.bpm)).toEqual([216, undefined]);
  });
});
