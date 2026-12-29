import type { AppState, Attachment, Card, DeckEntry } from '../types';
import { toDateStr, csvField, generateId, externalSourceLink } from '../utils';
import { arrayBufferToBase64, downloadTextFile, downloadCadenceFile } from './fileTransfer';
import { SCHEMA_VERSION, stampTuneType, settleImportTags } from './migration';
import { NewerVersionError } from './updateRequired';
import { migrateClipTags } from './attachmentNames';
import { settleTagTexts } from './tagGroups';
import { migrateAudioMimeTypes } from './audioSniff';
import { cardAliases } from './aliasService';
import { resolveCardRef } from './cardRefService';
import { externalAttachmentBlobs, type ExportGate } from './attachmentStore';
import { cardLists, type AttachmentList } from './attachmentOwners';
import { sanitizeAudioPresets } from './audioPresets';
import { buildZipBlob, readZipBlob, isZipBlob, type ZipBlobEntry } from './zip';
import { buildBackup, backupFileName } from './fullBackup';
import { isNote, noteText, takeTextNotes } from './notes';
import { isTuneset } from './cardTypeService';
import { BadFileError } from './badFile';

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Backup — all user data except id (id is device-local) and the recordings:
 *  the small one of the two backup choices (fullBackup.ts, where the format
 *  lives — a zip since 2026-11-15).
 *
 *  Serialised compact, not indented (2026-09-10). Two-space indentation was
 *  measured at x2.04 on a realistic library — it doubled every backup, every
 *  snapshot and every shared card package for the benefit of a file nobody
 *  opens in a text editor. Anyone who does can run it through a prettifier. */
export async function exportBackup(user: AppState, gate: ExportGate): Promise<boolean> {
  const zip = await buildBackup(user, gate, false);
  if (!zip) return false;
  downloadCadenceFile(zip, `${backupFileName('backup', new Date())}.cdb`);
  // Launched, not finished: a browser never says when a download is done —
  // which is why the AI assistant asks the user to confirm it themselves.
  return true;
}

/** Same format as exportBackup, for a stored safety-net snapshot: restoring
 *  one goes through the ordinary Settings → Backup → Import path, so no
 *  second restore machinery exists to drift out of sync with the first. */
export async function exportSnapshotBackup(state: AppState, ts: number, gate: ExportGate): Promise<void> {
  const zip = await buildBackup(state, gate, false);
  if (zip) downloadCadenceFile(zip, `${backupFileName('snapshot', new Date(ts))}.cdb`);
}

// ── Card packages (.cdc) ─────────────────────────────────────────────────────
// A zip since 2026-11-15 (zip.ts, STORE): `cards.json`, and beside it
// `attachments/<external id>` for every externalised attachment — the layout
// of a backup (fullBackup.ts). Until then the bytes were put back INTO the
// JSON as base64: a third larger, and one string the size of everything.
//
// The cards written keep `external`, minus `driveFileId` for those whose bytes
// are in the archive: that id names a file in the exporter's Drive. An
// attachment the gate let through unresolved travels AS IT IS, `driveFileId`
// included — for anyone else it degrades to "no longer on Drive", which is
// true, where dropping the id would promise "not sent yet", a wait that never
// ends.
//
// JSON stays a .cdc too, and is read for good: it is what a person or an AI
// writes by hand (parseCardPackageFromText), and what was exported before.

const CDC_DATA_ENTRY = 'cards.json';
const CDC_ATTACH_DIR = 'attachments/';

// ── The cards a package's cards refer to (2026-11-28) ────────────────────────
// A set exported alone arrived as a list of references to tunes the receiver
// did not have (a tester sharing his sets). So the cards the exported ones
// refer to — a set's tunes, a card attached to a card — travel with them, in
// `dependencies` beside `cards`: the receiver is offered them in a second step,
// to a deck of their own (the user's design). The whole graph: what the
// exported cards name, what those name in turn, and so on (the user, same day:
// one level left a tune's own links dangling). A reader from before this
// ignores the field, and imports the cards as it always did.

/** Every card `cards` lead to through their references, however far, that is
 *  not among them — each once, found as the app finds a reference
 *  (resolveCardRef). A cycle (two cards naming each other) ends where a card
 *  is already known. */
export function cardDependencies(cards: Card[], all: Record<string, Card>): Card[] {
  const seen = new Set(cards.map(c => c.id));
  const found: Card[] = [];
  const queue = [...cards];
  for (let card = queue.shift(); card; card = queue.shift()) {
    const refs = [...(card.tunes ?? []), ...(card.content?.attachments ?? []).filter(a => a.type === 'card')];
    for (const ref of refs) {
      const target = resolveCardRef(ref, all);
      if (!target || seen.has(target.id)) continue;
      seen.add(target.id);
      found.push(target);
      queue.push(target);
    }
  }
  return found;
}

// ── Decks and folders in a package (2026-12-18) ───────────────────────────────
// A deck, or a folder with everything under it, exported with its cards: the
// cards as ever in `cards`, and beside them `decks` and `folders` — the
// repertoire's own shape: names, the order of the cards and each one's
// importance in the deck, the decks' and folders' « Pièces jointes ». Never
// what is the user's alone: a deck's star, the reviews. A folder or a deck
// names its parent among the package's folders, null for the top: the package
// is a tree of its own, laid wherever it is imported.
//
// A reader from before this ignores both fields and imports the cards as it
// always did. Imported, a deck or folder this library already has is found by
// its id and left as it is, as a card is (placeDeckPackage): merging two
// versions of one is for later (the fusion of the shared-decks work).

// ── Three kinds, three extensions (2026-12-18, the user) ─────────────────────
// Cards alone (.cdc), a deck (.cdd), a folder (.cdf): one format, the file's
// extension saying which so that a person can tell them apart, and so that
// each goes where it can be put — cards where cards go (the library, a deck),
// a deck or a folder where decks and folders go (Home, a folder). The kind is
// read from the CONTENT, never from the extension: a share key has none, a
// file can be renamed. A package with folders is a folder's, one with decks a
// deck's; every package written before is cards alone.

export type PackageKind = 'cards' | 'deck' | 'folder';

