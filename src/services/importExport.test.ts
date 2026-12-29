import { describe, expect, it, vi } from 'vitest';
import { cardPackageBlob, cardDependencies, ownCopyOf, parseCardPackage, readCardPackage, deckScopeContent, placeDeckPackage, shapeAlreadyHere, packageKindOf, packageExtensions, looseCardsOf, cardListText, cardsTextReport, cardsCsv } from './importExport';
import { readZipBlob } from './zip';
import { isNote, noteText, noteFile } from './notes';
import type { AppState, Attachment, Card } from '../types';

// ── The gate an export cannot get past ──────────────────────────────────────
// A .cdc is a zip since 2026-11-15: the cards, and beside them the bytes of
// every attachment that lives outside the blob. What is pinned down: the
// cards given are never touched, a file that could not be fetched stops the
// export rather than travelling as an empty one, and the bytes come back
// inline on import, where the receiver's own rule decides where they go.

const held = vi.hoisted(() => new Map<string, Blob>());
vi.mock('./attachmentDb', () => ({
  getAttachmentBlob: (id: string) => Promise.resolve(held.get(id) ?? null),
  putAttachmentBlob: (id: string, blob: Blob) => { held.set(id, blob); return Promise.resolve(); },
  deleteAttachmentBlob: () => Promise.resolve(),
  heldAttachmentIds: () => Promise.resolve([...held.keys()]),
  condemnDriveFile: () => Promise.resolve(),
  condemnedFiles: () => Promise.resolve([]),
  forgetCondemned: () => Promise.resolve(),
}));

const externalised = (id: string, driveFileId?: string): Attachment =>
  ({ type: 'file', name: 'reel.mp3', mimeType: 'audio/mpeg', data: '',
    external: driveFileId ? { id, bytes: 3, driveFileId } : { id, bytes: 3 } }) as Attachment;

const card = (attachments: Attachment[]): Card =>
  ({ id: 'c1', guid: 'g1', name: 'Cooley', defaultImportance: 1, tags: [],
    content: { notes: '', attachments } }) as unknown as Card;

const never = () => Promise.resolve(false);

async function cardsJson(pkg: Blob): Promise<{ cards: Card[] }> {
  const items = await readZipBlob(pkg);
  return JSON.parse(await items.find(i => i.name === 'cards.json')!.text());
}

describe('cardPackageBlob', () => {
  it('carries the bytes beside the cards, without touching the cards it was given', async () => {
    held.set('e1', new Blob([new Uint8Array([1, 2, 3])]));
    const cards = [card([externalised('e1', 'd1')])];

    const pkg = await cardPackageBlob(cards, never);
    const items = await readZipBlob(pkg!);
    expect(items.map(i => i.name)).toEqual(['cards.json', 'attachments/e1']);
    expect(Array.from(new Uint8Array(await (await items[1]!.copy()).arrayBuffer()))).toEqual([1, 2, 3]);
    // The reference stays; the exporter's Drive file id does not travel.
    expect((await cardsJson(pkg!)).cards[0]!.content.attachments[0])
      .toEqual({ type: 'file', name: 'reel.mp3', mimeType: 'audio/mpeg', data: '', external: { id: 'e1', bytes: 3 } });

    // The running state keeps its empty `data` and its Drive id.
    expect(cards[0]!.content.attachments[0]).toEqual(externalised('e1', 'd1'));
  });

  it('produces nothing at all when the gate refuses', async () => {
    const cards = [card([externalised('e2')])];
    expect(await cardPackageBlob(cards, never)).toBe(null);
  });

  it('hands the gate what is missing, named and explained', async () => {
    const gate = vi.fn().mockResolvedValue(true);
    const cards = [card([externalised('e3')])];

    const pkg = await cardPackageBlob(cards, gate);
    expect(gate).toHaveBeenCalledWith([{ card: 'Cooley', name: 'reel.mp3', reason: 'not-uploaded' }]);
    // Accepted, so the package exists — with that attachment as it stands,
    // which is the honest rendering of "these bytes are somewhere else".
    expect((await cardsJson(pkg!)).cards[0]!.content.attachments[0]).toEqual(externalised('e3'));
  });

  it('never asks when there is nothing to ask about', async () => {
    const gate = vi.fn().mockResolvedValue(true);
    const pkg = await cardPackageBlob([card([{ type: 'file', name: 'x.abc', mimeType: 'text/plain', data: 'QUJD' } as Attachment])], gate);
    expect(gate).not.toHaveBeenCalled();
    expect(((await cardsJson(pkg!)).cards[0]!.content.attachments[0] as { data: string }).data).toBe('QUJD');
  });
});

