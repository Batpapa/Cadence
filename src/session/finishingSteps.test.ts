import { describe, it, expect } from 'vitest';
import { FinishingSteps } from './finishingSteps';

// The steps of the end of an analysis (2026-12-13): each begun ends the one in
// hand; a step planned and never begun did not happen; a step not planned
// comes right after the one in hand; progress is told when it moves by a
// hundredth.

function clock() {
  let now = 0;
  return { now: () => now, at: (ms: number) => { now = ms; } };
}

describe('the steps of the end of an analysis', () => {
  it('times each step, the one in hand without a time', () => {
    const c = clock();
    const s = new FinishingSteps(['check', 'last', 'save'], () => {}, c.now);
    s.begin('check');
    c.at(6400);
    s.begin('last');
    c.at(6700);
    expect(s.view()).toEqual([
      { key: 'check', status: 'done', ratio: null, seconds: 6.4 },
      { key: 'last', status: 'current', ratio: null, seconds: null },
      { key: 'save', status: 'todo', ratio: null, seconds: null },
    ]);
    s.begin('save');
    c.at(7000);
    s.end();
    expect(s.view().map(x => [x.key, x.status, x.seconds])).toEqual([['check', 'done', 6.4], ['last', 'done', 0.3], ['save', 'done', 0.3]]);
  });

  it('puts a step not planned right after the one in hand (the repair)', () => {
    const s = new FinishingSteps(['check', 'last', 'save'], () => {}, () => 0);
    s.begin('check');
    s.begin('repair');
    expect(s.view().map(x => `${x.key}:${x.status}`)).toEqual(['check:done', 'repair:current', 'last:todo', 'save:todo']);
  });

  it('turns a repair that did not go through into the copy, never shown done', () => {
    const c = clock();
    const s = new FinishingSteps(['last', 'check', 'write', 'save'], () => {}, c.now);
    s.begin('last');
    c.at(1000);
    s.begin('check');
    c.at(2000);
    s.begin('repair');
    c.at(5000);
    s.begin('copy');
    c.at(6000);
    s.begin('write');
    expect(s.view().map(x => [x.key, x.status, x.seconds])).toEqual([
      ['last', 'done', 1], ['check', 'done', 1], ['copy', 'done', 4], ['write', 'current', null], ['save', 'todo', null],
    ]);
  });

  it('drops a planned step that never happened', () => {
    const s = new FinishingSteps(['last', 'check', 'write', 'drive', 'save'], () => {}, () => 0);
    s.begin('last');
    s.begin('check');
    s.begin('write');
    s.begin('save');
    expect(s.view().map(x => x.key)).toEqual(['last', 'check', 'write', 'save']);
  });

  it('tells the progress of the step in hand when it moves by a hundredth, within 0..1', () => {
    let told = 0;
    const s = new FinishingSteps(['check'], () => { told++; }, () => 0);
    s.begin('check');
    const begun = told;
    s.progress(0.001);
    s.progress(0.004);
    s.progress(0.012);
    s.progress(1.5);
    expect(told - begun).toBe(3);
    expect(s.view()[0]!.ratio).toBe(1);
    // a step done has no bar
    s.end();
    expect(s.view()[0]!.ratio).toBeNull();
  });
});