export function packageKindOf(shape: { decks: readonly unknown[]; folders: readonly unknown[] }): PackageKind {
  return shape.folders.length > 0 ? 'folder' : shape.decks.length > 0 ? 'deck' : 'cards';
}

const PACKAGE_EXTENSION: Record<PackageKind, string> = { cards: '.cdc', deck: '.cdd', folder: '.cdf' };

/** The file picker's filter for the kinds a place takes. */
export function packageExtensions(kinds: readonly PackageKind[]): string {
  return kinds.map(k => PACKAGE_EXTENSION[k]).join(',');
}

/** A deck as a package carries it. */
export interface PackageDeck {
  id: string;
  name: string;
  /** One of the package's folders, or null: the top. */
  folderId: string | null;
  entries: DeckEntry[];
  attachments?: Attachment[];
}

/** A folder as a package carries it. */
export interface PackageCardFolder {
  id: string;
  name: string;
  /** One of the package's folders, or null: the top. */
  parentId: string | null;
  attachments?: Attachment[];
}

/** What exporting these decks and folders sends: every folder picked with
 *  everything under it, every deck, and the cards they hold — each once, in
 *  the order met. Copies: the package is cleaned before it is written. */
export function deckScopeContent(
  state: Pick<AppState, 'cards' | 'decks' | 'folders'>, scope: { deckIds: readonly string[]; folderIds: readonly string[] },
): { cards: Card[]; decks: PackageDeck[]; folders: PackageCardFolder[] } {
  const folders: PackageCardFolder[] = [];
  const decks: PackageDeck[] = [];
  const cardIds: string[] = [];
  const seenFolders = new Set<string>();
  const seenDecks = new Set<string>();
  const seenCards = new Set<string>();
  const addDeck = (id: string, folderId: string | null) => {
    const deck = state.decks[id];
    if (!deck || seenDecks.has(id)) return;
    seenDecks.add(id);
    // Only the cards there are: an entry left naming a deleted card goes.
    const entries = deck.entries.filter(e => !!state.cards[e.cardId]).map(e => ({ ...e }));
    decks.push({ id, name: deck.name, folderId, entries, ...(deck.attachments?.length ? { attachments: structuredClone(deck.attachments) } : {}) });
    for (const e of entries) if (!seenCards.has(e.cardId)) { seenCards.add(e.cardId); cardIds.push(e.cardId); }
  };
  const addFolder = (id: string, parentId: string | null) => {
    const folder = state.folders[id];
    if (!folder || seenFolders.has(id)) return;
    seenFolders.add(id);
    folders.push({ id, name: folder.name, parentId, ...(folder.attachments?.length ? { attachments: structuredClone(folder.attachments) } : {}) });
    for (const sub of folder.folderIds) addFolder(sub, id);
    for (const deckId of folder.deckIds) addDeck(deckId, id);
  };
  for (const id of scope.folderIds) addFolder(id, null);
  for (const id of scope.deckIds) addDeck(id, null);
  return { cards: cardIds.map(id => state.cards[id]!), decks, folders };
}

/** The attachment lists of a package's decks and folders — what its files are
 *  gathered from, and put back inline from, beside the cards'. */
function deckFolderLists(decks: readonly PackageDeck[], folders: readonly PackageCardFolder[]): AttachmentList[] {
  return [
    ...decks.flatMap(d => (d.attachments ? [{ owner: { kind: 'deck' as const, id: d.id, name: d.name }, attachments: d.attachments }] : [])),
    ...folders.flatMap(f => (f.attachments ? [{ owner: { kind: 'folder' as const, id: f.id, name: f.name }, attachments: f.attachments }] : [])),
  ];
}

/** The card this library already has for an incoming one, if any: by id
 *  first, then by external id — resolveCardRef's order (2026-12-15, the
 *  user). Asking the external id first let a card whose id is here but whose
 *  external id is not (a hand-written package) REPLACE the card here whole. */
export function ownCopyOf(card: Card, cards: Record<string, Card>): Card | null {
  return resolveCardRef({ id: card.id, externalId: card.externalId, title: card.name }, cards);
}

/** The package of `cards`, without downloading it — with the cards they refer
 *  to, when `all` is given to find them in. Null if the gate refused an export
 *  missing some of its attachments. */
export async function cardPackageBlob(
  cards: Card[], gate: ExportGate, all?: Record<string, Card>,
  shape?: { decks: PackageDeck[]; folders: PackageCardFolder[] },
): Promise<Blob | null> {
  const copy = structuredClone(cards);
  const deps = all ? structuredClone(cardDependencies(cards, all)) : [];
  const decks = structuredClone(shape?.decks ?? []);
  const folders = structuredClone(shape?.folders ?? []);
  const lists = [...cardLists([...copy, ...deps]), ...deckFolderLists(decks, folders)];
  const { blobs, missing } = await externalAttachmentBlobs(lists);
  if (missing.length > 0 && !(await gate(missing))) return null;
  for (const list of lists) {
    for (const att of list.attachments) {
      if (att.type === 'file' && att.external && blobs.has(att.external.id)) delete att.external.driveFileId;
    }
  }
  const data = {
    schemaVersion: SCHEMA_VERSION, cards: copy,
    ...(deps.length > 0 ? { dependencies: deps } : {}),
    ...(decks.length > 0 ? { decks } : {}),
    ...(folders.length > 0 ? { folders } : {}),
  };
  const entries: ZipBlobEntry[] = [{ name: CDC_DATA_ENTRY, data: JSON.stringify(data) }];
  for (const [extId, blob] of blobs) entries.push({ name: CDC_ATTACH_DIR + extId, data: blob });
  return buildZipBlob(entries);
}

/** Card export — no history, no personal data. With `all`, the cards they
 *  refer to go too (cardDependencies); with `shape`, the decks and folders
 *  they were exported from (deckScopeContent), and the file is named after
 *  `shape.name` (a deck's, a folder's). One card's file is named after it
 *  (2026-12-17, the user), anything else after the day. */