describe('parseCardPackage', () => {
  it('puts archived bytes back inline, for the import to place by its own rule', async () => {
    held.set('e4', new Blob([new Uint8Array([1, 2, 3])]));
    const pkg = await cardPackageBlob([card([externalised('e4', 'd4')])], never);
    const [imported] = await parseCardPackage(new File([pkg!], 'x.cdc'));
    const att = imported!.content.attachments[0] as Attachment & { external?: unknown; data: string };
    expect(att.data).toBe('AQID');
    expect(att.external).toBeUndefined();
  });

  it('still reads a JSON package — exported before, or written by hand', async () => {
    const json = JSON.stringify({ schemaVersion: 9, cards: [card([{ type: 'file', name: 'x.abc', mimeType: 'text/plain', data: 'QUJD' } as Attachment])] });
    const [imported] = await parseCardPackage(new File([json], 'old.cdc'));
    expect(imported!.name).toBe('Cooley');
    expect((imported!.content.attachments[0] as { data: string }).data).toBe('QUJD');
  });

  it('makes the single text of notes the first note, « Notes.md » unfolded (2026-12-15)', async () => {
    const old = JSON.stringify({ schemaVersion: 12, cards: [{ id: 'c1', name: 'Old', content: { notes: 'Roll on the B', attachments: [
      { type: 'file', name: 'x.abc', mimeType: 'text/vnd.abc', data: 'QUJD' },
    ] } }] });
    const [a] = await parseCardPackage(new File([old], 'old.cdc'));
    const atts = a!.content.attachments;
    expect(atts.map(x => (x as { name: string }).name)).toEqual(['Notes.md', 'x.abc']);
    expect(isNote(atts[0]!) && noteText(atts[0]!)).toBe('Roll on the B');
    expect((atts[0] as { collapsed?: boolean }).collapsed).toBe(false);
    // Kept empty, for older bundles.
    expect(a!.content.notes).toBe('');
  });

  it('keeps a note\'s fold, and only a real one', async () => {
    const file = (collapsed: unknown) => ({ type: 'file', name: 'n.md', mimeType: 'text/markdown', data: 'QUJD', collapsed });
    const json = JSON.stringify({ schemaVersion: 13, cards: [{ id: 'c2', name: 'New', content: { notes: '', attachments: [file(false), file('yes')] } }] });
    const [b] = await parseCardPackage(new File([json], 'new.cdc'));
    expect(b!.content.attachments.map(x => (x as { collapsed?: boolean }).collapsed)).toEqual([false, undefined]);
  });

  it('keeps a version\'s transcription marks, and only well-formed ones', async () => {
    const good = { transcriptionId: 't1', x: 2, sum: 'abc' };
    const file = (transcribed: unknown) => ({ type: 'file', name: 'x.abc', mimeType: 'text/vnd.abc', data: 'QUJD', transcribed }) as unknown as Attachment;
    const json = JSON.stringify({ schemaVersion: 9, cards: [card([file([good, { x: 'no' }, 3]), file('nonsense')])] });
    const [imported] = await parseCardPackage(new File([json], 'marks.cdc'));
    const [a, b] = imported!.content.attachments as Array<{ transcribed?: unknown }>;
    expect(a!.transcribed).toEqual([good]);
    expect(b!.transcribed).toBeUndefined();
  });
});

// ── The cards a package's cards refer to (2026-11-28) ───────────────────────
// A set shared alone arrived as references to tunes the receiver did not have.
// Its tunes now travel beside it, as `dependencies`, for the import to offer.

const tune = (id: string, name: string, attachments: Attachment[] = []): Card =>
  ({ id, guid: `g-${id}`, name, type: 'tune', defaultImportance: 1, tags: [], content: { notes: '', attachments } }) as unknown as Card;
const set = (id: string, tunes: Card[]): Card =>
  ({ id, guid: `g-${id}`, name: tunes.map(t => t.name).join(' / '), type: 'tuneset', defaultImportance: 1, tags: [],
    tunes: tunes.map(t => ({ id: t.id, guid: t.guid, title: t.name })), content: { notes: '', attachments: [] } }) as unknown as Card;

describe('cardDependencies', () => {
  const a = tune('a', 'Cooley'), b = tune('b', 'The Banshee'), c = tune('c', 'Drowsy Maggie');
  const all = Object.fromEntries([a, b, c].map(x => [x.id, x]));

  it('names the tunes of a set, each once, and not those exported anyway', () => {
    const s1 = set('s1', [a, b]), s2 = set('s2', [b, c]);
    expect(cardDependencies([s1, s2], all).map(x => x.id).sort()).toEqual(['a', 'b', 'c']);
    expect(cardDependencies([s1, a], all).map(x => x.id)).toEqual(['b']);
  });

  it('finds a reference as the app does: by its external id when the id is not there', () => {
    const known = { ...a, externalId: 'thesession:1' } as Card;
    const s = set('s', [known]);
    s.tunes![0] = { ...s.tunes![0]!, id: 'gone', externalId: 'thesession:1' };
    expect(cardDependencies([s], { ...all, a: known }).map(x => x.id)).toEqual(['a']);
  });

  it('follows the whole graph: a card attached to a tune of the set, and on', () => {
    const withRef = tune('w', 'With a ref', [{ type: 'card', id: 'a', guid: 'g-a', title: 'Cooley' } as Attachment]);
    const s = set('s', [withRef]);
    expect(cardDependencies([s], { ...all, w: withRef }).map(x => x.id)).toEqual(['w', 'a']);
  });

  it('ends a cycle where a card is already known', () => {
    const x = tune('x', 'X', [{ type: 'card', id: 'y', guid: 'g-y', title: 'Y' } as Attachment]);
    const y = tune('y', 'Y', [{ type: 'card', id: 'x', guid: 'g-x', title: 'X' } as Attachment]);
    expect(cardDependencies([set('s', [x])], { x, y }).map(c => c.id)).toEqual(['x', 'y']);
  });

  it('has nothing to send for a reference it cannot find', () => {
    expect(cardDependencies([set('s', [tune('x', 'Elsewhere')])], all)).toEqual([]);
  });
});

