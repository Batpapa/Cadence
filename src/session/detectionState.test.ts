import { describe, it, expect } from 'vitest';
import { hasRecognisedSetting, keyOffsetOf, type Detection, type DetectionAlternate, type DetectionEvent } from './model';
import { DetectionTracker, provisionalEnd } from './detectionState';

const KESH: DetectionAlternate = { tuneId: '1', settingId: '1', title: 'the kesh', dance: 'jig', meter: '6/8', meanScore: .8 };
const MORRISON: DetectionAlternate = { tuneId: '99', settingId: '99', title: 'morrison’s', dance: 'jig', meter: '6/8', meanScore: .4 };
const BUTTERFLY: DetectionAlternate = { tuneId: '5', settingId: '5', title: 'the butterfly', dance: 'slip jig', meter: '9/8', meanScore: .6 };

/** A decoder detection: closed and finalized unless told otherwise. An open
 *  one (`end: null`) is given evidence up to `heardTo`. */
function det(id: string, over: Partial<Detection> & { heardTo?: number } = {}, tune: DetectionAlternate = KESH): Detection {
  const { heardTo, ...rest } = over;
  const start = rest.start ?? 10;
  return {
    id, tuneId: tune.tuneId, settingId: tune.settingId, title: tune.title,
    dance: tune.dance, meter: tune.meter,
    start, end: 60, confidence: .8, bucket: 'high', meanScore: tune.meanScore,
    evidence: heardTo !== undefined ? [{ t: heardTo - 5, tEnd: heardTo, score: .8, margin: 0 }] : [],
    alternates: [], viterbiPick: tune,
    userConfirmed: false, liked: false, finalized: true,
    ...rest,
  };
}
const open = (d: Detection): DetectionEvent => ({ type: 'open', detection: d });
const update = (d: Detection): DetectionEvent => ({ type: 'update', detection: d });
const retract = (id: string): DetectionEvent => ({ type: 'retract', id });
const ids = (t: DetectionTracker) => t.list().map(d => d.id);

describe('DetectionTracker — the decoder alone', () => {
  it('opens, updates and closes', () => {
    const t = new DetectionTracker();
    t.apply([open(det('a'))]);
    expect(t.get('a')?.end).toBe(60);
    t.apply([{ type: 'close', detection: det('a', { end: 75 }) }]);
    expect(t.get('a')?.end).toBe(75);
  });

  it('retracts a guess nobody vouched for', () => {
    const t = new DetectionTracker();
    t.apply([open(det('a')), open(det('b', { start: 70, end: 90 })), retract('a')]);
    expect(ids(t)).toEqual(['b']);
  });

  it('carries the like marker and hand-named variants across an update', () => {
    const t = new DetectionTracker();
    t.apply([open(det('a'))]);
    t.toggleLike('a');
    t.addManualAlternate('a', MORRISON);
    t.apply([update(det('a', { end: 80 }))]);
    expect(t.get('a')?.liked).toBe(true);
    expect(t.get('a')?.manualAlternates).toEqual([MORRISON]);
  });

  it('sorts by start', () => {
    const t = new DetectionTracker();
    t.apply([open(det('b', { start: 70, end: 90 })), open(det('a'))]);
    expect(ids(t)).toEqual(['a', 'b']);
  });
});