export async function exportCards(
  cards: Card[], gate: ExportGate, all?: Record<string, Card>,
  shape?: { decks: PackageDeck[]; folders: PackageCardFolder[]; name?: string; kind?: PackageKind },
): Promise<void> {
  const zip = await cardPackageBlob(cards, gate, all, shape);
  const own = shape ? (shape.name ?? '').trim() : cards.length === 1 ? cards[0]!.name.trim() : '';
  // `kind` names the file only (Home's, always a .cdf — 2026-12-18, the user):
  // a reader goes by the content whatever the extension.
  const ext = PACKAGE_EXTENSION[shape ? shape.kind ?? packageKindOf(shape) : 'cards'];
  // downloadCadenceFile makes it a valid file name.
  if (zip) downloadCadenceFile(zip, `${own || `cadence-cards-${toDateStr(new Date())}`}${ext}`);
}

/** The cards of an archived package, as the JSON reader expects them: the
 *  import takes files INLINE and decides itself, by the receiver's own rule,
 *  which go outside the blob (externaliseIncoming). So each archived file's
 *  bytes go back into its `data` — one attachment at a time, never one string
 *  for the lot. */
async function readCardPackageZip(file: Blob): Promise<unknown> {
  const items = await readZipBlob(file);
  const dataItem = items.find(i => i.name === CDC_DATA_ENTRY);
  if (!dataItem) throw new BadFileError('unreadable', 'File is not a valid card package');
  let data: unknown;
  try { data = JSON.parse(await dataItem.text()); } catch { throw new BadFileError('unreadable', 'Invalid file'); }
  if (!isCardPackage(data)) throw new BadFileError('unreadable', 'File is not a valid card package');
  const bytes = new Map(items.filter(i => i.name.startsWith(CDC_ATTACH_DIR)).map(i => [i.name.slice(CDC_ATTACH_DIR.length), i]));
  // The cards' lists, and the decks' and folders' (2026-12-18).
  const holders = [
    ...[...data.cards, ...(Array.isArray(data.dependencies) ? data.dependencies : [])].map(raw => (isRecord(raw) ? raw['content'] : null)),
    ...(Array.isArray(data.decks) ? data.decks : []),
    ...(Array.isArray(data.folders) ? data.folders : []),
  ];
  for (const holder of holders) {
    if (!isRecord(holder) || !Array.isArray(holder['attachments'])) continue;
    for (const att of holder['attachments']) {
      if (!isRecord(att) || att['type'] !== 'file' || !isRecord(att['external'])) continue;
      const item = bytes.get(String(att['external']['id']));
      if (!item) continue;   // unresolved at export: travels as it is
      att['data'] = arrayBufferToBase64(await (await item.copy()).arrayBuffer());
      delete att['external'];
    }
  }
  return data;
}

function isCardPackage(data: unknown): data is { schemaVersion?: number; cards: unknown[]; dependencies?: unknown; decks?: unknown; folders?: unknown } {
  return isRecord(data) && Array.isArray(data['cards']);
}

function migrateRawCards(cards: unknown[], from: number): void {
  if (from < 2) {
    for (const raw of cards) {
      const content = (raw as Record<string, unknown>)['content'] as Record<string, unknown>;
      if (!content) continue;
      const files  = (content['files']  as Array<Record<string, unknown>>) ?? [];
      const embeds = (content['embeds'] as Array<Record<string, unknown>>) ?? [];
      if ('files' in content || 'embeds' in content) {
        content['attachments'] = [
          ...files.map(f => ({ type: 'file',  ...f })),
          ...embeds.map(e => ({ type: 'embed', ...e })),
        ];
        delete content['files'];
        delete content['embeds'];
      }
    }
  }
  if (from < 6) {
    for (const raw of cards) {
      const card = raw as Record<string, unknown>;
      if ('importance' in card && !('defaultImportance' in card)) {
        card['defaultImportance'] = card['importance'];
        delete card['importance'];
      }
    }
  }
  // Shares migration.ts's rule rather than restating it: a package exported
  // before card types existed must arrive typed, or its tunes would be
  // invisible to the tuneset editor on the receiving device.
  if (from < 7) {
    for (const raw of cards) stampTuneType(raw as Record<string, unknown>);
  }
  // Same function as migration.ts's V7 → V8, for the same reason: a package
  // exported before it must not bring clip tags back into attachment names.
  if (from < 8) {
    for (const raw of cards) migrateClipTags(raw as Record<string, unknown>);
  }
  // Same function as migration.ts's V8 → V9, for the same reason: a package
  // exported before it carries attachments typed from their extension, and its
  // audio would open in a <video> element on the receiving device too.
  if (from < 9) {
    for (const raw of cards) migrateAudioMimeTypes(raw as Record<string, unknown>);
  }
  // Same function as migration.ts's V9 → V10, for the same reason: a package
  // exported before 2026-11-09 carries the source's tag and type and key flat.
  if (from < 10) {
    for (const raw of cards) settleImportTags(raw as Record<string, unknown>);
  }
}

function isPlaceholderId(v: unknown): boolean {
  if (typeof v === 'number') return v < 0;
  if (typeof v === 'string') return /^-\d+$/.test(v);
  return false;
}

/** The id a card of a package is read under. Its own, in general — so the same
 *  file imported twice finds its cards. A new one for:
 *  - a small negative "id" (e.g. -1, -2…), which an AI-crafted file gives a
 *    card to reference it from a sibling — real ids (crypto.randomUUID())
 *    never start with "-", so a placeholder can never collide with or be
 *    mistaken for a genuine one (e.g. a card re-imported from an actual
 *    Cadence export);
 *  - an id not of Cadence's making ("1", in a file written by hand) that
 *    another card of this library already has: another such file's "1", taken
 *    for this one until 2026-12-29 and the card left out. The same name or the
 *    same source says it is that card indeed. */
function idToRead(raw: Record<string, unknown>, here: Record<string, Card>): string {
  const id = String(raw['id']);
  if (isPlaceholderId(raw['id'])) return generateId();
  // `in`: "constructor" is in every object, and no card of the library.
  if (CADENCE_ID.test(id) || !(id in here)) return id;
  const card = Object.hasOwn(here, id) ? here[id]! : null;
  const same = !!card && (card.name === raw['name'] || (!!card.externalId && card.externalId === raw['externalId']));
  return same ? id : generateId();
}

