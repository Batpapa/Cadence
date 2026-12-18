import { describe, expect, it } from 'vitest';
import { convertAnalyserModule, convertAnalysis, convertWindow } from './analysisIds';
import { indexOfId, localIdOf, theSessionNumberOf } from './recognition/indexedId';
import { unnamedTuneLabel, titleOrUnnamed } from './unnamedTune';
import { setLanguage } from '../services/i18nService';

// An analysis as a version from before 2026-12-06 stored it: TheSession's ids
// bare, the name as `displayName`.
const oldTune = (tuneId: string, settingId: string, displayName: string) => ({ tuneId, settingId, displayName, dance: 'reel', meter: '4/4', meanScore: 0.5 });
const oldAnalysis = () => ({
  id: 'a', name: 'A',
  annotations: [{
    id: 'd', ...oldTune('55', '12345', 'kesh, the'), start: 0, end: 10,
    viterbiPick: oldTune('55', '12345', 'kesh, the'),
    alternates: [oldTune('1', '1', "o'neill's"), oldTune('card:g', 'card:g:h', 'my reel')],
    manualAlternates: [oldTune('7', '70', '')],
  }],
  confirmations: [{ id: 'c', pick: oldTune('1', '1', "o'neill's"), manualAlternates: [oldTune('7', '70', 'x')], last: { id: 'd', ...oldTune('55', '12345', 'kesh, the'), viterbiPick: oldTune('55', '12345', 'k') } }],
  cardVersions: { 'card:g:h': 'X:1' },
});

describe('converting what was stored before the prefixes', () => {
  it('prefixes TheSession\'s ids and turns names into titles, everywhere a tune is named', () => {
    const a = oldAnalysis();
    convertAnalysis(a);
    const d = a.annotations[0] as Record<string, unknown>;
    expect(d).toMatchObject({ tuneId: 'thesession:55', settingId: 'thesession:12345', title: 'kesh, the' });
    expect(d).not.toHaveProperty('displayName');
    expect(d['viterbiPick']).toMatchObject({ tuneId: 'thesession:55', settingId: 'thesession:12345', title: 'kesh, the' });
    expect(d['alternates']).toEqual([
      { tuneId: 'thesession:1', settingId: 'thesession:1', title: "o'neill's", dance: 'reel', meter: '4/4', meanScore: 0.5 },
      // A card's ids had their prefix already.
      { tuneId: 'card:g', settingId: 'card:g:h', title: 'my reel', dance: 'reel', meter: '4/4', meanScore: 0.5 },
    ]);
    // An empty name is no name.
    expect(d['manualAlternates']).toEqual([{ tuneId: 'thesession:7', settingId: 'thesession:70', dance: 'reel', meter: '4/4', meanScore: 0.5 }]);
    const c = a.confirmations[0] as unknown as Record<string, Record<string, unknown>>;
    expect(c['pick']).toMatchObject({ tuneId: 'thesession:1', title: "o'neill's" });
    expect((c['manualAlternates'] as unknown as Record<string, unknown>[])[0]).toMatchObject({ tuneId: 'thesession:7', title: 'x' });
    expect(c['last']).toMatchObject({ tuneId: 'thesession:55', title: 'kesh, the' });
    expect((c['last']!['viterbiPick'] as Record<string, unknown>)).toMatchObject({ tuneId: 'thesession:55', title: 'k' });
    expect(a.cardVersions).toEqual({ 'card:g:h': 'X:1' });
  });

  it('changes nothing the second time, nor on what is already converted', () => {
    const a = oldAnalysis();
    convertAnalysis(a);
    const once = structuredClone(a);
    convertAnalysis(a);
    expect(a).toEqual(once);
  });

  it('keeps a title already there over an older name', () => {
    const t = { tuneId: 'thesession:1', settingId: 'thesession:1', title: 'New', displayName: 'old' };
    convertAnalysis({ annotations: [t] });
    expect(t).toEqual({ tuneId: 'thesession:1', settingId: 'thesession:1', title: 'New' });
  });

  it('converts a window\'s candidates', () => {
    const w = { tWindowStart: 0, tWindowEnd: 10, empty: false, candidates: [{ tuneId: '9', settingId: '90', displayName: 'nine', score: 0.4 }] };
    convertWindow(w);
    expect(w.candidates).toEqual([{ tuneId: 'thesession:9', settingId: 'thesession:90', title: 'nine', score: 0.4 }]);
  });

  it('survives what an older version may have left: nothing, or odd shapes', () => {
    expect(() => convertAnalysis(undefined)).not.toThrow();
    expect(() => convertAnalysis({ annotations: [null, 3, { tuneId: 5 }] })).not.toThrow();
    expect(() => convertAnalyserModule({ sessions: null, recognitionIndexes: 'x' })).not.toThrow();
  });

  it('renames the cards\' index "card", the first entry standing when both are there', () => {
    const mod = { sessions: { a: oldAnalysis() }, recognitionIndexes: [{ id: 'thesession', on: true }, { id: 'cards', on: false }, { id: 'card', on: true }] };
    convertAnalyserModule(mod);
    expect(mod.recognitionIndexes).toEqual([{ id: 'thesession', on: true }, { id: 'card', on: false }]);
    expect(mod.sessions.a.annotations[0]!.tuneId).toBe('thesession:55');
  });
});

describe('ids with their index', () => {
  it('reads the index before the first colon, the rest as the id in it', () => {
    expect(indexOfId('thesession:55')).toBe('thesession');
    expect(localIdOf('card:g:h')).toBe('g:h');
    expect(indexOfId('55')).toBeNull();
    expect(localIdOf('55')).toBe('55');
  });

  it('reads TheSession\'s number only off one of its ids', () => {
    expect(theSessionNumberOf('thesession:55')).toBe(55);
    expect(theSessionNumberOf('thesession:abc')).toBeNull();
    expect(theSessionNumberOf('card:55')).toBeNull();
    expect(theSessionNumberOf('55')).toBeNull();
    expect(theSessionNumberOf(undefined)).toBeNull();
  });
});

describe('a tune nothing names', () => {
  it('is called by its index and its id there, made when shown', () => {
    setLanguage('fr');
    expect(unnamedTuneLabel('thesession:55')).toBe('TheSession n° 55');
    expect(unnamedTuneLabel('card:g')).toBe('Cartes n° g');
    expect(unnamedTuneLabel('bede:42')).toBe('bede n° 42');
    setLanguage('en');
    expect(unnamedTuneLabel('thesession:55')).toBe('TheSession no. 55');
    // shown as screens show it: a title of FolkFriend's index (lower case), one
    // of the index built since (as TheSession writes it)
    expect(titleOrUnnamed({ tuneId: 'thesession:55', title: 'kesh, the' })).toBe('The Kesh');
    expect(titleOrUnnamed({ tuneId: 'thesession:55', title: 'Kesh, The' })).toBe('The Kesh');
    expect(titleOrUnnamed({ tuneId: 'thesession:55' })).toBe('TheSession no. 55');
  });
});