describe('DetectionTracker — confirming while it plays (2026-10-10)', () => {
  it('confirms an open detection: same id, the user’s tune, the decoder’s timing', () => {
    const t = new DetectionTracker();
    t.apply([open(det('a', { end: null, finalized: false, heardTo: 30 }))]);
    t.confirm('a', MORRISON);
    expect(t.get('a')).toMatchObject({ tuneId: '99', userConfirmed: true, end: null });
    t.apply([update(det('a', { end: null, finalized: false, heardTo: 50, confidence: .5 }))]);
    expect(t.get('a')).toMatchObject({ tuneId: '99', userConfirmed: true, confidence: .5 });
    expect(provisionalEnd(t.get('a')!)).toBe(50);
  });

  it('follows the stretch when the decoder hands it to another tune', () => {
    const t = new DetectionTracker();
    t.apply([open(det('a', { end: null, finalized: false, heardTo: 30 }))]);
    t.confirm('a', KESH);
    // The decoder now calls that stretch The Butterfly, under a new id.
    t.apply([retract('a'), open(det('c', { end: null, finalized: false, heardTo: 40 }, BUTTERFLY))]);
    expect(ids(t)).toEqual(['a']);
    expect(t.get('a')).toMatchObject({ tuneId: '1', userConfirmed: true });
    // …and back to the Kesh, under yet another id: still one detection.
    t.apply([retract('c'), open(det('a2', { end: null, finalized: false, heardTo: 55 }))]);
    expect(ids(t)).toEqual(['a']);
    t.apply([{ type: 'close', detection: det('a2', { end: 70 }) }]);
    expect(t.get('a')).toMatchObject({ end: 70, finalized: true, userConfirmed: true });
  });

  it('keeps a stretch the decoder abandons, as last seen, until the end settles it', () => {
    const t = new DetectionTracker();
    t.apply([open(det('a', { end: null, finalized: false, heardTo: 40 }))]);
    t.confirm('a', KESH);
    t.apply([retract('a')]);
    expect(t.get('a')).toMatchObject({ start: 10, end: 40, finalized: false, userConfirmed: true });
    t.finish([]);
    expect(t.get('a')?.finalized).toBe(true);
  });

  it('can be absorbed into a merge, and the merge is confirmed', () => {
    const t = new DetectionTracker();
    t.apply([open(det('a', { start: 10, end: 40, finalized: false })), open(det('b', { start: 40, end: 80, finalized: false }, BUTTERFLY))]);
    t.confirm('a', KESH);
    t.apply([retract('a'), retract('b'), open(det('m', { start: 10, end: 80, finalized: false }, BUTTERFLY))]);
    expect(ids(t)).toEqual(['a']);
    expect(t.get('a')).toMatchObject({ start: 10, end: 80, tuneId: '1', userConfirmed: true });
  });

  it('keeps only the latest of two confirmations on one detection', () => {
    const t = new DetectionTracker();
    t.apply([open(det('a', { start: 10, end: 40, finalized: false })), open(det('b', { start: 40, end: 80, finalized: false }, BUTTERFLY))]);
    t.confirm('a', KESH);
    t.confirm('b', MORRISON);
    t.apply([retract('a'), retract('b'), open(det('m', { start: 10, end: 80, finalized: false }))]);
    // Both ranges land on the merge; b was confirmed last.
    expect(ids(t)).toEqual(['b']);
    expect(t.get('b')?.tuneId).toBe('99');
    const dom = t.dominated();
    expect(dom).toHaveLength(1);
    expect(dom[0]!.loser).toMatchObject({ id: 'a', tuneId: '1' });
    expect(dom[0]!.winner.id).toBe('b');
  });

  it('a re-confirmation is the latest word', () => {
    const t = new DetectionTracker();
    t.apply([open(det('a', { start: 10, end: 40, finalized: false })), open(det('b', { start: 40, end: 80, finalized: false }))]);
    t.confirm('a', KESH);
    t.confirm('b', MORRISON);
    t.confirm('a', BUTTERFLY);
    t.apply([retract('a'), retract('b'), open(det('m', { start: 10, end: 80, finalized: false }))]);
    expect(ids(t)).toEqual(['a']);
    expect(t.get('a')?.tuneId).toBe('5');
  });

  it('holds its range: the detection covering most of it wins, not the one that kept its id', () => {
    const t = new DetectionTracker();
    t.apply([open(det('a', { start: 0, end: null, finalized: false, heardTo: 10 }))]);
    t.confirm('a', KESH);
    // The decoder moves its own 'a' to 8 s on, and gives 0–8 to the tune before.
    t.apply([
      update(det('a', { start: 8, end: 70, finalized: false })),
      open(det('p', { start: -50, end: 8, finalized: false }, BUTTERFLY)),
    ]);
    expect(t.get('a')).toMatchObject({ start: -50, end: 8, tuneId: '1', userConfirmed: true });
    // The decoder's own 'a' still shows — under another id, never a duplicate.
    const others = t.list().filter(d => d.id !== 'a');
    expect(others).toHaveLength(1);
    expect(others[0]).toMatchObject({ start: 8, userConfirmed: false });
    expect(others[0]!.id).not.toBe('a');
  });

  it('un-confirming hands the detection back to the decoder, with its marks', () => {
    const t = new DetectionTracker();
    t.apply([open(det('a', { end: null, finalized: false, heardTo: 30 }))]);
    t.confirm('a', MORRISON);
    t.toggleLike('a');
    t.apply([retract('a'), open(det('c', { end: null, finalized: false, heardTo: 40 }, BUTTERFLY))]);
    t.confirm('a', null);
    expect(ids(t)).toEqual(['c']);
    expect(t.get('c')).toMatchObject({ tuneId: '5', userConfirmed: false, liked: true });
  });

  it('keeps the like marker on a confirmed detection whatever the decoder does', () => {
    const t = new DetectionTracker();
    t.apply([open(det('a', { end: null, finalized: false, heardTo: 30 }))]);
    t.confirm('a', KESH);
    t.toggleLike('a');
    t.apply([retract('a'), open(det('c', { end: null, finalized: false, heardTo: 40 }, BUTTERFLY))]);
    expect(t.get('a')?.liked).toBe(true);
  });

  it('carries a note across decoder updates, and a cleared note leaves no key', () => {
    const t = new DetectionTracker();
    t.apply([open(det('a'))]);
    t.setNotes('a', 'Started by Seán');
    t.apply([update(det('a', { end: 80 }))]);
    expect(t.get('a')?.notes).toBe('Started by Seán');
    t.setNotes('a', '   ');
    expect(t.get('a')).not.toHaveProperty('notes');
  });

  it('a note follows the confirmation, and goes back with it', () => {
    const t = new DetectionTracker();
    t.apply([open(det('a', { end: null, finalized: false, heardTo: 30 }))]);
    t.confirm('a', KESH);
    t.setNotes('a', 'lovely');
    t.apply([retract('a'), open(det('c', { end: null, finalized: false, heardTo: 40 }, BUTTERFLY))]);
    expect(t.get('a')?.notes).toBe('lovely');
    t.confirm('a', null);
    expect(t.get('c')?.notes).toBe('lovely');
  });

  it('a note cleared after confirming does not come back from the decoder detection under it', () => {
    const t = new DetectionTracker();
    t.apply([open(det('a'))]);
    t.setNotes('a', 'first');
    t.confirm('a', KESH);
    t.setNotes('a', '');
    expect(t.get('a')).not.toHaveProperty('notes');
    t.confirm('a', null);
    expect(t.get('a')).not.toHaveProperty('notes');
  });

  it('removing the hand-named tune it is confirmed as hands it back', () => {
    const t = new DetectionTracker();
    t.apply([open(det('a'))]);
    t.addManualAlternate('a', MORRISON);
    t.confirm('a', MORRISON);
    t.removeManualAlternate('a', '99');
    expect(t.get('a')).toMatchObject({ tuneId: '1', userConfirmed: false, manualAlternates: undefined });
  });

  it('puts a draft’s confirmations back on a replay', () => {
    const t = new DetectionTracker();
    t.apply([open(det('a', { end: null, finalized: false, heardTo: 30 }))]);
    t.confirm('a', MORRISON);
    const saved = t.snapshot();

    // The replay makes its own ids.
    const replay = new DetectionTracker();
    replay.restore(saved);
    replay.apply([open(det('x1', { end: 65, finalized: false }))]);
    replay.finish([{ type: 'close', detection: det('x1', { end: 65 }) }]);
    expect(replay.list()).toHaveLength(1);
    expect(replay.get('a')).toMatchObject({ tuneId: '99', end: 65, finalized: true, userConfirmed: true });
  });
});

