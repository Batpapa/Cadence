import { describe, expect, it } from 'vitest';
import { ScreenDetections, type ScreenLook } from './screenDetections';
import type { Detection, DetectionEvent, WindowCandidate } from '../model';

// The live screen (screenDetections.ts): the segmenter's list through the tune trackers' look, its
// ids kept steady; without a look, the segmenter's list as it is.

function det(id: string, tuneId: string, start: number, end: number | null, finalized = false): Detection {
  return {
    id, tuneId, settingId: `s${tuneId}`, dance: 'reel', meter: '4/4', start, end,
    confidence: 0.8, bucket: 'high', meanScore: 0.5,
    evidence: [{ t: start, tEnd: (end ?? start + 20), score: 0.5, margin: 0 }],
    alternates: [], viterbiPick: { tuneId, settingId: `s${tuneId}`, dance: 'reel', meter: '4/4', meanScore: 0.5 },
    userConfirmed: false, liked: false, finalized,
  };
}

describe('the list shown', () => {
  /** The segmenter's list as `ds`: the events that take its last list there. */
  const segmenter = () => {
    let last = new Map<string, Detection>();
    return (...ds: Detection[]): DetectionEvent[] => {
      const next = new Map(ds.map(d => [d.id, d] as [string, Detection]));
      const events: DetectionEvent[] = [...last.keys()].filter(id => !next.has(id)).map(id => ({ type: 'retract', id }) as DetectionEvent);
      for (const d of ds) if (last.get(d.id) !== d) events.push({ type: last.has(d.id) ? 'update' : 'open', detection: d });
      last = next;
      return events;
    };
  };
  const kinds = (events: DetectionEvent[]) => events.map(e => (e.type === 'retract' ? `retract ${e.id}` : `${e.type} ${e.detection.id} ${e.detection.tuneId}`));

  it('without a look, the segmenter\'s list as it is; an id kept while the segmenter re-ids the same tune over the same stretch', () => {
    const seg = segmenter(), screen = new ScreenDetections();
    expect(kinds(screen.refresh(seg(det('r1', 'A', 10, null))))).toEqual(['open r1 A']);
    expect(screen.refresh([])).toEqual([]);
    // the same tune, a new id, overlapping: shown under the first id
    expect(kinds(screen.refresh(seg(det('r2', 'A', 12, 60))))).toEqual(['update r1 A']);
    // and further updates of r2 stay on r1
    expect(kinds(screen.refresh(seg(det('r2', 'A', 12, 65, true))))).toEqual(['close r1 A']);
    expect(screen.list().map(d => d.id)).toEqual(['r1']);
  });

  it('renamed over its stretch: the old one goes, the new one comes', () => {
    const seg = segmenter(), screen = new ScreenDetections();
    const b = det('r2', 'B', 100, null);
    screen.refresh(seg(det('r1', 'A', 10, null), b));
    expect(kinds(screen.refresh(seg(det('r3', 'C', 10, 70), b)))).toEqual(['retract r1', 'open r3 C']);
    expect(kinds(screen.refresh(seg(b)))).toEqual(['retract r3']);
  });

  describe('with the tune trackers\' look (tuneTracker.ts)', () => {
    const cand = (tuneId: string): WindowCandidate => ({ tuneId, settingId: `s${tuneId}`, dance: 'jig', meter: '6/8', score: 0.55 });
    const look = (first: string | null, playing: string | null = null, at = 0): ScreenLook => ({ confirms: t => t === first, playing: playing ? { candidate: cand(playing), at } : null });

    it('an open name shows once the trackers rank its tune first, then stays; a closed one at once', () => {
      const seg = segmenter(), screen = new ScreenDetections();
      expect(kinds(screen.refresh(seg(det('r0', 'Z', 0, 9), det('r1', 'A', 10, null)), look('B')))).toEqual(['open r0 Z']);
      expect(screen.relook(look('B'))).toEqual([]);
      expect(kinds(screen.relook(look('A')))).toEqual(['open r1 A']);
      // confirmed once: shown whatever the trackers say next
      expect(screen.relook(look(null))).toEqual([]);
      expect(screen.list().map(d => d.id)).toEqual(['r0', 'r1']);
      // renamed: the new name waits again
      expect(kinds(screen.refresh(seg(det('r0', 'Z', 0, 9), det('r1', 'C', 10, null)), look('A')))).toEqual(['retract r1']);
      // without a look (the end of the recording): the segmenter's list as it is
      expect(kinds(screen.refresh([]))).toEqual(['open r1 C']);
    });

    it('the tune heard before the segmenter names it: a detection of its own, whose id the segmenter\'s takes', () => {
      const seg = segmenter(), screen = new ScreenDetections();
      screen.refresh(seg(det('r1', 'A', 10, null)), look('A'));
      // the trackers hear B clearly at 60 s: B shown from 50 s, A as ending there
      const ev = screen.relook(look('B', 'B', 60));
      expect(kinds(ev).sort()).toEqual([`open ${screen.list()[1]!.id} B`, 'update r1 A'].sort());
      const [a, b] = screen.list();
      expect([a!.id, a!.end]).toEqual(['r1', 50]);
      expect([b!.tuneId, b!.start, b!.end, b!.finalized]).toEqual(['B', 50, null, false]);
      const provisional = b!.id;
      // told to the page apart from the detection (LiveLook), which carries nothing of it
      expect(screen.provisionalId).toBe(provisional);
      // heard again a second later: the same detection, nothing to tell beyond its growing evidence
      expect(kinds(screen.relook(look('B', 'B', 61)))).toEqual([`update ${provisional} B`]);
      // the segmenter names B over that stretch: shown under the provisional id, A open again until
      // the segmenter closes it
      expect(kinds(screen.refresh(seg(det('r1', 'A', 10, 52), det('r2', 'B', 48, null)), look('B', 'B', 65))).sort()).toEqual([`update ${provisional} B`, 'update r1 A'].sort());
      expect(screen.list().map(d => [d.id, d.tuneId, d.start, d.end])).toEqual([['r1', 'A', 10, 52], [provisional, 'B', 48, null]]);
      // the recognition has spoken: no longer provisional, under the same id
      expect(screen.provisionalId).toBeNull();
      // and stays there: the end of the recording shows the segmenter's list under the ids shown
      expect(kinds(screen.refresh(seg(det('r1', 'A', 10, 52), det('r2', 'B', 48, 90, true))))).toEqual([`close ${provisional} B`]);
    });

    it('the tune heard no longer: the provisional detection goes, the open one is open again', () => {
      const seg = segmenter(), screen = new ScreenDetections();
      screen.refresh(seg(det('r1', 'A', 10, null)), look('A'));
      screen.relook(look('B', 'B', 60));
      const provisional = screen.list()[1]!.id;
      expect(kinds(screen.relook(look('A'))).sort()).toEqual([`retract ${provisional}`, 'update r1 A'].sort());
      expect(screen.list().map(d => [d.id, d.end])).toEqual([['r1', null]]);
      expect(screen.provisionalId).toBeNull();
    });
  });

  it('never shows two detections under one id', () => {
    const seg = segmenter(), screen = new ScreenDetections();
    screen.refresh(seg(det('r1', 'A', 10, 60)));
    // two detections of A both overlapping the one shown: one keeps the id
    screen.refresh(seg(det('r2', 'A', 10, 40), det('r3', 'A', 41, 60)));
    const ids = screen.list().map(d => d.id);
    expect(new Set(ids).size).toBe(2);
    expect(ids).toContain('r1');
  });
});
