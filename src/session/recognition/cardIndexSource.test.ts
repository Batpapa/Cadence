import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Card } from '../../types';

// The links' fetch and this device's key-value store, stood in for: what is
// tested is what the gathering does with them.
const kv = new Map<string, unknown>();
vi.mock('../db', () => ({
  kvGet: async (key: string) => kv.get(key),
  kvSet: async (key: string, value: unknown) => { kv.set(key, value); },
}));
const online = new Map<string, string>();
vi.mock('../../services/abcLink', () => ({
  fetchAbcLink: async (link: { url: string }) => {
    const text = online.get(link.url);
    if (text === undefined) throw new Error('offline');
    return { type: 'file', name: 'x.abc', mimeType: 'text/vnd.abc', data: btoa(text) };
  },
  peekAbcLink: () => undefined,
}));
// A file kept out of the state: on this device (`held`), else on a Drive out
// of reach.
const held = new Map<string, string>();
vi.mock('../../services/attachmentStore', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../services/attachmentStore')>();
  return {
    ...real,
    attachmentBlob: async (f: { external: { id: string } }) => {
      const text = held.get(f.external.id);
      if (text === undefined) throw new real.AttachmentNotHere(f as never, 'offline');
      return new Blob([text]);
    },
  };
});

const { cardIndexTunes, cardsIndexKey, installCardRecognition } = await import('./cardIndexSource');
const { getSettingAbcMetaSync } = await import('./indexStore');
const { abcVersionHash } = await import('./cardIndex');
const { TUNE_ANALYSER_MODULE_KEY } = await import('../model');

const TUNE = (n: string) => `X:1\nT:${n}\nM:4/4\nL:1/8\nK:D\nDEFG ABcd|`;
const link = (url: string) => ({ type: 'embed' as const, id: url, url, title: 'score', embedUrl: url });
const tuneCard = (id: string, attachments: Card['content']['attachments'], type = 'tune'): Card =>
  ({ id, name: id, defaultImportance: 1, tags: [], type, content: { notes: '', attachments } });
const file = (text: string) => ({ type: 'file' as const, name: 'a.abc', mimeType: 'text/vnd.abc', data: btoa(text) });

const externalFile = (id: string) =>
  ({ type: 'file' as const, name: 'a.abc', mimeType: 'text/vnd.abc', data: '', external: { id, bytes: 1, driveFileId: 'd-' + id } });

beforeEach(() => { kv.clear(); online.clear(); held.clear(); });

describe('cardIndexTunes', () => {
  it('reads attached and linked scores of tune cards only', async () => {
    online.set('https://x.org/b.abc', TUNE('B'));
    const tunes = await cardIndexTunes({
      a: tuneCard('a', [file(TUNE('A'))]),
      b: tuneCard('b', [link('https://x.org/b.abc')]),
      n: tuneCard('n', [file(TUNE('N'))], 'tuneset'),
    });
    expect(tunes.map(t => t.cardId).sort()).toEqual(['a', 'b']);
    expect(tunes.find(t => t.cardId === 'b')!.versions[0]!.abc).toContain('T:B');
  });

  it('takes a tune typed without its K:, not a text that is no music', async () => {
    const tunes = await cardIndexTunes({
      a: tuneCard('a', [file('X:1\nT:A\nM:6/8\n|:"D"DFA AFA|!accent!B3 "la" ~A3:|')]),
      b: tuneCard('b', [file('T:B\nThe same in D, | see the other card |')]),
    });
    expect(tunes.map(t => t.cardId)).toEqual(['a']);
    expect(tunes[0]!.versions[0]!.meter).toBe('6/8');
  });

  // Offline, the last text a link gave on this device stands in for it.
  it('keeps what a link gave, and uses it when the link cannot be had', async () => {
    const cards = { b: tuneCard('b', [link('https://x.org/b.abc')]) };
    online.set('https://x.org/b.abc', TUNE('B1'));
    await cardIndexTunes(cards);
    online.clear();
    const offline = await cardIndexTunes(cards);
    expect(offline[0]!.versions[0]!.abc).toContain('T:B1');
    online.set('https://x.org/b.abc', TUNE('B2'));
    expect((await cardIndexTunes(cards))[0]!.versions[0]!.abc).toContain('T:B2');
  });

  it('forgets the links no tune card holds any more', async () => {
    online.set('https://x.org/b.abc', TUNE('B'));
    await cardIndexTunes({ b: tuneCard('b', [link('https://x.org/b.abc')]) });
    await cardIndexTunes({ a: tuneCard('a', [file(TUNE('A'))]) });
    expect(kv.get('cardLinkAbc')).toEqual({});
  });

  // Said, not dropped in silence (2026-12-06): the screen shows how many.
  it('counts the cards whose ABC is on a Drive out of reach, and leaves them out', async () => {
    held.set('here', TUNE('H'));
    let unreachable: number | null = null;
    const tunes = await cardIndexTunes({
      h: tuneCard('h', [externalFile('here')]),
      o: tuneCard('o', [externalFile('gone1'), externalFile('gone2')]),
      // One file out of reach, the other here: still recognised, not counted.
      m: tuneCard('m', [externalFile('gone3'), file(TUNE('M'))]),
    }, undefined, n => { unreachable = n; });
    expect(tunes.map(t => t.cardId).sort()).toEqual(['h', 'm']);
    expect(unreachable).toBe(1);
  });
});