/** Settles the ids of a package's cards (idToRead), a number read as its text,
 *  and rewrites the references between them. Returns the ids changed, by what
 *  the package wrote. */
function settleCardIds(cards: unknown[], here: Record<string, Card>): Map<string, string> {
  const idMap = new Map<string, string>();
  for (const raw of cards) {
    if (!isRecord(raw)) continue;
    const given = raw['id'];
    if (typeof given !== 'number' && (typeof given !== 'string' || !given)) continue;
    const id = idToRead(raw, here);
    if (id === given) continue;
    idMap.set(String(given), id);
    raw['id'] = id;
  }
  if (idMap.size === 0) return idMap;
  const remap = (ref: unknown) => {
    if (!isRecord(ref)) return;
    const target = idMap.get(String(ref['id']));
    if (target) ref['id'] = target;
  };
  for (const raw of cards) {
    if (!isRecord(raw)) continue;
    const content = raw['content'];
    if (isRecord(content) && Array.isArray(content['attachments'])) {
      for (const att of content['attachments']) {
        if (isRecord(att) && att['type'] === 'card') remap(att);
      }
    }
    // A tuneset's tunes are references too, and a package that defines a set
    // alongside its tunes leans on placeholders exactly like an attachment
    // does — miss this and the set arrives with every tune unresolved.
    if (Array.isArray(raw['tunes'])) for (const ref of raw['tunes']) remap(ref);
  }
  return idMap;
}

/** Accepts a plain-text "text" shorthand for file attachments (easier for a
 *  hand/AI-crafted file to produce than base64) and backfills whatever else
 *  is missing so every attachment type is safe to render. */
function sanitizeAttachment(raw: unknown): unknown {
  if (!isRecord(raw)) return raw;
  if (raw['type'] === 'embed') {
    if (typeof raw['id'] !== 'string' || !raw['id']) raw['id'] = generateId();
    if (typeof raw['url'] !== 'string') raw['url'] = '';
    // Anything that is not one of the two known modes is dropped rather than
    // kept: linkMode() would read it as an embed anyway, and a stored value no
    // reader recognises is the sort of thing a later version mistakes for a
    // deliberate choice.
    if (raw['mode'] !== 'link' && raw['mode'] !== 'embed') delete raw['mode'];
    sanitizeAudioPresets(raw);
  } else if (raw['type'] === 'file') {
    if (typeof raw['data'] !== 'string' && typeof raw['text'] === 'string') {
      raw['data'] = arrayBufferToBase64(new TextEncoder().encode(raw['text']).buffer);
    }
    delete raw['text'];
    if (typeof raw['data'] !== 'string') raw['data'] = '';
    if (typeof raw['mimeType'] !== 'string') raw['mimeType'] = 'text/plain';
    if (typeof raw['name'] !== 'string') raw['name'] = 'file.txt';
    sanitizeAudioPresets(raw);
    // A note's fold (services/notes.ts): a boolean or nothing — anything else
    // would be read as folded anyway, by a reader that asks for `false`.
    if ('collapsed' in raw && typeof raw['collapsed'] !== 'boolean') delete raw['collapsed'];
    // A transcription's marks (types.ts, `transcribed`): only well-formed
    // ones kept — they are walked as a list, by shape.
    if ('transcribed' in raw) {
      const marks = Array.isArray(raw['transcribed'])
        ? raw['transcribed'].filter((m): m is Record<string, unknown> => isRecord(m)
          && typeof m['transcriptionId'] === 'string' && Number.isInteger(m['x']) && typeof m['sum'] === 'string')
        : [];
      if (marks.length) raw['transcribed'] = marks; else delete raw['transcribed'];
    }
  } else if (raw['type'] === 'card') {
    sanitizeCardRef(raw);
  }
  return raw;
}

/** The two fields every card reference must carry, whatever role it plays —
 *  an attachment or one of a tuneset's tunes. `externalId` is left alone: it's
 *  optional, and an absent one simply skips that resolution step. A guid, read
 *  by nothing since 2026-12-08 (services/cardGuid.ts), is dropped: the
 *  normalisation writes its own. */
function sanitizeCardRef(raw: Record<string, unknown>): Record<string, unknown> {
  if (typeof raw['id'] !== 'string') raw['id'] = '';
  delete raw['guid'];
  if (typeof raw['title'] !== 'string') raw['title'] = '';
  // Optional, and only meaningful inside a set. Anything that is not a number
  // is dropped rather than coerced — clampRepeat already reads absent as one
  // pass, so there is nothing to guess.
  if ('repeat' in raw && typeof raw['repeat'] !== 'number') delete raw['repeat'];
  return raw;
}

/** Fills in safe defaults for any field a hand/AI-crafted card might omit —
 *  the app assumes every card has these (e.g. `card.tags.length` with no
 *  optional chaining), so a sparse file would otherwise crash the UI. */