describe('a package with its dependencies', () => {
  it('travels beside the cards and comes back apart from them', async () => {
    const a = tune('a', 'Cooley'), b = tune('b', 'The Banshee');
    const s = set('s', [a, b]);
    const pkg = await cardPackageBlob([s], never, { a, b, s });
    const parts = await readCardPackage(new File([pkg!], 'x.cdc'));
    expect(parts.cards.map(c => c.id)).toEqual(['s']);
    expect(parts.dependencies.map(c => c.id)).toEqual(['a', 'b']);
    // A reader that only wants the cards gets the cards, as before.
    expect((await parseCardPackage(new File([pkg!], 'x.cdc'))).map(c => c.id)).toEqual(['s']);
  });

  it('writes no field at all when there is nothing to send', async () => {
    const pkg = await cardPackageBlob([tune('a', 'Cooley')], never, {});
    expect('dependencies' in (await cardsJson(pkg!))).toBe(false);
  });

  it('carries the dependencies’ files too', async () => {
    held.set('e9', new Blob([new Uint8Array([4, 5])]));
    const a = tune('a', 'Cooley', [externalised('e9', 'd9')]);
    const pkg = await cardPackageBlob([set('s', [a])], never, { a });
    const parts = await readCardPackage(new File([pkg!], 'x.cdc'));
    expect((parts.dependencies[0]!.content.attachments[0] as { data: string }).data).toBe('BAU=');
  });
});

describe('ownCopyOf', () => {
  const mk = (id: string, externalId?: string): Card =>
    ({ id, name: id, defaultImportance: 1, tags: [], ...(externalId ? { externalId } : {}),
      content: { notes: '', attachments: [] } }) as Card;

  it('finds the card by id first, even when its external id differs', () => {
    // The hole closed on 2026-12-15: asked by external id alone, this card
    // was "not here", and the import wrote the incoming one over it.
    const mine = mk('c1');
    expect(ownCopyOf(mk('c1', 'thesession:1'), { c1: mine })).toBe(mine);
  });

  it('falls back on the external id for a card received under another id', () => {
    const mine = mk('local', 'thesession:1');
    expect(ownCopyOf(mk('theirs', 'thesession:1'), { local: mine })).toBe(mine);
  });

  it('finds nothing for a new card', () => {
    expect(ownCopyOf(mk('new', 'thesession:2'), { c1: mk('c1', 'thesession:1') })).toBeNull();
  });
});

// ── Decks and folders in a package (2026-12-18) ──────────────────────────────

