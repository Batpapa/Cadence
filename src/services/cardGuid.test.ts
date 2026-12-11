import { describe, it, expect } from 'vitest';
import { realignCardGuids, mirrorCardGuids } from './cardGuid';
import { normaliseState } from './stateNormalise';
import { migrateState } from './migration';
import { parseCardPackageFromText } from './importExport';
import { cardOfTuneId, findCardDetections } from '../session/detections';
import { cardsByTuneId } from '../session/tunesets';
import type { Analysis } from '../session/model';
import type { AppState, Card } from '../types';

// ── The guid gives way to the id (2026-12-08) ────────────────────────────────

type Raw = Record<string, unknown>;

const card = (id: string, guid: string | undefined, over: Raw = {}): Raw =>
  ({ id, ...(guid === undefined ? {} : { guid }), name: id, defaultImportance: 1, tags: [], content: { notes: '', attachments: [] }, ...over });

function stateOf(cards: Raw[], sessions: Raw = {}): Raw {
  return { cards: Object.fromEntries(cards.map(c => [c['id'], c])), modules: { 'tune-analyser': { sessions } } };
}

const sessionsOf = (s: Raw) => ((s['modules'] as Raw)['tune-analyser'] as Raw)['sessions'] as Record<string, Raw>;

describe('realignCardGuids', () => {
  it('renames every card id an analysis holds, and the versions it carries', () => {
    const tune = (tuneId: string, settingId: string) => ({ tuneId, settingId });
    const detection = {
      id: 'd', ...tune('card:g1', 'card:g1:h1'),
      viterbiPick: tune('card:g1', 'card:g1:h2'),
      alternates: [tune('thesession:55', 'thesession:9'), tune('card:g1', 'card:g1')],
      manualAlternates: [tune('card:g1', 'card:g1')],
    };
    const s = stateOf([card('c1', 'g1')], { a: {
      id: 'a',
      annotations: [detection],
      confirmations: [{ pick: tune('card:g1', 'card:g1:h1'), manualAlternates: [tune('card:g1', 'card:g1')], last: structuredClone(detection) }],
      cardVersions: { 'card:g1:h1': 'X:1', 'card:other:h': 'X:2' },
    } });
    realignCardGuids(s);
    const text = JSON.stringify(sessionsOf(s));
    expect(text).not.toContain('card:g1');
    const a = sessionsOf(s)['a']!;
    expect(a['annotations']).toEqual([{
      id: 'd', ...tune('card:c1', 'card:c1:h1'),
      viterbiPick: tune('card:c1', 'card:c1:h2'),
      alternates: [tune('thesession:55', 'thesession:9'), tune('card:c1', 'card:c1')],
      manualAlternates: [tune('card:c1', 'card:c1')],
    }]);
    // A card id naming no card it knows is left as it is.
    expect(a['cardVersions']).toEqual({ 'card:c1:h1': 'X:1', 'card:other:h': 'X:2' });
  });

  it('points back by its id a reference whose id finds no card but whose guid does', () => {
    const s = stateOf([
      card('c1', 'g1'),
      card('x', 'x', { content: { notes: '', attachments: [
        { type: 'card', id: 'stale', guid: 'g1', title: 'a' },
        { type: 'card', id: 'c1', guid: 'something else', title: 'b' },
        { type: 'card', id: 'gone', guid: 'gone too', title: 'c' },
      ] } }),
    ]);
    realignCardGuids(s);
    const refs = ((s['cards'] as Record<string, Raw>)['x']!['content'] as Raw)['attachments'] as Raw[];
    expect(refs.map(r => r['id'])).toEqual(['c1', 'c1', 'gone']);
  });

  it('touches no analysis when every guid is its card id already', () => {
    const sessions = { a: { id: 'a', annotations: [{ id: 'd', tuneId: 'card:c1', settingId: 'card:c1:h' }] } };
    const s = stateOf([card('c1', 'c1')], structuredClone(sessions));
    realignCardGuids(s);
    expect(sessionsOf(s)).toEqual(sessions);
  });

  it('copes with anything an older version may have written', () => {
    expect(() => realignCardGuids({})).not.toThrow();
    expect(() => realignCardGuids({ cards: { a: null, b: 3, c: { id: 'c', guid: 'g', tunes: 'x', content: { attachments: [null, 'x'] } } }, modules: { 'tune-analyser': { sessions: { a: null } } } })).not.toThrow();
  });
});

describe('mirrorCardGuids', () => {
  it('gives every card and reference its id as its guid', () => {
    const s = stateOf([
      card('c1', undefined),
      card('s', 'old', { tunes: [{ id: 'c1', title: 'a' }], content: { notes: '', attachments: [{ type: 'card', id: 'gone', guid: 'x', title: 'b' }] } }),
    ]);
    mirrorCardGuids(s);
    const cards = s['cards'] as Record<string, Raw>;
    expect(cards['c1']!['guid']).toBe('c1');
    expect(cards['s']!['guid']).toBe('s');
    expect((cards['s']!['tunes'] as Raw[])[0]!['guid']).toBe('c1');
    expect(((cards['s']!['content'] as Raw)['attachments'] as Raw[])[0]!['guid']).toBe('gone');
  });
});

