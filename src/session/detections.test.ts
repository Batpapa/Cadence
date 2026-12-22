import { describe, it, expect } from 'vitest';
import { findCardDetections, indexTuneId, cardsByExternalTuneId, cardOfTuneId, detectionTuneId, detectionsOnCards, notesInAnalysis, sessionsOf, clipPadding, CLIP_PAD_CHOICES_S } from './detections';
import { findByExternalId } from '../services/theSessionService';
import { TUNE_ANALYSER_MODULE_KEY, type Analysis, type Detection } from './model';
import type { Card } from '../types';

// The "detected in" panel is derived on every render, so what it says is only
// ever as right as this function. The cases that matter are the ones where the
// answer must CHANGE without anything being rewritten: a corrected detection,
// a card from another source, a session with no date.

function card(externalId?: string): Card {
  return { id: 'c', guid: 'g', name: 'A Tune', defaultImportance: 1, tags: [], ...(externalId ? { externalId } : {}), content: { notes: '', attachments: [] } };
}

function ann(id: string, tuneId: string, start: number, extra: Partial<Detection> = {}): Detection {
  return {
    id, tuneId, settingId: '1', title: 'A Tune', dance: 'reel', meter: '4/4',
    start, end: start + 60, confidence: 0.8, bucket: 'high', meanScore: 0.9,
    evidence: [], alternates: [],
    viterbiPick: { tuneId, settingId: '1', title: 'A Tune', dance: 'reel', meter: '4/4', meanScore: 0.9 },
    userConfirmed: false, liked: false, finalized: true,
    ...extra,
  } as Detection;
}

function session(id: string, date: string | null, annotations: Detection[]): Analysis {
  return { id, name: '', date, duration: 3600, mimeType: 'audio/webm', source: 'live', annotations };
}

const lib = (...s: Analysis[]) => Object.fromEntries(s.map(x => [x.id, x]));

describe('indexTuneId', () => {
  it('reads the tune id of a TheSession card: its external id itself', () => {
    expect(indexTuneId(card('thesession:1197'))).toBe('thesession:1197');
  });

  // Only a downloaded index's ids can ever match: the recogniser answers with those.
  it('answers null for anything else', () => {
    expect(indexTuneId(card())).toBeNull();
    expect(indexTuneId(card('irishtuneinfo:42'))).toBeNull();
    expect(indexTuneId(card('thesession-set:1-2'))).toBeNull();
    expect(indexTuneId(card('thesession:'))).toBeNull();
  });
});

describe('cardsByExternalTuneId', () => {
  it('gives findByExternalId\'s answer, the first card of a tune included', () => {
    const named = (id: string, externalId?: string): Card => ({ ...card(externalId), id });
    const cards = Object.fromEntries([
      named('a', 'thesession:1197'), named('b', 'thesession:1197'), named('c', 'thesession:abc'),
      named('d', 'irishtuneinfo:42'), named('e'),
    ].map(c => [c.id, c]));
    const cardOf = cardsByExternalTuneId(cards);
    for (const tuneId of ['thesession:1197', 'thesession:abc', 'thesession:42', '', 'irishtuneinfo:42']) {
      expect(cardOf(tuneId)?.id).toBe(findByExternalId(tuneId, cards)?.id);
    }
    expect(cardOf('thesession:1197')?.id).toBe('a');
  });
});

describe('findCardDetections', () => {
  it('finds every session that recognised the tune', () => {
    const groups = findCardDetections(card('thesession:7'), lib(
      session('s1', '2026-09-01T20:00:00Z', [ann('a', 'thesession:7', 10)]),
      session('s2', '2026-09-03T20:00:00Z', [ann('b', 'thesession:9', 10)]),
      session('s3', '2026-09-02T20:00:00Z', [ann('c', 'thesession:7', 30)]),
    ));
    expect(groups.map(g => g.session.id)).toEqual(['s3', 's1']); // newest first
  });

  // The user's rule: two passes through the same tune in one evening are two
  // destinations, not one line saying "twice".
  it('keeps every pass as its own detection, in playing order', () => {
    const groups = findCardDetections(card('thesession:7'), lib(
      session('s1', '2026-09-01T20:00:00Z', [ann('late', 'thesession:7', 900), ann('early', 'thesession:7', 120)]),
    ));
    expect(groups[0]!.detections.map(d => d.id)).toEqual(['early', 'late']);
    expect(groups[0]!.detections.map(d => d.start)).toEqual([120, 900]);
  });

  // The analysis's own list is what its summary screen shows, in its own order.
  it('never reorders the analysis it reads from', () => {
    const s = session('s1', '2026-09-01T20:00:00Z', [ann('late', 'thesession:7', 900), ann('early', 'thesession:7', 120)]);
    findCardDetections(card('thesession:7'), lib(s));
    expect(s.annotations.map(a => a.id)).toEqual(['late', 'early']);
  });

  // Matching on the detection's own tuneId means a correction is followed:
  // re-identifying a detection moves it from one card's list to another's, with
  // nothing to rewrite anywhere.
  it('follows a corrected identity rather than the algorithm first answer', () => {
    const corrected = ann('x', 'thesession:9', 10, {
      userConfirmed: true,
      viterbiPick: { tuneId: 'thesession:7', settingId: '1', title: 'Wrong', dance: 'reel', meter: '4/4', meanScore: 0.9 },
    });
    const sessions = lib(session('s1', '2026-09-01T20:00:00Z', [corrected]));
    expect(findCardDetections(card('thesession:7'), sessions)).toEqual([]);
    expect(findCardDetections(card('thesession:9'), sessions)[0]!.detections[0]!.userConfirmed).toBe(true);
  });

  it('says nothing for a card no session ever recognised', () => {
    const sessions = lib(session('s1', '2026-09-01T20:00:00Z', [ann('a', 'thesession:9', 10)]));
    expect(findCardDetections(card('thesession:7'), sessions)).toEqual([]);
    expect(findCardDetections(card('irishtuneinfo:7'), sessions)).toEqual([]);
    expect(findCardDetections(card('thesession:7'), {})).toEqual([]);
  });

  // An unknown date is not a very old one; sorting it first would bury real
  // sessions under something that says nothing.
  it('puts an undated import last, not first', () => {
    const groups = findCardDetections(card('thesession:7'), lib(
      session('undated', null, [ann('a', 'thesession:7', 10)]),
      session('dated', '2020-01-01T20:00:00Z', [ann('b', 'thesession:7', 10)]),
    ));
    expect(groups.map(g => g.session.id)).toEqual(['dated', 'undated']);
  });
});

