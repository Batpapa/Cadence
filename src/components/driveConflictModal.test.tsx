// @vitest-environment jsdom
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from 'preact';
import type { AppState } from '../types';

// The conflict window promises that the version set aside is kept as a
// snapshot: on a device with no room for one, that is said, and the choice
// asked again, while both versions are still there (2026-12-29).

const { snapshots, applied } = vi.hoisted(() => ({ snapshots: { fit: true, taken: [] as string[] }, applied: [] as string[] }));
vi.mock('../services/snapshotService', async (orig) => ({
  ...(await orig<typeof import('../services/snapshotService')>()),
  saveSnapshot: async (_id: string, reason: string) => { snapshots.taken.push(reason); return snapshots.fit; },
}));
vi.mock('../services/driveService', async (orig) => ({
  ...(await orig<typeof import('../services/driveService')>()),
  setConflictPending: () => {},
  adoptDriveVersionAsBase: () => { applied.push('local'); },
  markSyncedAfterApply: () => { applied.push('drive'); },
  syncToCloud: () => {},
  manualSync: async () => {},
}));
vi.mock('../store', async (orig) => ({
  ...(await orig<typeof import('../store')>()),
  applyFromDrive: async () => {},
}));

const { ModalHost, closeAllModals } = await import('./modal');
const { showDriveConflictModal } = await import('./driveConflictModal');
const { emptyState } = await import('../services/migration');
const { appState } = await import('../store');

const wait = (ms = 20) => new Promise(r => setTimeout(r, ms));
const text = () => document.body.textContent ?? '';
const press = async (label: string) => {
  Array.from(document.querySelectorAll('button')).filter(b => b.textContent === label).at(-1)!.click();
  await wait();
};
const choose = async (side: 0 | 1) => { document.querySelectorAll<HTMLElement>('[role=radio]')[side]!.click(); await wait(); await press('Confirm'); };

beforeAll(() => {
  window.matchMedia ??= (() => ({ matches: false, addEventListener() {}, removeEventListener() {} })) as never;
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
  render(<ModalHost />, document.body.appendChild(document.createElement('div')));
});
beforeEach(async () => {
  closeAllModals();
  snapshots.fit = true; snapshots.taken.length = 0; applied.length = 0;
  await wait();
  showDriveConflictModal({ ...emptyState(), name: 'On Drive' } as AppState, 1, 'v2');
  await wait();
});

describe('the Drive conflict window', () => {
  it('says the settings that differ in words, not as field names and JSON', async () => {
    closeAllModals();
    await wait();
    const here = { ...appState.value };
    showDriveConflictModal({
      ...here, language: here.language === 'fr' ? 'en' : 'fr', weightByImportance: !here.weightByImportance, rootDeckIds: ['x'],
    } as AppState, 1, 'v2');
    await wait();
    await press('See differences');
    expect(text()).toMatch(/Weight by importance : (yes here, no|no here, yes) on Drive/);
    expect(text()).toMatch(/Language : (English here, Français|Français here, English) on Drive/);
    expect(text()).toContain('Decks : not the same ones on the home page');
    expect(text()).not.toMatch(/weightByImportance|rootDeckIds|currentProfileId|"/);
  });

  for (const [side, reason, done] of [[0, 'conflict-keep-local', 'local'], [1, 'conflict-use-drive', 'drive']] as const) {
    it(`takes one snapshot, then keeps the ${done} version`, async () => {
      await choose(side);
      expect(snapshots.taken).toEqual([reason]);
      expect(applied).toEqual([done]);
      expect(text()).toBe('');
    });

    it(`asks before losing the other version for the ${done} one, and nothing is done until then`, async () => {
      snapshots.fit = false;
      await choose(side);
      expect(applied).toEqual([]);
      expect(text()).toContain('it will be lost');
      await press('Cancel');
      expect(applied).toEqual([]);
      expect(document.querySelectorAll('[role=radio]')).toHaveLength(2);
      await press('Confirm');
      await press('Confirm');
      expect(applied).toEqual([done]);
      expect(text()).toBe('');
    });
  }
});
