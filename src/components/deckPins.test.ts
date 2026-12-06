// @vitest-environment jsdom
// The pins live in localStorage, and the store reads it at module evaluation:
// jsdom supplies both.
import { describe, expect, it, beforeEach, vi } from 'vitest';

// A fresh module per test: deckPins.ts keeps one live set per user and zone,
// and reading the storage again is what a next visit does.
async function load(userId = 'u1') {
  vi.resetModules();
  const store = await import('../store');
  store.appState.value = { ...store.appState.value, id: userId };
  return (await import('./deckPins')).deckPins;
}

beforeEach(() => localStorage.clear());

describe('deck pins, by zone (2026-12-06)', () => {
  it('outlive the page: a pin taken now is there on the next visit', async () => {
    (await load())('analyser').add('d1');
    expect([...(await load())('analyser')]).toEqual(['d1']);
  });

  it('are one live set per zone, shared by every screen of it', async () => {
    const deckPins = await load();
    expect(deckPins('analyser')).toBe(deckPins('analyser'));
    deckPins('analyser').add('d1');
    expect(deckPins('trending').has('d1')).toBe(false);
    expect(deckPins('newCard').has('d1')).toBe(false);
    expect(deckPins('transcription').has('d1')).toBe(false);
  });

  it("are each local user's own", async () => {
    (await load('u1'))('newCard').add('d1');
    expect((await load('u2'))('newCard').size).toBe(0);
    expect([...(await load('u1'))('newCard')]).toEqual(['d1']);
  });

  it('forget a pin taken off, and leave no key once none is left', async () => {
    const pins = (await load())('trending');
    pins.add('d1');
    pins.delete('d1');
    expect((await load())('trending').size).toBe(0);
    expect(Object.keys(localStorage).some(k => k.startsWith('cadence_deck_pins_'))).toBe(false);
  });

  it('read an unreadable value as no pins rather than failing', async () => {
    localStorage.setItem('cadence_deck_pins_analyser:u1', '{oops');
    expect((await load())('analyser').size).toBe(0);
  });
});