describe('DetectionTracker.takeSettled', () => {
  it('reports a detection once when it finalizes, and again if its end moves', () => {
    const t = new DetectionTracker();
    t.apply([open(det('a', { end: null, finalized: false, heardTo: 30 }))]);
    expect(t.takeSettled()).toEqual([]);
    t.apply([{ type: 'close', detection: det('a', { end: 62 }) }]);
    expect(t.takeSettled().map(d => d.end)).toEqual([62]);
    expect(t.takeSettled()).toEqual([]);
    t.apply([update(det('a', { end: 64 }))]);
    expect(t.takeSettled().map(d => d.end)).toEqual([64]);
  });
});

describe('DetectionTracker — bounds on the passes (2026-11-01)', () => {
  it('hands out finalized detections only, once each', () => {
    const t = new DetectionTracker();
    t.apply([open(det('a', { start: 10, end: 60 })), open(det('b', { start: 70, end: null, finalized: false, heardTo: 90 }))]);
    expect(t.toAlign().map(j => [j.start, j.end])).toEqual([[10, 60]]);
    t.setSuggestion(t.toAlign()[0]!.key, null);
    expect(t.toAlign()).toEqual([]);
  });

  it('shows the suggested bounds over the decoder\'s, which it keeps', () => {
    const t = new DetectionTracker();
    t.apply([open(det('a', { start: 10, end: 60 })), open(det('b', { start: 65, end: 120 }))]);
    const [ja, jb] = t.toAlign();
    t.setSuggestion(ja!.key, { start: null, end: 62.4 });
    t.setSuggestion(jb!.key, { start: 62, end: null });
    const [a, b] = t.list();
    expect(a!.end).toBeCloseTo(62.2);
    expect(b!.start).toBeCloseTo(62.2);
    expect(a!.detected).toEqual({ start: 10, end: 60 });
    expect(b!.detected).toEqual({ start: 65, end: 120 });
  });

  it('asks again once the decoder revises a detection, showing its bounds meanwhile', () => {
    const t = new DetectionTracker();
    t.apply([open(det('a', { start: 10, end: 60 }))]);
    t.finish([]);
    t.setSuggestion(t.toAlign()[0]!.key, { start: 8, end: 62 });
    expect(t.list()[0]!.start).toBe(8);
    t.apply([update(det('a', { start: 10, end: 75 }))]);
    expect(t.list()[0]!.start).toBe(10);
    expect(t.list()[0]!.detected).toBeUndefined();
    expect(t.toAlign()).toHaveLength(1);
  });
});