// A tune card recognised from its own ABC (cardIndex.ts, 2026-11-16): its
// detections carry `card:<id>`, or its TheSession tune when it is one.
describe('a card\'s own tune id', () => {
  const handMade: Card = { ...card(), id: 'h', type: 'tune' };
  const fromSession: Card = { ...card('thesession:7'), id: 's', type: 'tune' };
  const cards = { h: handMade, s: fromSession };

  it('names a TheSession card by its tune, any other by its id', () => {
    expect(detectionTuneId(fromSession)).toBe('thesession:7');
    expect(detectionTuneId(handMade)).toBe('card:h');
  });

  it('finds the card of either id, by id for its own', () => {
    expect(cardOfTuneId('card:h', cards)?.id).toBe('h');
    expect(cardOfTuneId('thesession:7', cards)?.id).toBe('s');
    expect(cardOfTuneId('card:s', cards)?.id).toBe('s');
    expect(cardOfTuneId('card:gone', cards)).toBeUndefined();
    expect(cardOfTuneId('thesession:8', cards)).toBeUndefined();
    const cardOf = cardsByExternalTuneId(cards);
    for (const id of ['card:h', 'thesession:7', 'card:s', 'card:gone', 'thesession:8']) expect(cardOf(id)?.id).toBe(cardOfTuneId(id, cards)?.id);
  });

  it('lists a hand-made card\'s detections, and both kinds for a TheSession card', () => {
    const sessions = lib(session('s1', '2026-09-01T20:00:00Z', [ann('a', 'card:h', 10), ann('b', 'thesession:7', 100), ann('c', 'card:s', 200)]));
    expect(findCardDetections(handMade, sessions)[0]!.detections.map(d => d.id)).toEqual(['a']);
    expect(findCardDetections(fromSession, sessions)[0]!.detections.map(d => d.id)).toEqual(['b', 'c']);
  });
});

describe('detectionsOnCards', () => {
  // Absence is the default, as everywhere else: whoever records sessions is the
  // only one who ever sees the panel, and for them it is the point.
  it('is on unless explicitly turned off', () => {
    expect(detectionsOnCards({})).toBe(true);
    expect(detectionsOnCards({ modules: {} })).toBe(true);
    expect(detectionsOnCards({ modules: { [TUNE_ANALYSER_MODULE_KEY]: { sessions: {} } } })).toBe(true);
    expect(detectionsOnCards({ modules: { [TUNE_ANALYSER_MODULE_KEY]: { sessions: {}, detectionsOnCards: false } } })).toBe(false);
  });
});

describe('notesInAnalysis', () => {
  // Off for everyone who never touched it since 2026-12-06 (it was on from
  // 2026-11-28). Only an explicit `true` shows the notes; a `false` written
  // back when absence meant on stays off.
  it('is off unless explicitly turned on', () => {
    expect(notesInAnalysis({})).toBe(false);
    expect(notesInAnalysis({ modules: { [TUNE_ANALYSER_MODULE_KEY]: { sessions: {} } } })).toBe(false);
    expect(notesInAnalysis({ modules: { [TUNE_ANALYSER_MODULE_KEY]: { sessions: {}, notesInAnalysis: true } } })).toBe(true);
    expect(notesInAnalysis({ modules: { [TUNE_ANALYSER_MODULE_KEY]: { sessions: {}, notesInAnalysis: false } } })).toBe(false);
  });
});

describe('clipPadding', () => {
  const withPad = (clipPadding: unknown) => ({ modules: { [TUNE_ANALYSER_MODULE_KEY]: { sessions: {}, clipPadding } } });

  it('is 3 s until chosen', () => {
    expect(clipPadding({})).toBe(3);
    expect(clipPadding({ modules: { [TUNE_ANALYSER_MODULE_KEY]: { sessions: {} } } })).toBe(3);
  });

  it('reads every choice it offers, none at all included', () => {
    for (const n of CLIP_PAD_CHOICES_S) expect(clipPadding(withPad(n))).toBe(n);
    expect(clipPadding(withPad(0))).toBe(0);
  });

  it('takes a value it does not offer as the default', () => {
    for (const v of [4, -1, 600, NaN, '5', null]) expect(clipPadding(withPad(v))).toBe(3);
  });
});

describe('sessionsOf', () => {
  it('reads the module slice, and survives a user who has never opened it', () => {
    expect(sessionsOf({})).toEqual({});
    expect(sessionsOf({ modules: {} })).toEqual({});
    const s = session('s1', null, []);
    expect(sessionsOf({ modules: { [TUNE_ANALYSER_MODULE_KEY]: { sessions: { s1: s } } } })).toEqual({ s1: s });
  });
});