function sanitizeCard(raw: unknown): Card {
  const card = raw as Record<string, unknown>;
  const content = isRecord(card['content']) ? card['content'] : {};
  // Defensive: "externalId" belongs at the top level, but an AI occasionally
  // nests it inside "content" instead (it visually sits next to "notes"/
  // "attachments" in the schema) — hoist it so the fetch step below still finds it.
  if (typeof card['externalId'] !== 'string' && typeof content['externalId'] === 'string') {
    card['externalId'] = content['externalId'];
  }
  delete content['externalId'];
  if (typeof card['id'] !== 'string' || !card['id']) card['id'] = generateId();
  // Read by nothing since 2026-12-08 (services/cardGuid.ts): the
  // normalisation writes its own, the card's id.
  delete card['guid'];
  if (typeof card['name'] !== 'string') card['name'] = '';
  if (typeof card['defaultImportance'] !== 'number') card['defaultImportance'] = 1;
  if (Array.isArray(card['tags'])) settleTagTexts(card); else card['tags'] = [];
  // `type` is an open string: anything unknown degrades to an ordinary card
  // (cardTypeService), so only the wrong SHAPE is worth rejecting here.
  if ('type' in card && typeof card['type'] !== 'string') delete card['type'];
  // Same defence for the auto-name flag: only a real `true` turns it on, so a
  // truthy string or number from a hand-written package cannot start rewriting
  // a card's name.
  if ('computedName' in card && card['computedName'] !== true) delete card['computedName'];
  // Aliases: strings only, blanks dropped, and an empty list written as no
  // list — the shape aliasService.ts keeps everywhere else.
  if ('aliases' in card) {
    const aliases = Array.isArray(card['aliases'])
      ? card['aliases'].filter((a): a is string => typeof a === 'string').map(a => a.trim()).filter(a => a !== '')
      : [];
    if (aliases.length > 0) card['aliases'] = aliases; else delete card['aliases'];
  }
  // A tuneset's tunes get the same defensive pass as its attachments — a
  // hand-written or AI-crafted package can put anything in here.
  if ('tunes' in card) {
    card['tunes'] = Array.isArray(card['tunes'])
      ? card['tunes'].filter(isRecord).map(sanitizeCardRef)
      : [];
  }
  content['attachments'] = Array.isArray(content['attachments']) ? content['attachments'].map(sanitizeAttachment) : [];
  // Notes are text attachments (services/notes.ts): the single text a package
  // of before V13 carries — or one written by hand, which an AI writes as
  // often as not — becomes the first, « Notes.md », unfolded.
  takeTextNotes(content, true);
  card['content'] = content;
  return card as unknown as Card;
}

/** Fallback for "card" attachments still without a real id after
 *  `settleCardIds` (e.g. the AI didn't use a placeholder id) — matches
 *  against the other cards in the same batch by exact name instead. Cards
 *  already carrying real ids (e.g. re-imported from a genuine Cadence export) are untouched. */
function resolveLocalCardRefs(cards: Card[]): void {
  const byName = new Map<string, Card>();
  for (const c of cards) if (!byName.has(c.name)) byName.set(c.name, c);
  for (const c of cards) {
    // Both roles a reference plays, for the same reason: a set whose tunes were
    // named but not id'd must find them in its own batch.
    const refs = [...c.content.attachments.filter(a => a.type === 'card'), ...(c.tunes ?? [])];
    for (const ref of refs) {
      if (ref.id) continue;
      const target = byName.get(ref.title);
      if (target && target !== c) ref.id = target.id;
    }
  }
}

/** Strips a leading/trailing markdown code fence (```` ```json ... ``` ````) —
 *  pasted AI output often keeps it even when only the block content was meant. */
function stripCodeFence(text: string): string {
  const trimmed = text.trim();
  const match = trimmed.match(/^```[a-zA-Z]*\n([\s\S]*?)\n?```$/);
  return match ? match[1]! : trimmed;
}

function parseCardPackageText(text: string): Card[] {
  let data: unknown;
  try { data = JSON.parse(stripCodeFence(text)); } catch { throw new BadFileError('unreadable', 'Invalid file'); }
  return parseCardPackageParts(data).cards;
}

/** A package read: its cards, and the cards they refer to that were sent
 *  along (cardDependencies) — none from a package written before, or by hand;
 *  and the decks and folders it carries (2026-12-18), none from a package of
 *  cards alone. */
export interface CardPackageParts { cards: Card[]; dependencies: Card[]; decks: PackageDeck[]; folders: PackageCardFolder[] }

/** A package's deck or folder list, made safe as its cards are: a name, the
 *  entries (cards named by id — a placeholder resolved like the cards'), the
 *  importance a number, the attachments sanitized, a deck's single text taken
 *  in as « Notes.md » (a hand-written package writes one). Ids kept as given:
 *  they only tie the package together, every one is made anew at import. */
function sanitizeShape(data: { decks?: unknown; folders?: unknown }, idMap: Map<string, string>): { decks: PackageDeck[]; folders: PackageCardFolder[] } {
  const text = (v: unknown) => (typeof v === 'string' ? v : '');
  // An id may be a number in a hand-written package (an AI's -1, -2…): it
  // only ties the package together, so it is read as text, never dropped —
  // dropped, every folder and deck would land at the top.
  const idOf = (v: unknown) => (typeof v === 'string' ? v : typeof v === 'number' && Number.isFinite(v) ? String(v) : '');
  const parent = (v: unknown) => idOf(v) || null;
  const attachmentsOf = (raw: Record<string, unknown>): Attachment[] | undefined => {
    takeTextNotes(raw, false);
    const list = Array.isArray(raw['attachments']) ? raw['attachments'].map(sanitizeAttachment) as Attachment[] : [];
    return list.length > 0 ? list : undefined;
  };
  const folders = (Array.isArray(data.folders) ? data.folders : []).filter(isRecord).map(raw => {
    const attachments = attachmentsOf(raw);
    return { id: idOf(raw['id']) || generateId(), name: text(raw['name']), parentId: parent(raw['parentId']), ...(attachments ? { attachments } : {}) };
  });
  const decks = (Array.isArray(data.decks) ? data.decks : []).filter(isRecord).map(raw => {
    const attachments = attachmentsOf(raw);
    const entries = (Array.isArray(raw['entries']) ? raw['entries'] : []).filter(isRecord).flatMap(e => {
      const given = String(e['cardId'] ?? '');
      const cardId = idMap.get(given) ?? given;
      if (!cardId) return [];
      return [{ cardId, ...(typeof e['importance'] === 'number' && Number.isFinite(e['importance']) ? { importance: e['importance'] } : {}) }];
    });
    return { id: idOf(raw['id']) || generateId(), name: text(raw['name']), folderId: parent(raw['folderId']), entries, ...(attachments ? { attachments } : {}) };
  });
  return { decks, folders };
}

/** Out of every list of attachments, what is not even an object: every step
 *  after this one reads them as objects. */
function dropMalformedAttachments(holders: unknown[]): void {
  for (const holder of holders) {
    if (isRecord(holder) && Array.isArray(holder['attachments'])) holder['attachments'] = holder['attachments'].filter(isRecord);
  }
}

/** `here`: this library's cards, which an id written by hand may meet
 *  (idToRead). */