describe('DetectionTracker.unrefined — the ~ of the feeds', () => {
  it('settles a start once answered, an end once the next tune is too', () => {
    const t = new DetectionTracker();
    t.apply([open(det('a', { start: 10, end: 60 })), open(det('b', { start: 65, end: 120 }))]);
    expect(t.unrefined('a')).toEqual({ start: true, end: true });
    const [ja, jb] = t.toAlign();
    t.setSuggestion(ja!.key, null);
    expect(t.unrefined('a')).toEqual({ start: false, end: true });
    t.setSuggestion(jb!.key, null);
    expect(t.unrefined('a')).toEqual({ start: false, end: false });
    // The last one's end: once nothing more can follow.
    expect(t.unrefined('b')).toEqual({ start: false, end: true });
    t.finish([]);
    expect(t.unrefined('b')).toEqual({ start: false, end: false });
  });

  it('marks everything of a detection still being decoded', () => {
    const t = new DetectionTracker();
    t.apply([open(det('a', { start: 10, end: null, finalized: false, heardTo: 40 }))]);
    expect(t.unrefined('a')).toEqual({ start: true, end: true });
  });
});

describe('DetectionTracker — the live screen\'s provisional name (screenDetections.ts)', () => {
  // A tune the trackers named before the recognition, ticked in its picker as
  // another tune they follow: the confirmation holds its stretch, and the
  // recognition's detection of it, shown under the provisional id, carries it.
  it('a tune ticked on it stays on the recognition\'s detection that takes its id', () => {
    const t = new DetectionTracker();
    t.apply([open(det('p', { start: 50, end: null, finalized: false, heardTo: 60 }))]);
    t.confirm('p', MORRISON);
    expect(t.rawIdOf('p')).toBe('p');
    t.apply([update(det('p', { start: 48, end: null, finalized: false, heardTo: 70 }))]);
    expect(t.list().map(d => [d.id, d.tuneId, d.userConfirmed])).toEqual([['p', '99', true]]);
    expect(t.rawIdOf('p')).toBe('p');
  });

  it('gone with nothing in its place, it lands on what covers its stretch most', () => {
    const t = new DetectionTracker();
    t.apply([open(det('r', { start: 0, end: 50, finalized: false })), open(det('p', { start: 50, end: null, finalized: false, heardTo: 60 }, BUTTERFLY))]);
    t.confirm('p', MORRISON);
    // the trackers let it go: the open one before it, shown ending at 50, runs on again
    t.apply([retract('p'), update(det('r', { start: 0, end: null, finalized: false, heardTo: 75 }))]);
    expect(t.list().map(d => [d.id, d.tuneId])).toEqual([['p', '99']]);
    expect(t.rawIdOf('p')).toBe('r');
  });
});

