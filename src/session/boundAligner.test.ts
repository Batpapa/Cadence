import { describe, it, expect, vi } from 'vitest';
import type { AlignJob } from './boundSuggestClient';

// BoundAligner.redo (2026-12-10): a live recording's holes filled at its stop,
// the tunes worked out from the unrepaired chunks are worked out again on the
// repaired file — before anything else waiting, in playing order — then the
// tunes still to do, as always. The alignment itself is not what is tested:
// each run is recorded by the audio it read, and answers nothing.

const { runs, gates, ratios } = vi.hoisted(() => ({
  runs: [] as Array<{ settingId: string; size: number; key?: string; worker?: object; bpm?: number }>,
  gates: new Map<string, Promise<void>>(),
  /** What a tune's run says of how far it is, before its gate. */
  ratios: new Map<string, number>(),
}));

vi.mock('./scoreFollowClient', () => ({
  followSpan: async (
    audio: Blob, _score: number[], settingId: string, _from: number, _to: number,
    _signal?: AbortSignal, onRatio?: (r: number) => void, kept?: { worker: object; key: string }, bpm?: number,
  ) => {
    runs.push({ settingId, size: audio.size, ...(kept ? { key: kept.key, worker: kept.worker } : {}), ...(bpm ? { bpm } : {}) });
    const r = ratios.get(settingId);
    if (r !== undefined) onRatio?.(r);
    await gates.get(settingId);
    return 'unsure';
  },
  FollowWorker: class { take() { return null; } dispose() { /* nothing to stop */ } },
}));
vi.mock('./recognition/indexStore', () => ({ getSettingAbcMeta: async () => null }));
vi.mock('../components/syncedScore', () => ({ scoreContour: async () => [], bareScore: (s: string) => s, meterOf: () => '4/4' }));

const job = (settingId: string, start: number): AlignJob => ({ key: `${settingId}|${start}`, start, end: start + 50, settingId, meter: '4/4' });
const audioOf = (size: number) => new Blob([new Uint8Array(size)]);

/** The jobs run since `from`, by tune and the size of the audio read — one
 *  alignment each, no pause cutting their stretch. */
function jobsRun(from = 0): string[] {
  return runs.slice(from).map(r => `${r.settingId}@${r.size}`);
}

describe('BoundAligner.redo', () => {
  it('works out again what was read in the old audio, first and in order; what waits stays where it is', async () => {
    const { BoundAligner } = await import('./boundSuggestClient');
    let audio = audioOf(10);
    const answered: string[] = [];
    const aligner = new BoundAligner(async () => audio, () => 1000, () => [], key => answered.push(key));
    const from = runs.length;
    const [a, b, c, d, e] = [job('a1', 0), job('b1', 60), job('c1', 120), job('d1', 180), job('e1', 240)];

    aligner.offer([a!, b!]);
    await aligner.drain();

    let release!: () => void;
    gates.set('c1', new Promise<void>(r => { release = r; }));
    aligner.offer([c!, d!, e!]);
    await Promise.resolve();
    // C in hand, on the old audio; D and E waiting.
    await vi.waitFor(() => expect(jobsRun(from)).toContain('c1@10'));

    audio = audioOf(20);
    // A answered, C in hand, D waiting — and one never offered.
    aligner.redo([a!, c!, d!, job('z1', 300)]);
    expect(aligner.pending()).toBe(5);              // A and C again, D, E — and C in hand
    gates.delete('c1');
    release();
    await aligner.drain();

    expect(jobsRun(from)).toEqual(['a1@10', 'b1@10', 'c1@10', 'a1@20', 'c1@20', 'd1@20', 'e1@20']);
    expect(answered).toEqual([a!.key, b!.key, c!.key, a!.key, c!.key, d!.key, e!.key]);
    // Asked again afterwards, nothing is run twice.
    aligner.offer([a!, b!, c!, d!, e!]);
    await aligner.drain();
    expect(answered).toHaveLength(7);
    aligner.dispose();
  });

  it('is never answered from what an audio of the same size gave', async () => {
    const { BoundAligner } = await import('./boundSuggestClient');
    let audio = audioOf(30);
    const aligner = new BoundAligner(async () => audio, () => 1000, () => [], () => {});
    const from = runs.length;
    aligner.offer([job('a2', 0)]);
    await aligner.drain();
    // A second aligner on the same audio is answered from what the page knows…
    const other = new BoundAligner(async () => audio, () => 1000, () => [], () => {});
    other.offer([job('a2', 0)]);
    await other.drain();
    expect(jobsRun(from)).toEqual(['a2@30']);
    // …but a redo reads the audio again, however alike their sizes.
    audio = audioOf(30);
    aligner.redo([job('a2', 0)]);
    await aligner.drain();
    expect(jobsRun(from)).toEqual(['a2@30', 'a2@30']);
    aligner.dispose();
    other.dispose();
  });

  it('does nothing once disposed', async () => {
    const { BoundAligner } = await import('./boundSuggestClient');
    const aligner = new BoundAligner(async () => audioOf(40), () => 1000, () => [], () => {});
    aligner.offer([job('a3', 0)]);
    await aligner.drain();
    aligner.dispose();
    aligner.redo([job('a3', 0)]);
    expect(aligner.pending()).toBe(0);
  });
});