describe('a package of decks and folders', () => {
  const c = (id: string, name: string, extra: Partial<Card> = {}): Card =>
    ({ id, name, defaultImportance: 1, tags: [], content: { notes: '', attachments: [] }, ...extra }) as unknown as Card;
  const noteAtt = (text: string): Attachment =>
    ({ type: 'file', name: 'Note.md', mimeType: 'text/markdown', data: btoa(text), collapsed: false }) as Attachment;
  /** Folder F (a note) → sub-folder G → deck d2; F → deck d1 (two cards, an
   *  importance, a star). A deck d3 outside. */
  const library = () => ({
    cards: { a: c('a', 'Cooley'), b: c('b', 'Banshee'), z: c('z', 'Elsewhere') },
    decks: {
      d1: { id: 'd1', name: 'Reels', entries: [{ cardId: 'b', importance: 3 }, { cardId: 'a' }, { cardId: 'gone' }], favorite: true },
      d2: { id: 'd2', name: 'Jigs', entries: [{ cardId: 'a' }], attachments: [noteAtt('jig notes')] },
      d3: { id: 'd3', name: 'Other', entries: [{ cardId: 'z' }] },
    },
    folders: {
      F: { id: 'F', name: 'Session', folderIds: ['G'], deckIds: ['d1'], attachments: [noteAtt('folder notes')] },
      G: { id: 'G', name: 'Summer', folderIds: [], deckIds: ['d2'] },
    },
  });

  it('takes a folder with everything under it, and the cards once, in order', () => {
    const got = deckScopeContent(library() as unknown as AppState, { deckIds: [], folderIds: ['F'] });
    expect(got.folders.map(f => [f.id, f.name, f.parentId])).toEqual([['F', 'Session', null], ['G', 'Summer', 'F']]);
    expect(got.decks.map(d => [d.id, d.folderId])).toEqual([['d2', 'G'], ['d1', 'F']]);
    expect(got.cards.map(x => x.id)).toEqual(['a', 'b']);
    // A deleted card's entry does not travel, nor does the star.
    expect(got.decks.find(d => d.id === 'd1')).toEqual({ id: 'd1', name: 'Reels', folderId: 'F', entries: [{ cardId: 'b', importance: 3 }, { cardId: 'a' }] });
  });

  it('travels in the .cdc and comes back as written', async () => {
    const lib = library();
    const content = deckScopeContent(lib as unknown as AppState, { deckIds: [], folderIds: ['F'] });
    const pkg = await cardPackageBlob(content.cards, never, lib.cards, content);
    const parts = await readCardPackage(new File([pkg!], 'f.cdc'));
    expect(parts.cards.map(x => x.id)).toEqual(['a', 'b']);
    expect(parts.folders.map(f => [f.id, f.parentId])).toEqual([['F', null], ['G', 'F']]);
    expect(parts.decks.find(d => d.id === 'd1')?.entries).toEqual([{ cardId: 'b', importance: 3 }, { cardId: 'a' }]);
    expect(noteText(parts.folders[0]!.attachments![0]! as never)).toBe('folder notes');
    expect(noteText(parts.decks.find(d => d.id === 'd2')!.attachments![0]! as never)).toBe('jig notes');
  });

  it('is laid as new decks and folders at the top, the cards found or added (ids not Cadence\'s: new ones)', () => {
    const lib = library();
    const content = deckScopeContent(lib as unknown as AppState, { deckIds: [], folderIds: ['F'] });
    // The receiver has Cooley already (same id), not Banshee.
    const s = { cards: { a: c('a', 'Cooley mine') }, decks: {}, folders: {}, rootDeckIds: [], rootFolderIds: [] } as unknown as AppState;
    const placed = placeDeckPackage(s, structuredClone(content));
    expect(placed).toMatchObject({ decks: 2, folders: 2, added: 1, known: 1 });
    expect(placed.deckIds.every(id => !!s.decks[id])).toBe(true);
    expect(placed.folderIds.every(id => !!s.folders[id])).toBe(true);
    expect(s.cards['a']!.name).toBe('Cooley mine');
    expect(s.cards['b']!.name).toBe('Banshee');
    expect(s.rootFolderIds).toHaveLength(1);
    const top = s.folders[s.rootFolderIds[0]!]!;
    expect(top.id).not.toBe('F');
    expect(top.name).toBe('Session');
    expect(noteText(top.attachments![0]! as never)).toBe('folder notes');
    const reels = s.decks[top.deckIds[0]!]!;
    expect(reels.name).toBe('Reels');
    expect(reels.favorite).toBeUndefined();
    expect(reels.entries).toEqual([{ cardId: 'b', importance: 3 }, { cardId: 'a' }]);
    const summer = s.folders[top.folderIds[0]!]!;
    expect(summer.name).toBe('Summer');
    expect(s.decks[summer.deckIds[0]!]!.name).toBe('Jigs');
    expect(s.rootDeckIds).toEqual([]);
  });

  it('names the card this library has under another id (same external id)', () => {
    const s = { cards: { mine: c('mine', 'Cooley', { externalId: 'thesession:1' }) }, decks: {}, folders: {}, rootDeckIds: [], rootFolderIds: [] } as unknown as AppState;
    placeDeckPackage(s, {
      cards: [c('theirs', 'Cooley', { externalId: 'thesession:1' })],
      decks: [{ id: 'd', name: 'D', folderId: null, entries: [{ cardId: 'theirs' }] }],
      folders: [],
    });
    expect(Object.keys(s.cards)).toEqual(['mine']);
    expect(s.decks[s.rootDeckIds[0]!]!.entries).toEqual([{ cardId: 'mine' }]);
  });

  it('reads a hand-written package: a deck\'s placeholder cards and its text notes', async () => {
    const text = JSON.stringify({
      cards: [{ id: -1, name: 'Tune one' }],
      decks: [{ id: 'x', name: 'Mine', entries: [{ cardId: -1, importance: 'high' }], notes: 'Play slowly' }],
      folders: [{ id: 'f', name: 'Loop', parentId: 'f' }],
    });
    const parts = await readCardPackage(new File([text], 'h.cdc'));
    const id = parts.cards[0]!.id;
    expect(id).not.toBe('-1');
    expect(parts.decks[0]!.entries).toEqual([{ cardId: id }]);
    expect(parts.decks[0]!.attachments?.filter(isNote).map(a => noteText(a as never))).toEqual(['Play slowly']);
    // A folder naming itself as its parent goes at the top, never inside itself.
    const s = { cards: {}, decks: {}, folders: {}, rootDeckIds: [], rootFolderIds: [] } as unknown as AppState;
    placeDeckPackage(s, parts);
    expect(s.rootFolderIds).toHaveLength(1);
    expect(s.folders[s.rootFolderIds[0]!]!.folderIds).toEqual([]);
  });

  it('keeps the tree of a package whose folders and decks have numbers for ids', async () => {
    const text = JSON.stringify({
      cards: [{ id: -1, name: 'Tune one' }],
      folders: [{ id: -10, name: 'Top' }, { id: -11, name: 'Inner', parentId: -10 }],
      decks: [{ id: -20, name: 'Deck', folderId: -11, entries: [{ cardId: -1 }] }],
    });
    const parts = await readCardPackage(new File([text], 'n.cdc'));
    const s = { cards: {}, decks: {}, folders: {}, rootDeckIds: [], rootFolderIds: [] } as unknown as AppState;
    placeDeckPackage(s, parts);
    expect(s.rootFolderIds).toHaveLength(1);
    const top = s.folders[s.rootFolderIds[0]!]!;
    const inner = s.folders[top.folderIds[0]!]!;
    expect(inner.name).toBe('Inner');
    expect(s.decks[inner.deckIds[0]!]!.name).toBe('Deck');
    expect(s.rootDeckIds).toEqual([]);
  });

  describe('cards whose ids were written by hand', () => {
    const read = (data: unknown, here?: Record<string, Card>) => readCardPackage(new File([JSON.stringify(data)], 'x.cdd'), here);
    const empty = () => ({ cards: {}, decks: {}, folders: {}, rootDeckIds: [], rootFolderIds: [] }) as unknown as AppState;

    it('keeps the cards of a deck that numbers them', async () => {
      const s = empty();
      placeDeckPackage(s, await read({
        cards: [{ id: 1, name: 'Hello' }, { id: 2, name: 'Goodbye' }, { id: 3, name: 'Both', type: 'tuneset', tunes: [{ id: 1, title: 'Hello' }, { id: 9, title: 'Away' }] }],
        dependencies: [{ id: 9, name: 'Away' }],
        decks: [{ id: 'd', name: 'D', entries: [{ cardId: 1 }, { cardId: 2 }] }],
      }));
      expect(s.decks[s.rootDeckIds[0]!]!.entries.map(e => s.cards[e.cardId]?.name)).toEqual(['Hello', 'Goodbye']);
      expect(Object.values(s.cards).find(x => x.name === 'Both')!.tunes!.map(r => r.id)).toEqual(['1', '9']);
    });

    it('does not take another file\'s « 1 » for the one here', async () => {
      const s = empty();
      placeDeckPackage(s, await read({ cards: [{ id: '1', name: 'Hello' }] }, s.cards));
      const parts = await read({
        cards: [{ id: '1', name: 'Goodbye' }], dependencies: [{ id: '5', name: 'Mention', content: { attachments: [{ type: 'card', id: '1', title: 'Goodbye' }] } }],
        decks: [{ id: 'd', name: 'D', entries: [{ cardId: '1' }] }],
      }, s.cards);
      placeDeckPackage(s, parts);
      expect(Object.values(s.cards).map(x => x.name).sort()).toEqual(['Goodbye', 'Hello']);
      expect(s.cards[s.decks[s.rootDeckIds[0]!]!.entries[0]!.cardId]!.name).toBe('Goodbye');
      expect(parts.dependencies[0]!.content.attachments[0]).toMatchObject({ id: parts.cards[0]!.id });
    });

    it('finds them again when the same file comes back, by their name or their source', async () => {
      const here = { 1: c('1', 'Hello'), 2: c('2', 'Renamed', { externalId: 'thesession:7' }) };
      const parts = await read({ cards: [{ id: '1', name: 'Hello' }, { id: '2', name: 'Banshee', externalId: 'thesession:7' }] }, here);
      expect(parts.cards.map(x => x.id)).toEqual(['1', '2']);
      // Cadence's own ids are never in doubt, whatever the card is called now.
      const own = '00000000-0000-4000-8000-000000000001';
      expect((await read({ cards: [{ id: own, name: 'Old name' }] }, { [own]: c(own, 'New name') })).cards[0]!.id).toBe(own);
    });

    it('reads a tag written as a number, and drops what is not an attachment', async () => {
      for (const schemaVersion of [undefined, 9, 13]) {
        const [card] = (await read({ schemaVersion, cards: [{ name: 'X', externalId: 'thesession:1', tags: [2024, 'reel', null, {}], content: { attachments: ['x', 3, null] } }] })).cards;
        expect(card!.tags).toContain('2024');
        expect(card!.tags.every(x => typeof x === 'string')).toBe(true);
        expect(card!.content.attachments).toEqual([]);
      }
    });
  });

  // Ids as Cadence writes them: kept on import, so a deck or folder already
  // here is found (2026-12-18, the user: as a card is).
  const U = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const uuidLibrary = () => ({
    cards: { a: c('a', 'Cooley'), b: c('b', 'Banshee') },
    decks: { [U(1)]: { id: U(1), name: 'Reels', entries: [{ cardId: 'b', importance: 3 }, { cardId: 'a' }] } },
    folders: { [U(2)]: { id: U(2), name: 'Session', folderIds: [], deckIds: [U(1)] } },
  });
  const receiver = (extra: Partial<AppState> = {}) =>
    ({ cards: {}, decks: {}, folders: {}, rootDeckIds: [], rootFolderIds: [], ...extra }) as unknown as AppState;

  it('keeps Cadence\'s ids, and lays the package in the folder asked for', () => {
    const content = deckScopeContent(uuidLibrary() as unknown as AppState, { deckIds: [], folderIds: [U(2)] });
    const s = receiver({ folders: { here: { id: 'here', name: 'Here', folderIds: [], deckIds: [] } } } as never);
    const placed = placeDeckPackage(s, structuredClone(content), 'here');
    expect(placed).toMatchObject({ decks: 1, folders: 1, present: 0, deckIds: [U(1)], folderIds: [U(2)] });
    expect(s.folders['here']!.folderIds).toEqual([U(2)]);
    expect(s.folders[U(2)]!.deckIds).toEqual([U(1)]);
    expect(s.rootFolderIds).toEqual([]);
    // A folder that is gone by then: the top.
    const t2 = receiver();
    placeDeckPackage(t2, structuredClone(content), 'gone');
    expect(t2.rootFolderIds).toEqual([U(2)]);
  });

  it('finds a deck and a folder already here and leaves them as they are, adding only the cards the deck lacks', () => {
    const lib = uuidLibrary();
    const content = deckScopeContent(lib as unknown as AppState, { deckIds: [], folderIds: [U(2)] });
    // Here, the deck renamed, moved to the top, one card taken out and
    // another put in; the folder renamed.
    const s = receiver({
      cards: { a: c('a', 'Cooley'), b: c('b', 'Banshee'), y: c('y', 'Mine') },
      decks: { [U(1)]: { id: U(1), name: 'My reels', entries: [{ cardId: 'y' }, { cardId: 'a', importance: 2 }] } },
      folders: { [U(2)]: { id: U(2), name: 'My session', folderIds: [], deckIds: [] } },
      rootDeckIds: [U(1)], rootFolderIds: [U(2)],
    } as never);
    const placed = placeDeckPackage(s, structuredClone(content), null);
    expect(placed).toMatchObject({ decks: 0, folders: 0, present: 2, added: 0, known: 2 });
    expect(s.decks[U(1)]).toEqual({ id: U(1), name: 'My reels', entries: [{ cardId: 'y' }, { cardId: 'a', importance: 2 }, { cardId: 'b', importance: 3 }] });
    expect(s.folders[U(2)]).toEqual({ id: U(2), name: 'My session', folderIds: [], deckIds: [] });
    expect(s.rootDeckIds).toEqual([U(1)]);
    expect(s.rootFolderIds).toEqual([U(2)]);
    // Twice: nothing more.
    const before = structuredClone(s);
    placeDeckPackage(s, structuredClone(content), null);
    expect(s).toEqual(before);
  });

  it('Home: every folder and deck of the top, several roots, laid where the import is made', () => {
    const lib = {
      cards: { a: c('a', 'Cooley'), b: c('b', 'Banshee'), l: c('l', 'Loose') },
      decks: {
        [U(1)]: { id: U(1), name: 'Reels', entries: [{ cardId: 'a' }] },
        [U(3)]: { id: U(3), name: 'Top deck', entries: [{ cardId: 'b' }] },
      },
      folders: {
        [U(2)]: { id: U(2), name: 'Session', folderIds: [], deckIds: [U(1)] },
        [U(4)]: { id: U(4), name: 'Empty', folderIds: [], deckIds: [] },
      },
      rootFolderIds: [U(2), U(4)], rootDeckIds: [U(3)],
    } as unknown as AppState;
    const content = deckScopeContent(lib, { deckIds: lib.rootDeckIds, folderIds: lib.rootFolderIds });
    expect(packageKindOf(content)).toBe('folder');
    expect(content.cards.map(x => x.id).sort()).toEqual(['a', 'b']);
    // The card in no deck, ticked: it travels loose, for the import to ask where it goes.
    expect(looseCardsOf({ cards: [...content.cards, lib.cards['l']!], decks: content.decks }).map(x => x.id)).toEqual(['l']);

    const s = receiver({ folders: { here: { id: 'here', name: 'Here', folderIds: [], deckIds: [] } } } as never);
    placeDeckPackage(s, structuredClone(content), 'here');
    expect(s.folders['here']).toMatchObject({ folderIds: [U(2), U(4)], deckIds: [U(3)] });
    expect(s.folders[U(2)]!.deckIds).toEqual([U(1)]);
    expect(s.rootFolderIds).toEqual([]);
    expect(s.rootDeckIds).toEqual([]);

    const top = receiver();
    placeDeckPackage(top, structuredClone(content), null);
    expect(top.rootFolderIds).toEqual([U(2), U(4)]);
    expect(top.rootDeckIds).toEqual([U(3)]);
  });

  it('puts what is new under a folder already here inside it', () => {
    const content = deckScopeContent(uuidLibrary() as unknown as AppState, { deckIds: [], folderIds: [U(2)] });
    const s = receiver({ folders: { [U(2)]: { id: U(2), name: 'Session', folderIds: [], deckIds: [] } }, rootFolderIds: [U(2)] } as never);
    placeDeckPackage(s, structuredClone(content), null);
    expect(s.folders[U(2)]!.deckIds).toEqual([U(1)]);
    expect(s.rootDeckIds).toEqual([]);
  });

  it('a found deck keeps its own notes; a new deck under a found folder goes in it, not in the folder asked for', () => {
    const note = noteAtt('mine');
    const s = receiver({
      cards: { a: c('a', 'Cooley') },
      decks: { [U(1)]: { id: U(1), name: 'Reels', entries: [], attachments: [note] } },
      folders: { [U(2)]: { id: U(2), name: 'Session', folderIds: [], deckIds: [] }, here: { id: 'here', name: 'Here', folderIds: [], deckIds: [] } },
      rootFolderIds: [U(2), 'here'], rootDeckIds: [U(1)],
    } as never);
    const parts = {
      cards: [c('a', 'Cooley')],
      decks: [
        { id: U(1), name: 'Reels', folderId: null, entries: [{ cardId: 'a' }], attachments: [noteAtt('theirs')] },
        { id: U(3), name: 'Jigs', folderId: U(2), entries: [{ cardId: 'a' }] },
      ],
      folders: [{ id: U(2), name: 'Session', parentId: null }],
    };
    expect(shapeAlreadyHere(s, parts)).toEqual({ decks: new Set([U(1)]), folders: new Set([U(2)]) });
    const placed = placeDeckPackage(s, parts, 'here');
    expect(placed).toMatchObject({ decks: 1, folders: 0, present: 2 });
    expect(s.decks[U(1)]!.attachments).toEqual([note]);
    expect(s.decks[U(1)]!.entries).toEqual([{ cardId: 'a' }]);
    expect(s.folders[U(2)]!.deckIds).toEqual([U(3)]);
    expect(s.folders['here']!.deckIds).toEqual([]);
    expect(s.rootDeckIds).toEqual([U(1)]);
  });

  it('a deck named twice in a package is made once and not counted found', () => {
    const s = receiver({ cards: { a: c('a', 'A'), b: c('b', 'B') } } as never);
    const placed = placeDeckPackage(s, {
      cards: [c('a', 'A'), c('b', 'B')],
      decks: [{ id: U(7), name: 'D', folderId: null, entries: [{ cardId: 'a' }] }, { id: U(7), name: 'D', folderId: null, entries: [{ cardId: 'b' }] }],
      folders: [],
    });
    expect(placed).toMatchObject({ decks: 1, present: 0 });
    expect(s.rootDeckIds).toEqual([U(7)]);
    expect(s.decks[U(7)]!.entries).toEqual([{ cardId: 'a' }, { cardId: 'b' }]);
  });

  it('never takes a deck for a folder, nor a folder for a deck', () => {
    const content = deckScopeContent(uuidLibrary() as unknown as AppState, { deckIds: [U(1)], folderIds: [] });
    const s = receiver({ folders: { [U(1)]: { id: U(1), name: 'A folder', folderIds: [], deckIds: [] } }, rootFolderIds: [U(1)] } as never);
    const placed = placeDeckPackage(s, structuredClone(content), null);
    expect(placed.decks).toBe(1);
    expect(placed.deckIds[0]).not.toBe(U(1));
    expect(s.folders[U(1)]!.name).toBe('A folder');
  });

  it('says which cards no deck of the package names', () => {
    const s = receiver({ cards: { k: c('k', 'Known', { externalId: 'thesession:9' }) } } as never);
    const placed = placeDeckPackage(s, {
      cards: [c('a', 'In a deck'), c('b', 'Loose'), c('k2', 'Known', { externalId: 'thesession:9' })],
      decks: [{ id: U(5), name: 'D', folderId: null, entries: [{ cardId: 'a' }] }],
      folders: [],
    });
    expect(placed.loose).toEqual(['b', 'k']);
    expect(s.cards['b']).toBeDefined();
  });

  it('a package of cards alone has no decks: read as it always was', async () => {
    const pkg = await cardPackageBlob([c('a', 'Cooley')], never);
    const parts = await readCardPackage(new File([pkg!], 'a.cdc'));
    expect(parts.decks).toEqual([]);
    expect(parts.folders).toEqual([]);
    expect((await readZipBlob(pkg!)).length).toBe(1);
  });

  // Three kinds (2026-12-18, the user): read from the content, whatever the
  // file is called — a share key has no extension.
  it('tells cards, a deck and a folder apart by what they carry', async () => {
    const lib = uuidLibrary() as unknown as AppState;
    const deck = deckScopeContent(lib, { deckIds: [U(1)], folderIds: [] });
    const folder = deckScopeContent(lib, { deckIds: [], folderIds: [U(2)] });
    expect(packageKindOf({ decks: [], folders: [] })).toBe('cards');
    expect(packageKindOf(deck)).toBe('deck');
    expect(packageKindOf(folder)).toBe('folder');
    const pkg = await cardPackageBlob(folder.cards, never, undefined, folder);
    // Read under any of the three names; the kind is the content's.
    for (const name of ['f.cdf', 'f.cdd', 'f.cdc', 'F.CDF', 'F.CDD', 'F.CDC']) expect(packageKindOf(await readCardPackage(new File([pkg!], name)))).toBe('folder');
    await expect(readCardPackage(new File([pkg!], 'f.zip'))).rejects.toThrow();
    expect(packageExtensions(['deck', 'folder'])).toBe('.cdd,.cdf');
  });

  it('never moves a deck found elsewhere, and says the folder made for it is left empty', () => {
    const content = deckScopeContent(uuidLibrary() as unknown as AppState, { deckIds: [], folderIds: [U(2)] });
    // Here, the deck alone, at the top; not the folder.
    const s = receiver({
      cards: { a: c('a', 'Cooley'), b: c('b', 'Banshee') },
      decks: { [U(1)]: { id: U(1), name: 'Reels', entries: [{ cardId: 'b' }, { cardId: 'a' }] } },
      rootDeckIds: [U(1)],
    } as never);
    const placed = placeDeckPackage(s, structuredClone(content), null);
    expect(placed).toMatchObject({ folders: 1, decks: 0, present: 1, emptied: 1 });
    expect(s.rootDeckIds).toEqual([U(1)]);
    expect(s.folders[U(2)]!.deckIds).toEqual([]);
    // A folder empty in the package too is not "left empty".
    const t2 = receiver();
    expect(placeDeckPackage(t2, { cards: [], decks: [], folders: [{ id: U(9), name: 'Empty', parentId: null }] }).emptied).toBe(0);
  });
});