describe('DetectionTracker.carryOver — a re-analysis keeps what the user put on it (2026-12-17)', () => {
  const none = () => false;
  /** The decoder done, and the analysis about to be saved (ImportSession). */
  const finish = (t: DetectionTracker, events: DetectionEvent[]) => { t.finish(events); t.settleCarried(); };

  it('a confirmed detection lands on the new one covering it, under its own id, with its tune and marks', () => {
    const t = new DetectionTracker();
    t.carryOver({ annotations: [det('old', { start: 10, end: 60, userConfirmed: true, liked: true, notes: 'n' }, MORRISON)] }, none);
    finish(t, [open(det('new', { start: 12, end: 62 }))]);
    const d = t.list();
    expect(d.map(x => [x.id, x.tuneId, x.start, x.end, x.liked, x.notes, x.userConfirmed])).toEqual([['old', '99', 12, 62, true, 'n', true]]);
    expect(t.carriedTargets().get('old')).toBe('old');
  });

  it('a rated detection counts as confirmed (rating confirms)', () => {
    const t = new DetectionTracker();
    t.carryOver({ annotations: [det('old', {}, MORRISON)] }, d => d.id === 'old');
    finish(t, [open(det('new'))]);
    expect(t.list().map(x => [x.id, x.tuneId])).toEqual([['old', '99']]);
  });

  it('a confirmation nothing covers any more stays as it was', () => {
    const t = new DetectionTracker();
    t.carryOver({ annotations: [det('old', { start: 10, end: 60, userConfirmed: true })] }, none);
    finish(t, [open(det('new', { start: 100, end: 150 }, MORRISON))]);
    expect(t.list().map(x => [x.id, x.start, x.end])).toEqual([['old', 10, 60], ['new', 100, 150]]);
  });

  it('two confirmations on one new detection: the one it covers most wins', () => {
    const t = new DetectionTracker();
    t.carryOver({ annotations: [
      det('a', { start: 10, end: 30, userConfirmed: true }, KESH),
      det('b', { start: 30, end: 90, userConfirmed: true }, MORRISON),
    ] }, none);
    finish(t, [open(det('new', { start: 10, end: 90 }))]);
    expect(t.list().map(x => [x.id, x.tuneId])).toEqual([['b', '99']]);
    expect(t.dominated().map(x => [x.loser.id, x.winner.id])).toEqual([['a', 'b']]);
    expect(t.carriedTargets().get('a')).toBe('b');
  });

  it('a heart and a note not confirmed go to the stretch, whatever its tune, without confirming it', () => {
    const t = new DetectionTracker();
    t.carryOver({ annotations: [det('old', { start: 10, end: 60, liked: true, notes: 'n' }, KESH)] }, none);
    finish(t, [open(det('new', { start: 15, end: 65 }, MORRISON))]);
    expect(t.list().map(x => [x.id, x.tuneId, x.liked, x.notes, x.userConfirmed])).toEqual([['new', '99', true, 'n', false]]);
  });

  it('…only onto a detection covering at least half of the shorter of the two', () => {
    const t = new DetectionTracker();
    t.carryOver({ annotations: [det('old', { start: 10, end: 60, liked: true })] }, none);
    // 10 s of the old 50, and 10 s of the new 50: not enough.
    finish(t, [open(det('new', { start: 50, end: 100 }))]);
    expect(t.get('new')?.liked).toBe(false);
    expect(t.carriedTargets().has('old')).toBe(false);
  });

  it('two hearts and notes on one: the heart kept, the notes end to end', () => {
    const t = new DetectionTracker();
    t.carryOver({ annotations: [
      det('a', { start: 10, end: 40, liked: true, notes: 'one' }),
      det('b', { start: 40, end: 70, notes: 'two' }),
    ] }, none);
    finish(t, [open(det('new', { start: 10, end: 70 }))]);
    expect(t.get('new')?.liked).toBe(true);
    expect(t.get('new')?.notes).toBe('one\n\ntwo');
  });

  it('bounds set by hand on a confirmed detection stay, and the neighbours give way', () => {
    const t = new DetectionTracker();
    t.carryOver({ annotations: [det('old', { start: 20, end: 50, userConfirmed: true, boundsByHand: true })] }, none);
    finish(t, [
      open(det('before', { start: 0, end: 25 }, MORRISON)),
      open(det('new', { start: 24, end: 55 })),
      open(det('after', { start: 52, end: 80 }, BUTTERFLY)),
    ]);
    expect(t.list().map(x => [x.id, x.start, x.end])).toEqual([['before', 0, 20], ['old', 20, 50], ['after', 52, 80]]);
    expect(t.get('old')?.boundsByHand).toBe(true);
  });

  // A tune added by hand in the hole after a tune the decoder runs a few
  // seconds into: neither takes the other's place (2026-12-29).
  const shown = (t: DetectionTracker) => t.list().map(x => [x.id, x.tuneId, x.start, x.end]);
  const added = () => det('added', { start: 100, end: 160, manual: true, userConfirmed: true, boundsByHand: true }, MORRISON);
  for (const rawEnd of [99.9, 100.1, 105, 125]) {
    it(`a neighbour running into a hand-added tune, to ${rawEnd}: both stay, without an overlap`, () => {
      const t = new DetectionTracker();
      t.carryOver({ annotations: [det('a', { start: 0, end: 100 }), added()] }, none);
      finish(t, [open(det('raw', { start: 0, end: rawEnd }))]);
      expect(shown(t)).toEqual([['raw', '1', 0, Math.min(rawEnd, 100)], ['added', '99', 100, 160]]);

      const c = new DetectionTracker();
      c.carryOver({ annotations: [det('a', { start: 0, end: 100, userConfirmed: true }), added()] }, none);
      finish(c, [open(det('raw', { start: 0, end: rawEnd }))]);
      expect(shown(c)).toEqual([['a', '1', 0, Math.min(rawEnd, 100)], ['added', '99', 100, 160]]);
      expect(c.dominated()).toEqual([]);
    });
  }

  it('the same decoder output again: the end the passes pulled back does not cost a tune', () => {
    const run = (previous: Detection[]) => {
      const t = new DetectionTracker();
      t.carryOver({ annotations: previous }, none);
      finish(t, [open(det(`raw${previous.length}`, { start: 0, end: 103 }))]);
      for (const q of t.toAlign()) if (q.settingId === '1') t.setSuggestion(q.key, { start: 0, end: 98 });
      return t;
    };
    const first = run([]).list();
    expect(first.map(d => d.end)).toEqual([98]);
    const again = run([...first, det('added', { start: 98, end: 160, manual: true, userConfirmed: true, boundsByHand: true }, MORRISON)]);
    expect(shown(again)).toEqual([['raw2', '1', 0, 98], ['added', '99', 98, 160]]);
  });

  it('a confirmed tune not found again keeps its bounds, set by hand or not, and both neighbours give way', () => {
    const t = new DetectionTracker();
    t.carryOver({ annotations: [
      det('a', { start: 0, end: 100, userConfirmed: true }),
      det('b', { start: 100, end: 160, userConfirmed: true }, MORRISON),
    ] }, none);
    finish(t, [open(det('x', { start: 0, end: 103 })), open(det('y', { start: 155, end: 260 }, BUTTERFLY))]);
    expect(shown(t)).toEqual([['a', '1', 0, 100], ['b', '99', 100, 160], ['y', '5', 160, 260]]);
  });

  it('…even when the next tune stood on it while it was still being decoded', () => {
    const t = new DetectionTracker();
    t.carryOver({ annotations: [det('b', { start: 100, end: 160, userConfirmed: true }, MORRISON)] }, none);
    t.apply([open(det('y', { start: 155, end: null, finalized: false, heardTo: 162 }, BUTTERFLY))]);
    finish(t, [{ type: 'close', detection: det('y', { start: 155, end: 260 }, BUTTERFLY) }]);
    expect(shown(t)).toEqual([['b', '99', 100, 160], ['y', '5', 160, 260]]);
  });

  it('two joined by hand over one stretch: the first one keeps it, no hole left between', () => {
    const t = new DetectionTracker();
    t.carryOver({ annotations: [
      det('a', { start: 0, end: 105, userConfirmed: true, boundsByHand: true }),
      det('b', { start: 100, end: 160, userConfirmed: true, boundsByHand: true }, MORRISON),
    ] }, none);
    finish(t, [open(det('x', { start: 0, end: 100 })), open(det('y', { start: 100, end: 160 }, MORRISON))]);
    expect(shown(t)).toEqual([['a', '1', 0, 105], ['b', '99', 105, 160]]);
  });

  it('live: a confirmation still follows any overlap, however small', () => {
    const t = new DetectionTracker();
    t.apply([open(det('a', { start: 100, end: 160 }))]);
    t.confirm('a', MORRISON);
    t.apply([retract('a'), open(det('x', { start: 0, end: 101 }))]);
    expect(shown(t)).toEqual([['a', '99', 0, 101]]);
  });

  it('a cut or a link of sets stays where its detection started', () => {
    const t = new DetectionTracker();
    t.carryOver({ annotations: [det('old', { start: 100, end: 150, opensSet: true })] }, none);
    finish(t, [open(det('new', { start: 103, end: 150 }))]);
    expect(t.get('new')?.opensSet).toBe(true);
  });

  it('a set shown while it ran does not take the old set\'s place, a tune more in it or not', () => {
    const t = new DetectionTracker();
    t.carryOver({
      annotations: [det('a', { start: 10, end: 60 }), det('b', { start: 80, end: 130 }, MORRISON)],
      tunesets: [{ id: 'set', detectionIds: ['a', 'b'], liked: true }],
    }, none);
    // A tune deleted by hand is back between them, and the screen asked for
    // the sets while it ran.
    t.apply([open(det('x', { start: 11, end: 61 })), open(det('n', { start: 61, end: 80 }, BUTTERFLY)), open(det('y', { start: 80, end: 131 }, MORRISON))]);
    t.setTable(() => 'run');
    finish(t, []);
    const sets = t.finalSets(() => 'fresh');
    expect(sets?.map(s => [s.id, s.liked])).toEqual([['set', true]]);
  });

  it('a set keeps its identity, heart and note through its detections', () => {
    const t = new DetectionTracker();
    t.carryOver({
      annotations: [det('a', { start: 10, end: 60 }), det('b', { start: 60, end: 110 }, MORRISON)],
      tunesets: [{ id: 'set', detectionIds: ['a', 'b'], liked: true, notes: 's' }],
    }, none);
    finish(t, [open(det('x', { start: 11, end: 61 })), open(det('y', { start: 61, end: 111 }, MORRISON))]);
    const sets = t.finalSets(() => 'fresh');
    expect(sets?.map(s => [s.id, s.detectionIds, s.liked, s.notes])).toEqual([['set', ['x', 'y'], true, 's']]);
  });
});

