import { describe, expect, it, vi } from 'vitest';
import { cardPackageBlob, cardDependencies, ownCopyOf, parseCardPackage, readCardPackage } from './importExport';
import { readZipBlob } from './zip';
import { isNote, noteText } from './notes';
import type { Attachment, Card } from '../types';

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