// A shared analysis carries the card versions it names (Analysis.cardVersions):
// the receiver reads them where its own cards cannot answer.
describe('a card version, read back', () => {
  const v1 = TUNE('V1'), v2 = TUNE('V2');
  const id = `card:g:${abcVersionHash(v1)}`;
  const state = (cards: Record<string, Card>) => ({
    cards,
    modules: { [TUNE_ANALYSER_MODULE_KEY]: { sessions: { s: { id: 's', annotations: [], cardVersions: { [id]: v1 } } } } },
  }) as unknown as import('../../types').AppState;

  it('comes from the received analysis when this device has not got the card', () => {
    installCardRecognition(() => state({}));
    expect(getSettingAbcMetaSync(id)?.abc).toBe(v1);
  });

  it('comes from the received analysis before the card\'s other score', () => {
    installCardRecognition(() => state({ g: tuneCard('g', [file(v2)]) }));
    expect(getSettingAbcMetaSync(id)?.abc).toBe(v1);
  });

  it('comes from the card itself when the card holds it', () => {
    const own = TUNE('V1');
    installCardRecognition(() => state({ g: tuneCard('g', [file(own)]) }));
    expect(getSettingAbcMetaSync(id)?.abc).toBe(own);
  });
});

// The cards' part of the key twins are kept under (twinsKey.ts): read off the
// state alone, changed by what changes the cards' index, by nothing else.
describe('cardsIndexKey', () => {
  const cards = (abc: string, name = 'a'): Record<string, Card> => ({
    a: { ...tuneCard('a', [file(abc)]), name },
    s: tuneCard('s', [file(TUNE('S'))], 'tuneset'),
    n: tuneCard('n', []),
  });

  it('is the same for the same cards, whatever object holds them', () => {
    expect(cardsIndexKey(cards(TUNE('A')))).toBe(cardsIndexKey(cards(TUNE('A'))));
  });

  it('changes with a version edited, a card renamed, a tune card or a score added', () => {
    const before = cardsIndexKey(cards(TUNE('A')));
    expect(cardsIndexKey(cards(TUNE('A2')))).not.toBe(before);
    expect(cardsIndexKey(cards(TUNE('A'), 'b'))).not.toBe(before);
    expect(cardsIndexKey({ ...cards(TUNE('A')), c: tuneCard('c', [link('https://x.org/c.abc')]) })).not.toBe(before);
    expect(cardsIndexKey({ ...cards(TUNE('A')), x: tuneCard('x', [externalFile('e1')]) })).not.toBe(before);
  });

  it('does not change with a card that is no tune, or a tune card without a score', () => {
    const before = cardsIndexKey(cards(TUNE('A')));
    expect(cardsIndexKey({ ...cards(TUNE('A')), t: tuneCard('t', [file(TUNE('T'))], 'tuneset'), m: tuneCard('m', []) })).toBe(before);
  });
});