// The summary of the analysis being redone stays open to edits while it runs
// (2026-12-29): laid again at the end, as it stands then.
describe('DetectionTracker.carryOver — the analysis edited while it is redone', () => {
  const none = () => false;
  const was = () => [
    det('a', { start: 10, end: 60, userConfirmed: true }),
    det('b', { start: 60, end: 110 }, MORRISON),
    det('m', { start: 120, end: 150, manual: true, userConfirmed: true, boundsByHand: true }, BUTTERFLY),
  ];
  const raws = () => [open(det('ra', { start: 10, end: 60 })), open(det('rb', { start: 60, end: 110 }, MORRISON))];
  const run = (now: Detection[], during: (t: DetectionTracker) => void = () => {}) => {
    const t = new DetectionTracker();
    t.carryOver({ annotations: was() }, none);
    t.finish(raws());
    during(t);
    t.carryOver({ annotations: now }, none);
    t.settleCarried();
    return t;
  };

  it('nothing changed: laid twice is laid once', () => {
    const once = new DetectionTracker();
    once.carryOver({ annotations: was() }, none);
    once.finish(raws());
    once.settleCarried();
    expect(run(was()).list()).toEqual(once.list());
  });

  it('a tune confirmed, a heart and a note given meanwhile are kept', () => {
    const [a, b, m] = was();
    const t = run([{ ...a!, liked: true, notes: 'n' }, { ...b!, tuneId: '5', settingId: '5', userConfirmed: true }, m!]);
    expect(t.list().map(d => [d.id, d.tuneId, d.liked, d.notes, d.userConfirmed]))
      .toEqual([['a', '1', true, 'n', true], ['b', '5', false, undefined, true], ['m', '5', false, undefined, true]]);
    const u = run([a!, { ...b!, liked: true }, m!]);
    expect(u.get('rb')).toMatchObject({ liked: true, userConfirmed: false });
  });

  it('a detection deleted meanwhile, or no longer confirmed, does not come back as it was', () => {
    const [a, b] = was();
    const t = run([{ ...a!, userConfirmed: false }, b!]);
    expect(t.list().map(d => [d.id, d.userConfirmed])).toEqual([['ra', false], ['rb', false]]);
  });

  it('what this screen changed stands', () => {
    const [a, b, m] = was();
    const t = run([{ ...a!, notes: 'n' }, b!, m!], x => { x.confirm('a', MORRISON); x.toggleLike('a'); x.confirm('m', null); });
    expect(t.get('a')).toMatchObject({ tuneId: '99', liked: true, notes: 'n' });
    expect(t.get('m')).toBeUndefined();
  });

  it('a set cut or linked meanwhile', () => {
    const [a, b, m] = was();
    expect(run([a!, { ...b!, opensSet: true }, m!]).get('rb')?.opensSet).toBe(true);
  });
});