function parseCardPackageParts(data: unknown, here: Record<string, Card> = {}): CardPackageParts {
  if (!isCardPackage(data)) throw new BadFileError('unreadable', 'File is not a valid card package');
  const from = typeof data.schemaVersion === 'number' ? data.schemaVersion : 0;
  // Written by a newer Cadence: refused, with its reason (updateRequired.ts).
  if (from > SCHEMA_VERSION) throw new NewerVersionError(from);
  const rawDeps = Array.isArray(data.dependencies) ? data.dependencies.filter(isRecord) : [];
  dropMalformedAttachments([
    ...[...data.cards, ...rawDeps].map(raw => (isRecord(raw) ? raw['content'] : null)),
    ...(Array.isArray(data.decks) ? data.decks : []), ...(Array.isArray(data.folders) ? data.folders : []),
  ]);
  migrateRawCards(data.cards, from);
  migrateRawCards(rawDeps, from);
  const idMap = settleCardIds([...data.cards, ...rawDeps], here);
  const cards = data.cards.map(sanitizeCard);
  const dependencies = rawDeps.map(sanitizeCard);
  resolveLocalCardRefs(cards);
  // Over both: a set's tunes sent as dependencies are tunes all the same.
  typeSetMembers([...cards, ...dependencies]);
  return { cards, dependencies, ...sanitizeShape(data, idMap) };
}

/** A set may only contain tunes, so a card listed in some set's `tunes` within
 *  the same package is a tune — whatever the author remembered to write.
 *
 *  Only fills a MISSING type: an explicit one is the author's statement and is
 *  never overwritten, which also means a set mistakenly listed inside another
 *  set stays a set rather than being silently destroyed. Without this, an
 *  AI-written package that forgets `"type": "tune"` imports a set whose
 *  members can never be edited back in, since the picker only offers tunes. */
function typeSetMembers(cards: Card[]): void {
  const byId = new Map(cards.map(c => [c.id, c]));
  for (const c of cards) {
    if (c.type !== 'tuneset') continue;
    for (const ref of c.tunes ?? []) {
      const target = byId.get(ref.id);
      if (target && !target.type) target.type = 'tune';
    }
  }
}

/** What placeDeckPackage did: the decks and folders it made (their ids too),
 *  how many it found already here, the cards added and found, and the cards
 *  no deck of the package names — `loose`, by their id here, for the caller
 *  to file where the user says (2026-12-18, the user: asked, as for a package
 *  of cards alone). */
export interface PlacedDeckPackage {
  /** `emptied`: folders made empty, their content found elsewhere. */
  decks: number; folders: number; present: number; emptied: number; added: number; known: number;
  deckIds: string[]; folderIds: string[]; loose: string[];
}

/** An id as Cadence writes them (generateId: crypto.randomUUID). Only such
 *  an id is kept on import: a hand-written package's "1" or "deck-a" ties the
 *  package together, and kept, would meet another such file's same "1" — an
 *  unrelated deck taken for this one. */
const CADENCE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The id a package's deck or folder has here: its own when Cadence wrote it
 *  and nothing of the other kind holds it, else a new one. */
function localShapeId(id: string, otherKind: Record<string, unknown>): string {
  return CADENCE_ID.test(id) && !otherKind[id] ? id : generateId();
}

/** Which of a package's decks and folders this library already has — the
 *  ones placeDeckPackage leaves as they are. */
export function shapeAlreadyHere(s: Pick<AppState, 'decks' | 'folders'>, parts: Pick<CardPackageParts, 'decks' | 'folders'>): { decks: Set<string>; folders: Set<string> } {
  // localShapeId's rule, so what is said found here is what is found there.
  return {
    decks: new Set(parts.decks.filter(d => CADENCE_ID.test(d.id) && !s.folders[d.id] && s.decks[d.id]).map(d => d.id)),
    folders: new Set(parts.folders.filter(f => CADENCE_ID.test(f.id) && !s.decks[f.id] && s.folders[f.id]).map(f => f.id)),
  };
}

/** The package's cards that none of its decks names. */
export function looseCardsOf(parts: Pick<CardPackageParts, 'cards' | 'decks'>): Card[] {
  const named = new Set(parts.decks.flatMap(d => d.entries.map(e => e.cardId)));
  return parts.cards.filter(c => !named.has(c.id));
}

/** A package's decks and folders placed in `s` (2026-12-18), its tree laid in
 *  `into` (null: the top of the library), each deck's cards in its order with
 *  their importance.
 *
 *  What this library already has is found and left as it is, the rule of the
 *  cards (the user, same day): a card by ownCopyOf — by id, then by external
 *  id; a deck or a folder by its id, which an import keeps (as a card's is
 *  kept). A deck already here is not renamed, moved nor reordered: the cards
 *  of the package it lacks are put at its end, as an import of cards puts them
 *  in the deck chosen. A folder already here takes in what of the package is
 *  new under it. Importing a file twice, or one's own deck back, so changes
 *  nothing; merging two versions of a deck is for later (the fusion of the
 *  shared-decks work).
 *
 *  Inside a mutate; the files are already where the receiver's rule puts
 *  them (externaliseIncoming). */