// ── A deck's list for people who do not run Cadence (2026-12-22) ─────────────

describe('the read-only text exports', () => {
  const tune = (id: string, name: string, tags: string[]): Card =>
    ({ id, name, defaultImportance: 1, type: 'tune', tags, content: { notes: '', attachments: [] } }) as unknown as Card;
  const cooley = tune('c1', "Cooley's", ['type::reel', 'key::Eminor']);
  const kesh = tune('c2', 'The Kesh', ['type::jig']);
  const mine = tune('c3', 'My own tune', ['practise']);
  const set = {
    ...tune('s1', 'Tuesday set', ['type::jig']), type: 'tuneset',
    tunes: [{ id: 'c2', title: 'The Kesh' }, { id: 'gone', title: "Morrison's", repeat: 2 }],
  } as Card;
  const all = { c1: cooley, c2: kesh, c3: mine, s1: set };

  it('lists a deck in its order, names only, a set with its tunes under it', () => {
    // The type and key tags are left alone: a card's tags are its owner's.
    expect(cardListText([cooley, set, mine], all, 'Session du mardi').split('\r\n')).toEqual([
      'Session du mardi',
      '',
      "- Cooley's",
      '- Tuesday set',
      '    The Kesh',
      // Not in the library: the set's own snapshot of the title.
      "    Morrison's ×2",
      '- My own tune',
    ]);
  });

  it('heads a library selection as the report does', () => {
    const lines = cardListText([kesh], all).split('\r\n');
    expect(lines[0]).toMatch(/^Cadence — cards export — \d{4}-\d{2}-\d{2}$/);
    expect(lines.slice(1)).toEqual(['', '- The Kesh']);
  });

  it("opens a deck's CSV and report on the same facts, headed as an analysis's", () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 11, 22, 12));
    try {
      const user = { decks: {}, cardWorks: {}, currentProfileId: 'p' } as unknown as AppState;
      const deck = { name: 'Session', attachments: [noteFile('Tuesdays, 9 pm\nBring the D whistle', 'Notes', false)] };
      expect(cardsCsv([kesh], user, deck).split('\r\n')).toEqual([
        'Deck,Session',
        'Exported,2026-12-22',
        'Cards,1',
        'Notes,"Tuesdays, 9 pm\\nBring the D whistle"',
        '',
        'Name,Aliases,Link,Type,Tags,Decks,Importance per deck,Tunes,Notes',
        'The Kesh,,,tune,type::jig,,,,',
      ]);
      expect(cardsTextReport([kesh], user, deck).split('\r\n').slice(0, 7)).toEqual([
        'Session',
        'Exported: 2026-12-22',
        'Cards:    1',
        'Notes:    Tuesdays, 9 pm',
        '          Bring the D whistle',
        '',
        '─'.repeat(60),
      ]);
      // A deck without notes: no Notes line.
      expect(cardsCsv([], user, { name: 'Session' }).split('\r\n').slice(0, 4)).toEqual(['Deck,Session', 'Exported,2026-12-22', 'Cards,0', '']);
      // The library's selection: the report's name, the same facts; the CSV the table alone.
      expect(cardsTextReport([], user).split('\r\n')).toEqual(['Cadence — cards export', 'Exported: 2026-12-22', 'Cards:    0']);
      expect(cardsCsv([], user).split('\r\n')[0]).toBe('Name,Aliases,Link,Type,Tags,Decks,Importance per deck,Tunes,Notes');
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives an imported card's page in the CSV and the report, never in the short list", () => {
    const user = { decks: {}, cardWorks: {}, currentProfileId: 'p' } as unknown as AppState;
    const imported = { ...cooley, externalId: 'thesession:1' } as Card;
    const fromIti = { ...kesh, externalId: 'irishtuneinfo:1022' } as Card;
    const setOf = { ...set, externalId: 'thesession-set:12-345' } as Card;
    const rows = cardsCsv([imported, fromIti, setOf, mine], user).split('\r\n');
    expect(rows.slice(1).map(r => r.split(',')[2])).toEqual([
      'https://thesession.org/tunes/1',
      'https://www.irishtune.info/tune/1022/',
      'https://thesession.org/members/12/sets/345',
      // Made by hand: an empty cell.
      '',
    ]);
    const report = cardsTextReport([imported, mine], user).split('\r\n');
    expect(report).toContain('  Link:     https://thesession.org/tunes/1');
    expect(report.filter(l => l.includes('Link:'))).toHaveLength(1);
    // The short list stays names only (2026-12-23, the user).
    expect(cardListText([imported], { ...all, c1: imported })).not.toContain('thesession.org');
  });

  it('keeps no review history in the report', () => {
    const user = {
      decks: { d1: { id: 'd1', name: 'Session', entries: [{ cardId: 'c1' }] } },
      cardWorks: { 'p:c1': { history: [{ ts: Date.UTC(2026, 10, 3), rating: 'good' }] } },
      currentProfileId: 'p',
    } as unknown as AppState;
    const report = cardsTextReport([cooley], user, { name: 'Session' });
    expect(report.split('\r\n')[0]).toBe('Session');
    expect(report).toContain('Decks:    Session');
    expect(report).not.toMatch(/Reviews|good|2026-11-03/);
  });
});