describe('DetectionTracker — a confirmation vouches for the tune, not for its version (2026-12-23)', () => {
  // The Kesh heard in another of its settings, 5 above it as written: what the
  // decoder now gives a tune replayed in another key (viterbiSegmenter.ts's
  // spanSetting).
  const KESH_IN_G: DetectionAlternate = { ...KESH, settingId: '1b', transpose: 5 };
  const shownAs = (d: Detection | undefined) => d && [d.tuneId, d.settingId, keyOffsetOf(d), hasRecognisedSetting(d)];

  it('a re-analysis: a rated detection takes the setting heard there now, with its key', () => {
    const t = new DetectionTracker();
    // Stored with the recording-wide setting, before the decoder was fixed.
    t.carryOver({ annotations: [det('old')] }, d => d.id === 'old');
    t.finish([open(det('new', {}, KESH_IN_G))]);
    expect(shownAs(t.get('old'))).toEqual(['1', '1b', 5, true]);
  });

  it('live: a tune confirmed early follows the setting the growing span is heard in', () => {
    const t = new DetectionTracker();
    t.apply([open(det('a', { end: null, finalized: false, heardTo: 30 }))]);
    t.confirm('a', KESH);
    t.apply([update(det('a', { end: null, finalized: false, heardTo: 50 }, KESH_IN_G))]);
    expect(shownAs(t.get('a'))).toEqual(['1', '1b', 5, true]);
  });

  it('an alternate confirmed: in the setting the alternates now carry it in', () => {
    const t = new DetectionTracker();
    t.apply([open(det('a', { alternates: [MORRISON] }))]);
    t.confirm('a', MORRISON);
    t.apply([update(det('a', { alternates: [{ ...MORRISON, settingId: '99b', transpose: -2 }] }))]);
    expect(shownAs(t.get('a'))).toEqual(['99', '99b', -2, true]);
  });

  it('a tune named by hand keeps its own setting, scored since or not: nothing heard it in that one', () => {
    const t = new DetectionTracker();
    t.apply([open(det('a'))]);
    t.addManualAlternate('a', MORRISON);
    t.confirm('a', MORRISON);
    t.apply([update(det('a', { alternates: [{ ...MORRISON, settingId: '99b', transpose: -2 }] }))]);
    expect(shownAs(t.get('a'))).toEqual(['99', '99', null, false]);
  });

  it('a detection added by hand keeps its setting through a re-analysis that hears the tune there', () => {
    const t = new DetectionTracker();
    t.carryOver({ annotations: [det('old', { manual: true, userConfirmed: true })] }, () => false);
    t.finish([open(det('new', {}, KESH_IN_G))]);
    expect(t.get('old')?.settingId).toBe('1');
  });
});