export function placeDeckPackage(
  s: AppState, parts: Pick<CardPackageParts, 'cards' | 'decks' | 'folders'>, into: string | null = null,
): PlacedDeckPackage {
  let added = 0;
  const local = new Map<string, string>();
  for (const card of parts.cards) {
    const existing = ownCopyOf(card, s.cards);
    if (!existing) { s.cards[card.id] = card; added++; }
    local.set(card.id, existing?.id ?? card.id);
  }
  // Where the package's top goes: the folder asked for while it exists.
  const top = into !== null && s.folders[into] ? into : null;
  const place = (parentId: string | null, list: 'folderIds' | 'deckIds', id: string) => {
    const parent = parentId !== null ? s.folders[parentId] : undefined;
    if (parent) parent[list].push(id);
    else if (list === 'folderIds') s.rootFolderIds.push(id);
    else s.rootDeckIds.push(id);
  };
  const folderIds = new Map<string, string>();
  const madeFolders: string[] = [];
  const madeDecks: string[] = [];
  let present = 0;
  // Parents before children whatever the package's order; a parent it does
  // not describe, or itself, puts the folder at the package's top.
  const make = (f: PackageCardFolder, seen: Set<string>) => {
    if (folderIds.has(f.id) || seen.has(f.id)) return;
    seen.add(f.id);
    const parent = f.parentId !== null && f.parentId !== f.id ? parts.folders.find(p => p.id === f.parentId) : undefined;
    if (parent) make(parent, seen);
    const id = localShapeId(f.id, s.decks);
    folderIds.set(f.id, id);
    if (s.folders[id]) { present++; return; }
    s.folders[id] = { id, name: f.name, folderIds: [], deckIds: [], ...(f.attachments ? { attachments: f.attachments } : {}) };
    madeFolders.push(id);
    place(parent ? folderIds.get(parent.id) ?? top : top, 'folderIds', id);
  };
  for (const f of parts.folders) make(f, new Set());
  const madeDeckIds = new Set<string>();
  const foundDeckIds = new Set<string>();
  for (const d of parts.decks) {
    const id = localShapeId(d.id, s.folders);
    const existing = s.decks[id];
    const seen = new Set(existing?.entries.map(e => e.cardId) ?? []);
    const entries = d.entries.flatMap(e => {
      const cardId = local.get(e.cardId) ?? (s.cards[e.cardId] ? e.cardId : undefined);
      if (!cardId || seen.has(cardId)) return [];
      seen.add(cardId);
      return [{ cardId, ...(e.importance !== undefined ? { importance: e.importance } : {}) }];
    });
    if (existing) {
      existing.entries.push(...entries);
      // The same deck twice in one package is made once, not counted found;
      // found, it is counted once.
      if (!madeDeckIds.has(id) && !foundDeckIds.has(id)) { foundDeckIds.add(id); present++; }
      continue;
    }
    s.decks[id] = { id, name: d.name, entries, ...(d.attachments ? { attachments: d.attachments } : {}) };
    madeDecks.push(id);
    madeDeckIds.add(id);
    place((d.folderId !== null ? folderIds.get(d.folderId) : undefined) ?? top, 'deckIds', id);
  }
  // A folder made here that stays empty though the package had something in
  // it: what it held was already here, elsewhere, and is not moved (the rule
  // of what is here, the user — a deck in several folders, one day, would
  // settle it). Said, or the empty folder reads as an import that failed.
  const holders = new Set([...parts.decks.map(d => d.folderId), ...parts.folders.map(f => f.parentId)]);
  // Each folder once, a hand-written package naming one twice.
  const emptied = new Set(parts.folders.filter(f => holders.has(f.id)).map(f => folderIds.get(f.id)!)
    .filter(id => madeFolders.includes(id) && s.folders[id]!.folderIds.length === 0 && s.folders[id]!.deckIds.length === 0)).size;
  return {
    decks: madeDecks.length, folders: madeFolders.length, present, emptied, added, known: parts.cards.length - added,
    deckIds: madeDecks, folderIds: madeFolders,
    loose: looseCardsOf(parts).map(c => local.get(c.id)!),
  };
}

/** A package's cards and the cards sent along with them, its decks and
 *  folders — a .cdc, .cdd or .cdf (the kind is in the content: packageKindOf).
 *  `here`: this library's cards. */
export async function readCardPackage(file: File, here?: Record<string, Card>): Promise<CardPackageParts> {
  if (!Object.values(PACKAGE_EXTENSION).some(ext => file.name.toLowerCase().endsWith(ext))) throw new BadFileError('kind', 'Expected a .cdc, .cdd or .cdf file', '.cdc, .cdd, .cdf');
  if (await isZipBlob(file)) return parseCardPackageParts(await readCardPackageZip(file), here);
  let data: unknown;
  try { data = JSON.parse(stripCodeFence(await file.text())); } catch { throw new BadFileError('unreadable', 'Invalid file'); }
  return parseCardPackageParts(data, here);
}

/** A .cdc's cards alone. */
export async function parseCardPackage(file: File): Promise<Card[]> {
  return (await readCardPackage(file)).cards;
}

/** Same as `parseCardPackage`, for JSON pasted directly as text (e.g. an AI's
 *  chat reply) instead of a saved file. */
export function parseCardPackageFromText(text: string): Card[] {
  return parseCardPackageText(text);
}

// ── Read-only card exports ───────────────────────────────────────────────────
// TXT and CSV carry the SAME fields, which is why they share `cardFacts` below
// rather than each reaching into the card themselves. Two independent readers
// drift the moment a field is added to one of them; one reader cannot.
//
// No review history in either (2026-12-22, the user): these files are what
// goes to people who do not run Cadence — a session's or a festival's list of
// tunes — and someone's ratings have no business there. A backup or a package
// is where reviews travel.

interface CardFacts {
  name: string;
  aliases: string;
  link: string;
  type: string;
  tags: string;
  decks: string;
  importances: string;
  tunes: string;
  notes: string;
}

function cardFacts(card: Card, user: AppState): CardFacts {
  const cardDecks = Object.values(user.decks).filter(d => d.entries.some(e => e.cardId === card.id));
  return {
    name: card.name,
    aliases: cardAliases(card).join('; '),
    // The page the card was imported from (2026-12-23, the user), as the
    // card page's pin opens it: rebuilt from `externalId`, which the app
    // writes, not from a tag or the ABC's S: line, which are the owner's.
    // Where someone without Cadence finds the tune's settings and their keys
    // — the key itself stays out, as the dance, tempo and metre do. A card
    // made by hand has none, and says nothing.
    link: externalSourceLink(card.externalId)?.url ?? '',
    type: card.type ?? '',
    tags: (card.tags ?? []).join('; '),
    decks: cardDecks.map(d => d.name).join('; '),
    importances: cardDecks.map(d => {
      const entry = d.entries.find(e => e.cardId === card.id);
      return entry?.importance !== undefined ? String(entry.importance) : '';
    }).join('; '),
    // A set IS its list of members, so leaving this out exports a named empty
    // container. Same rendering in both files.
    tunes: (card.tunes ?? [])
      .map(ref => `${ref.title}${ref.repeat && ref.repeat > 1 ? ` ×${ref.repeat}` : ''}`)
      .join('; '),
    // The notes' texts (services/notes.ts), those in hand: one outside the
    // blob would have to come down first, which a report does not wait for.
    notes: card.content.attachments.filter(isNote).map(noteText).filter(t => t.trim()).join('\n\n'),
  };
}

