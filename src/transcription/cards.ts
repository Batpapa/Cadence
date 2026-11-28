import type { Card, FileAttachment } from '../types';
import { appState } from '../store';
import { generateId } from '../utils';
import { attachmentFor, mutateWithRule, uploadAttachmentSoon } from '../services/attachmentStore';
import { textAttachment } from '../services/textAttachment';
import { sanitizeFileBase } from '../services/attachmentNames';
import { addCardsToDecks } from '../services/deckService';
import { CARD_TYPE_TUNE } from '../services/cardTypeService';
import { typeTag, keyTag } from '../services/tagGroups';
import { DANCES, sessionKeyOf } from './settings';
import { currentAbc, type TranscriptionRecord } from './model';
import { markOf, versionText } from './cardLinks';

// ── A transcription into the cards ───────────────────────────────────────────
// A new card made of it, or an existing card given it as a new ABC file. What
// a card gets is its own: nothing here is undone by deleting the
// transcription, nor followed by correcting it. Its version is marked
// (cardLinks.ts, since 2026-11-28 — before, by the user's choice, nothing was):
// the transcription lists where it went and may bring a correction there,
// as a replacement or as a new version, from its own page. The recording
// does not go along.

/** The ABC as a card's score file, named after `base` — and titled after it,
 *  where its title is still the transcription's name (retitled) — its version
 *  marked as the transcription's. */
async function abcAttachment(record: TranscriptionRecord, base: string): Promise<FileAttachment> {
  const text = versionText(record, base);
  const file = textAttachment(sanitizeFileBase(base) || 'transcription', text, 'abc');
  return { ...await attachmentFor(file, appState.value), transcribed: [markOf(record, text)] };
}

/** The new card: the transcription's ABC as its score, its dance and key as
 *  tags. Its id, once written. */
export async function createCard(record: TranscriptionRecord, name: string, deckIds: string[]): Promise<string> {
  const attachments: FileAttachment[] = [await abcAttachment(record, name)];
  const tags: string[] = [];
  const dance = record.settings.dance;
  if (dance && DANCES.some(d => d.id === dance)) tags.push(typeTag(dance));
  const key = sessionKeyOf(currentAbc(record));
  if (key) tags.push(keyTag(key));
  const id = generateId();
  const card: Card = {
    id, guid: generateId(), name, defaultImportance: 1, tags, type: CARD_TYPE_TUNE,
    content: { notes: '', attachments },
  };
  await mutateWithRule(s => {
    s.cards[id] = card;
    addCardsToDecks(s, deckIds, [id]);
  });
  for (const a of attachments) uploadAttachmentSoon(a);
  return id;
}

/** The transcription added to card `cardId`, as an ABC file of its own — a
 *  version into a file already holding one of it is the transcription page's
 *  ("Added to", cardLinks.ts). Throws when the card is gone. */
export async function addToCard(record: TranscriptionRecord, cardId: string): Promise<void> {
  if (!appState.value.cards[cardId]) throw new Error('card gone');
  const file = await abcAttachment(record, record.name);
  await mutateWithRule(s => { s.cards[cardId]?.content.attachments.push(file); });
  uploadAttachmentSoon(file);
}
