// @vitest-environment jsdom
import { beforeEach, expect, it } from 'vitest';
import { shownCardOf } from './shownCards';
import { cardOfTuneId } from '../detections';
import { appState, mutate, openEphemeralUser } from '../../store';
import { emptyState } from '../../services/migration';
import type { Card } from '../../types';

const card = (id: string, externalId?: string) => ({ id, name: id, tags: [], defaultImportance: 1, content: { attachments: [] }, externalId }) as unknown as Card;

beforeEach(() => {
  const s = emptyState();
  s.id = 'u';
  for (const c of [card('a', 'thesession:55'), card('twin', 'thesession:55'), card('own')]) s.cards[c.id] = c;
  openEphemeralUser(s, { view: 'library' });
});

it('answers as cardOfTuneId does', () => {
  for (const id of ['thesession:55', 'card:own', 'card:a', 'card:gone', 'thesession:5']) {
    expect(shownCardOf(id)).toBe(cardOfTuneId(id, appState.value.cards));
  }
});

// The table is not the draft's: asked in the middle of a change, it would
// otherwise miss, on the next screen, the card that change goes on to add.
it('knows a card added in the same change that asked for it', async () => {
  expect(shownCardOf('thesession:7')).toBeUndefined();
  await mutate(s => {
    expect(shownCardOf('thesession:7')).toBeUndefined();
    s.cards.b = card('b', 'thesession:7');
    s.cards.a!.externalId = undefined;
  });
  expect(shownCardOf('thesession:7')!.id).toBe('b');
  expect(shownCardOf('thesession:55')!.id).toBe('twin');
});