describe('a card a bundle from before creates, after the migration', () => {
  // It arrives by Drive into a state already labelled v12: no step runs again,
  // the normalisation settles it.
  it('is settled by the normalisation: its detections, the references to it, its guid', () => {
    const s = stateOf([
      card('new', 'its-own-guid', { type: 'tune' }),
      card('set', 'set', { type: 'tuneset', tunes: [{ id: 'new', guid: 'its-own-guid', title: 'new' }] }),
    ], { a: { id: 'a', annotations: [{ id: 'd', tuneId: 'card:its-own-guid', settingId: 'card:its-own-guid:h' }] } });
    normaliseState(s as unknown as AppState);
    expect(sessionsOf(s)['a']!['annotations']).toEqual([{ id: 'd', tuneId: 'card:new', settingId: 'card:new:h' }]);
    const cards = s['cards'] as Record<string, Raw>;
    expect(cards['new']!['guid']).toBe('new');
    expect((cards['set']!['tunes'] as Raw[])[0]).toEqual({ id: 'new', guid: 'new', title: 'new' });
  });

  it('changes nothing the second time', () => {
    const s = stateOf([card('new', 'its-own-guid')], { a: { id: 'a', annotations: [{ id: 'd', tuneId: 'card:its-own-guid', settingId: 'card:its-own-guid' }] } });
    normaliseState(s as unknown as AppState);
    const once = JSON.stringify(s);
    normaliseState(s as unknown as AppState);
    expect(JSON.stringify(s)).toBe(once);
  });
});

describe('a card deleted before the migration', () => {
  it("keeps its detections named by the id its references hold, for the repair to find them again", () => {
    const s = stateOf(
      [card('set', 'set', { type: 'tuneset', tunes: [{ id: 't', guid: 'G', title: 'Gone' }] })],
      { a: { id: 'a', annotations: [{ id: 'd', tuneId: 'card:G', settingId: 'card:G:h' }] } },
    );
    realignCardGuids(s);
    mirrorCardGuids(s);
    expect(sessionsOf(s)['a']!['annotations']).toEqual([{ id: 'd', tuneId: 'card:t', settingId: 'card:t:h' }]);
    // The repair puts the card back under the reference's id (attachmentList.tsx).
    const cards = s['cards'] as Record<string, Raw>;
    cards['t'] = card('t', undefined, { type: 'tune' });
    const sessions = sessionsOf(s) as unknown as Record<string, Analysis>;
    expect(cardOfTuneId('card:t', cards as unknown as Record<string, Card>)?.id).toBe('t');
    expect(findCardDetections(cards['t'] as unknown as Card, sessions)[0]!.detections.map(d => d.id)).toEqual(['d']);
  });

  it('gives a reference with no id at all its guid as its id', () => {
    const s = stateOf([card('set', 'set', { tunes: [{ id: '', guid: 'G', title: 'Gone' }] })]);
    realignCardGuids(s);
    expect(((s['cards'] as Record<string, Raw>)['set']!['tunes'] as Raw[])[0]!['id']).toBe('G');
  });
});

describe('from a v11 state to a card found by its detections', () => {
  it('migrates, normalises, and every lookup finds the card from the renamed ids', () => {
    const s = {
      schemaVersion: 11,
      ...stateOf([card('c1', 'g1', { type: 'tune' })], { a: { id: 'a', startedAt: '2026-11-01T20:00:00Z', annotations: [{ id: 'd', start: 0, tuneId: 'card:g1', settingId: 'card:g1:h' }] } }),
    } as unknown as AppState;
    migrateState(s);
    normaliseState(s);
    const sessions = sessionsOf(s as unknown as Raw) as unknown as Record<string, Analysis>;
    const c1 = s.cards['c1']!;
    expect(cardOfTuneId('card:c1', s.cards)?.id).toBe('c1');
    expect(cardsByTuneId(s.cards).get('card:c1')?.id).toBe('c1');
    expect(findCardDetections(c1, sessions)[0]!.detections.map(d => d.id)).toEqual(['d']);
    expect(c1.guid).toBe('c1');
  });

  it('keeps the first version carried when two guids name the same card', () => {
    const s = stateOf([card('c1', 'g1')], { a: { id: 'a', cardVersions: { 'card:c1:h': 'kept', 'card:g1:h': 'dropped' } } });
    realignCardGuids(s);
    expect(sessionsOf(s)['a']!['cardVersions']).toEqual({ 'card:c1:h': 'kept' });
  });
});

describe('reading ids from stored or received data', () => {
  it('never takes an inherited property for a card', () => {
    const cards = { c1: card('c1', undefined) } as unknown as Record<string, Card>;
    expect(cardOfTuneId('card:constructor', cards)).toBeUndefined();
    expect(cardOfTuneId('card:__proto__', cards)).toBeUndefined();
  });
});

describe('a card package', () => {
  it('comes in without its guids: the normalisation writes them', () => {
    const [c] = parseCardPackageFromText(JSON.stringify({ schemaVersion: 11, cards: [
      card('c1', 'g1', { type: 'tuneset', tunes: [{ id: 't', guid: 'gt', title: 'T' }] }),
    ] }));
    expect(c!.guid).toBeUndefined();
    expect(c!.tunes![0]!.guid).toBeUndefined();
  });
});