/** A file's name: the deck's when the export is one (2026-12-22), else the
 *  library's dated default. downloadBlob makes either safe for a file. */
function exportFileName(deckName: string | undefined, ext: string): string {
  return deckName ? `${deckName}.${ext}` : `cadence-cards-${toDateStr(new Date())}.${ext}`;
}

/** The deck an export is made of, as the package carries it: its name, and
 *  its notes among its attachments. */
export type ExportedDeck = Pick<PackageDeck, 'name' | 'attachments'>;

/** What the export says about itself, above its cards: the detailed TXT's
 *  header and a deck CSV's leading block, from this one reader so the two
 *  cannot drift — analysisExport.ts's analysisFacts, which the user asked
 *  these to follow (2026-12-22). The day it was made and how many cards; a
 *  deck's notes, those in hand, as a card's are (cardFacts), and none says
 *  nothing. The name is not here: each format places it its own way. */
function exportFacts(cards: readonly Card[], deck?: ExportedDeck): Array<[label: string, value: string]> {
  const notes = (deck?.attachments ?? []).filter(isNote).map(noteText).filter(t => t.trim()).join('\n\n');
  return [
    ['Exported', toDateStr(new Date())],
    ['Cards', String(cards.length)],
    ...(notes ? [['Notes', notes] as [string, string]] : []),
  ];
}

/** CSV export — read-only, no reimport intended. A deck's opens on a small
 *  label/value block, then an empty row, as an analysis's does. */
export function exportCardsCSV(cards: Card[], user: AppState, deck?: ExportedDeck): void {
  downloadTextFile('﻿' + cardsCsv(cards, user, deck), exportFileName(deck?.name, 'csv'), 'text/csv;charset=utf-8');
}

/** The CSV's text. */
export function cardsCsv(cards: Card[], user: AppState, deck?: ExportedDeck): string {
  const rows: string[][] = [
    ...(deck ? [['Deck', deck.name], ...exportFacts(cards, deck), []] : []),
    ['Name', 'Aliases', 'Link', 'Type', 'Tags', 'Decks', 'Importance per deck', 'Tunes', 'Notes'],
  ];
  for (const card of cards) {
    const f = cardFacts(card, user);
    rows.push([f.name, f.aliases, f.link, f.type, f.tags, f.decks, f.importances, f.tunes, f.notes]);
  }
  // BOM (added by the caller): without it Excel reads the file as the system
  // codepage and mangles every accented card name.
  return rows.map(row => row.map(csvField).join(',')).join('\r\n');
}

/** Plain-text export — the same fields as the CSV, laid out to be read rather
 *  than parsed. Labels are English literals like the CSV's headers: an exported
 *  file travels outside the app and is usually read somewhere other than the
 *  exporting device's locale. Headed as an analysis's detailed TXT: the name
 *  (the deck's) alone, then exportFacts, "Label:" padded to one column and a
 *  note's further lines under its first. */
export function cardsTextReport(cards: Card[], user: AppState, deck?: ExportedDeck): string {
  const out: string[] = [
    deck?.name ?? 'Cadence — cards export',
    ...exportFacts(cards, deck).flatMap(([label, value]) => value.split(/\r\n|\r|\n/)
      .map((line, i) => `${(i ? '' : `${label}:`).padEnd(10)}${line}`.trimEnd())),
  ];

  for (const card of cards) {
    const f = cardFacts(card, user);
    out.push('', '─'.repeat(60), f.name || '(untitled)');
    // Only lines that carry something: a file full of empty "Tags:" rows is
    // harder to skim than one that simply omits them.
    const field = (label: string, value: string) => { if (value) out.push(`  ${(label + ':').padEnd(10)}${value}`); };
    field('Aliases', f.aliases);
    field('Link', f.link);
    field('Type', f.type);
    field('Tags', f.tags);
    // The CSV keeps decks and their importances in two columns because a
    // spreadsheet wants them separable; read by a human they belong together.
    field('Decks', f.decks
      ? f.decks.split('; ').map((d, i) => {
        const imp = f.importances.split('; ')[i];
        return imp ? `${d} (importance ${imp})` : d;
      }).join('; ')
      : '');
    field('Tunes', f.tunes);
    if (f.notes.trim()) {
      out.push('  Notes:');
      for (const line of f.notes.split(/\r?\n/)) out.push(`    ${line}`);
    }
  }

  return out.join('\r\n');
}

/** The short list (2026-12-22, the user: the analysis export's two TXT, the
 *  short one by default — a deck's, then the library selection's too): what a
 *  session or a festival hands to people who do not run Cadence. One line per
 *  card in the order given ("- Cooley's"); a set's tunes under it, indented,
 *  with how many times each goes round. Names only: no tune type or key read
 *  from the tags (2026-12-22, the user) — "type::reel" is what OUR imports
 *  write, while a card's tags are its owner's to choose, so a rule built on
 *  them holds for imported cards and silently not for the rest. `all`
 *  resolves a set's tunes to their cards. Headed by the deck's name, or as
 *  the report is. */
export function cardListText(cards: Card[], all: Record<string, Card>, deckName?: string): string {
  const out: string[] = [deckName ?? `Cadence — cards export — ${toDateStr(new Date())}`, ''];
  for (const card of cards) {
    out.push(`- ${card.name || '(untitled)'}`);
    if (!isTuneset(card)) continue;
    for (const ref of card.tunes ?? []) {
      const tune = resolveCardRef(ref, all);
      out.push(`    ${tune?.name || ref.title}${ref.repeat && ref.repeat > 1 ? ` ×${ref.repeat}` : ''}`);
    }
  }
  return out.join('\r\n');
}

/** A text export as a downloaded file — the report, or the short list. */
export function exportCardsTXT(text: string, deckName?: string): void {
  downloadTextFile(text, exportFileName(deckName, 'txt'), 'text/plain;charset=utf-8');
}
