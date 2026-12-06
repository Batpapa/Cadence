// @vitest-environment jsdom
// deckSelector imports the store, and driveService reads localStorage at module
// evaluation — in a bare node environment the import throws before a single
// test runs. jsdom supplies the storage; nothing here touches it.
import { describe, expect, it } from 'vitest';
import { showsPin } from './deckSelector';

// Each deck in the deck choice is ticked or not, for this card, and pinned or
// not — a pinned deck comes back ticked next time. Since 2026-12-06 they are
// two independent controls (the user): the box is a plain checkbox, and the
// pin a button beside it. Unticking a pinned deck leaves its pin alone: a
// one-off untick is not something to remember.

describe('deck choice: when a row shows its pin', () => {
  it('shows none on a deck neither ticked nor pinned: it would mean nothing yet', () => {
    expect(showsPin(false, false)).toBe(false);
  });

  it('shows it once the deck is ticked, to pin it', () => {
    expect(showsPin(true, false)).toBe(true);
  });

  // The case the user asked for: a pinned deck unticked for this one card
  // keeps its pin, and the pin stays in view so it can still be taken off.
  it('keeps it in view on a pinned deck unticked for this card', () => {
    expect(showsPin(false, true)).toBe(true);
    expect(showsPin(true, true)).toBe(true);
  });
});
