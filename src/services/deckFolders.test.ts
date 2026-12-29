import { describe, it, expect } from 'vitest';
import { breakFolderLoops, deckPath, folderChainIds, folderPath } from './deckService';
import { normaliseState } from './stateNormalise';
import { emptyState } from './migration';
import type { AppState } from '../types';

function withFolders(): AppState {
  const user = emptyState();
  user.folders = {
    folk:  { id: 'folk',  name: 'Folk',  folderIds: ['reels'], deckIds: [] },
    reels: { id: 'reels', name: 'Reels', folderIds: [], deckIds: ['d1'] },
  };
  user.rootFolderIds = ['folk'];
  return user;
}

describe('folderChainIds', () => {
  it('lists a folder and its ancestors, outermost first', () => {
    expect(folderChainIds('reels', withFolders())).toEqual(['folk', 'reels']);
    expect(folderChainIds('folk', withFolders())).toEqual(['folk']);
  });

  it('is empty for the root and for a folder that no longer exists', () => {
    expect(folderChainIds(null, withFolders())).toEqual([]);
    expect(folderChainIds('gone', withFolders())).toEqual([]);
  });

  it('stops on a cycle instead of looping', () => {
    const user = withFolders();
    user.folders.reels!.folderIds = ['folk'];
    expect(folderChainIds('reels', user).length).toBeLessThanOrEqual(2);
  });
});

describe('breakFolderLoops', () => {
  const shape = (user: AppState) => ({
    root: user.rootFolderIds,
    ...Object.fromEntries(Object.values(user.folders).map(f => [f.id, f.folderIds])),
  });

  it('puts a folder that became its own child back at the root', () => {
    const user = withFolders();
    user.rootFolderIds = [];
    user.folders['folk']!.folderIds = ['reels', 'folk'];
    breakFolderLoops(user);
    expect(shape(user)).toEqual({ root: ['folk'], folk: ['reels'], reels: [] });
  });

  it('puts the outer folder back, one that went into its own sub-folder', () => {
    const user = withFolders();
    user.rootFolderIds = [];
    user.folders['reels']!.folderIds = ['folk'];
    breakFolderLoops(user);
    expect(shape(user)).toEqual({ root: ['folk'], folk: ['reels'], reels: [] });
  });

  it('adds no second place to a folder the root still holds', () => {
    const user = withFolders();
    user.folders['reels']!.folderIds = ['folk'];
    breakFolderLoops(user);
    expect(shape(user)).toEqual({ root: ['folk'], folk: ['reels'], reels: [] });
  });

  it('leaves everything else as it is, a folder found nowhere included', () => {
    const user = withFolders();
    user.folders['lost'] = { id: 'lost', name: 'Lost', folderIds: ['gone'], deckIds: [] };
    const before = structuredClone(user);
    breakFolderLoops(user);
    expect(user).toEqual(before);
  });

  it('runs on every state: the walks up the folders end, and the paths read right', () => {
    const user = withFolders();
    user.decks['d1'] = { id: 'd1', name: 'Kesh', entries: [] };
    user.rootFolderIds = [];
    user.folders['reels']!.folderIds = ['folk'];
    expect(folderPath('reels', user)).toBe('Folk / Reels');   // ends even before the repair
    normaliseState(user);
    expect(deckPath('d1', user)).toBe('Folk / Reels / Kesh');
    expect(folderPath('gone', user)).toBe('');
  });
});