// The end of an analysis (2026-12-11, the user): no time limit any more —
// the modal shows which tune is in hand, of how many, and how far its work
// is, and lets the user skip it, or skip everything left. A tune let go gets
// no answer at all, as if never asked, and nothing waits on the work it was
// doing: that work may never settle (a stopped worker's promise does not).

/** A gate that never opens: the run of that tune never settles by itself. */
const never = () => new Promise<void>(() => {});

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

  it('skips the tune in hand: no answer for it, the next one runs, and nothing hangs', async () => {
    const { BoundAligner } = await import('./boundSuggestClient');
    gates.set('s1', never());
    const answered: string[] = [];
    const aligner = new BoundAligner(async () => audioOf(60), () => 1000, () => [], key => answered.push(key));
    const from = runs.length;
    aligner.offer([job('s1', 0), job('s2', 60)]);
    await vi.waitFor(() => expect(jobsRun(from)).toEqual(['s1@60']));

    // A press meant for another tune does nothing.
    aligner.skip('s2|60');
    await Promise.resolve();
    expect(aligner.standing(0)?.job.key).toBe('s1|0');

    aligner.skip('s1|0');
    await aligner.drain();
    expect(jobsRun(from)).toEqual(['s1@60', 's2@60']);
    expect(answered).toEqual(['s2|60']);
    // Not asked again: let go is not failed.
    aligner.offer([job('s1', 0)]);
    await aligner.drain();
    expect(jobsRun(from)).toEqual(['s1@60', 's2@60']);
    aligner.dispose();
  });

  it('skips a tune still waiting for its audio', async () => {
    const { BoundAligner } = await import('./boundSuggestClient');
    let calls = 0;
    const answered: string[] = [];
    const aligner = new BoundAligner(
      () => (++calls === 1 ? new Promise<Blob | undefined>(() => {}) : Promise.resolve(audioOf(70))),
      () => 1000, () => [], key => answered.push(key),
    );
    aligner.offer([job('w1', 0), job('w2', 60)]);
    await vi.waitFor(() => expect(aligner.standing(0)?.job.key).toBe('w1|0'));
    aligner.skip('w1|0');
    await aligner.drain();
    expect(answered).toEqual(['w2|60']);
    aligner.dispose();
  });

  it('skips everything left: the queue emptied, the wait over, nothing more taken', async () => {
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
// the aligner is given another recording, or when the recording grows (live).
describe('BoundAligner, one worker for its tunes', () => {
  it('hands every tune the same worker, the recording keyed by its version and size', async () => {
    const { BoundAligner } = await import('./boundSuggestClient');
    let audio = audioOf(30);
    const aligner = new BoundAligner(async () => audio, () => 1000, () => [], () => {});
    const from = runs.length;
    aligner.offer([job('o1', 0), job('o2', 60)]);
    await aligner.drain();
    audio = audioOf(31);
    aligner.offer([job('o3', 120)]);
    await aligner.drain();
    aligner.setAudio(async () => audioOf(31));
    aligner.offer([job('o4', 180)]);
    await aligner.drain();
    const mine = runs.slice(from);
    expect(new Set(mine.map(r => r.worker)).size).toBe(1);
    expect(mine.map(r => r.key)).toEqual(['0|30', '0|30', '0|31', '1|31']);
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
