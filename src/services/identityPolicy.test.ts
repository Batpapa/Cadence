import { describe, it, expect } from 'vitest';
import {
  decideLayout, mayMigrate, decideFirstConnect, decideChosen, isValidUserId,
  type FirstConnectInputs,
} from './identityPolicy';

const A = '11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const B = '22222222-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const X = '33333333-cccc-4ccc-8ccc-cccccccccccc';

describe('isValidUserId', () => {
  it('takes the ids Cadence draws', () => {
    expect(isValidUserId(crypto.randomUUID())).toBe(true);
  });
  it('refuses what could break a query, a database name or a key', () => {
    for (const bad of ['', 'short', "a'b-cdefgh", 'abc def ghi', 'x'.repeat(101), null, 42, undefined]) {
      expect(isValidUserId(bad)).toBe(false);
    }
  });
});

describe('decideLayout — where the bound data file is', () => {
  const at = (location: Parameters<typeof decideLayout>[0]['location'], localUserIds = [A]) =>
    decideLayout({ location, localId: A, localUserIds });

  it('at the root: this device migrates it under its own id', () => {
    expect(at({ kind: 'root' })).toEqual({ action: 'migrate' });
  });
  it('under this device\'s id: only the companion folder to check', () => {
    expect(at({ kind: 'identity', id: A, folderId: 'f' })).toEqual({ action: 'converge', folderId: 'f' });
  });
  it('under another id unknown here: this device takes that id', () => {
    expect(at({ kind: 'identity', id: X, folderId: 'f' })).toEqual({ action: 'rename', id: X });
  });
  it('under the id of another user of this device: nothing automatic', () => {
    expect(at({ kind: 'identity', id: B, folderId: 'f' }, [A, B])).toEqual({ action: 'duplicate', id: B });
  });
  it('anywhere else (moved by hand, metadata not ours): nothing, never an identity', () => {
    expect(at({ kind: 'elsewhere' })).toEqual({ action: 'none' });
  });
});

describe('mayMigrate', () => {
  it('on an account with nothing else', () => {
    expect(mayMigrate({ identities: 0, otherDataFiles: 0 })).toBe(true);
  });
  it('not while one identity per account is the rule and one exists', () => {
    expect(mayMigrate({ identities: 1, otherDataFiles: 0 })).toBe(false);
  });
  it('not beside another data file (duplicates left by an old bug)', () => {
    expect(mayMigrate({ identities: 0, otherDataFiles: 1 })).toBe(false);
  });
});

describe('decideFirstConnect', () => {
  const inputs = (over: Partial<FirstConnectInputs> = {}): FirstConnectInputs => ({
    account: { identities: [], rootFiles: [] },
    localId: A,
    otherLocalUserIds: [],
    localUsersByFileId: {},
    ...over,
  });

  it('an empty account: create this user there', () => {
    expect(decideFirstConnect(inputs())).toEqual({ action: 'create' });
  });

  it('one identity unknown here: bind to it, taking its id', () => {
    expect(decideFirstConnect(inputs({ account: { identities: [{ id: X, fileId: 'fx' }], rootFiles: [] } })))
      .toEqual({ action: 'bind', fileId: 'fx', identity: X });
  });

  it('this very user\'s identity: a reconnection', () => {
    expect(decideFirstConnect(inputs({ account: { identities: [{ id: A, fileId: 'fa' }], rootFiles: [] } })))
      .toEqual({ action: 'bind', fileId: 'fa', identity: A });
  });

  it('an identity that is another user of this device: refused', () => {
    expect(decideFirstConnect(inputs({
      account: { identities: [{ id: B, fileId: 'fb' }], rootFiles: [] },
      otherLocalUserIds: [B],
    }))).toEqual({ action: 'on_device', userId: B });
  });

  it('an identity whose file another local user is bound to: refused, that user named', () => {
    expect(decideFirstConnect(inputs({
      account: { identities: [{ id: X, fileId: 'fx' }], rootFiles: [] },
      otherLocalUserIds: [B],
      localUsersByFileId: { fx: B },
    }))).toEqual({ action: 'on_device', userId: B });
  });

  it('an identity AND files left at the root: the identity, the root files untouched', () => {
    expect(decideFirstConnect(inputs({ account: { identities: [{ id: X, fileId: 'fx' }], rootFiles: ['r1', 'r2'] } })))
      .toEqual({ action: 'bind', fileId: 'fx', identity: X });
  });

  it('an identity folder with no data file counts for nothing', () => {
    expect(decideFirstConnect(inputs({ account: { identities: [{ id: X, fileId: null }], rootFiles: [] } })))
      .toEqual({ action: 'create' });
  });

  it('a single file still at the root: bind, no identity yet', () => {
    expect(decideFirstConnect(inputs({ account: { identities: [], rootFiles: ['r'] } })))
      .toEqual({ action: 'bind', fileId: 'r', identity: null });
  });

  it('a root file another local user is bound to: refused (what « Connecter quand même » allowed)', () => {
    expect(decideFirstConnect(inputs({
      account: { identities: [], rootFiles: ['r'] },
      otherLocalUserIds: [B],
      localUsersByFileId: { r: B },
    }))).toEqual({ action: 'on_device', userId: B });
  });

  it('a root file this same user is bound to: a reconnection', () => {
    expect(decideFirstConnect(inputs({ account: { identities: [], rootFiles: ['r'] }, localUsersByFileId: { r: A } })))
      .toEqual({ action: 'bind', fileId: 'r', identity: null });
  });

  it('a user of this device who disconnected from this account: its one data set is theirs, refused', () => {
    expect(decideFirstConnect(inputs({
      account: { identities: [{ id: X, fileId: 'fx' }], rootFiles: [] },
      otherLocalUserIds: [B],
      disconnectedSameAccount: [B],
    }))).toEqual({ action: 'on_device', userId: B });
    expect(decideFirstConnect(inputs({
      account: { identities: [], rootFiles: ['r'] },
      otherLocalUserIds: [B],
      disconnectedSameAccount: [B],
    }))).toEqual({ action: 'on_device', userId: B });
  });

  it('…but not when that data set is this user\'s own identity, nor on an empty account', () => {
    expect(decideFirstConnect(inputs({
      account: { identities: [{ id: A, fileId: 'fa' }], rootFiles: [] },
      otherLocalUserIds: [B],
      disconnectedSameAccount: [B],
    }))).toEqual({ action: 'bind', fileId: 'fa', identity: A });
    expect(decideFirstConnect(inputs({ otherLocalUserIds: [B], disconnectedSameAccount: [B] }))).toEqual({ action: 'create' });
  });

  it('several root files (duplicates): the person chooses', () => {
    expect(decideFirstConnect(inputs({ account: { identities: [], rootFiles: ['r1', 'r2'] } })))
      .toEqual({ action: 'choose', fileIds: ['r1', 'r2'] });
  });

  it('several identities: the person chooses', () => {
    expect(decideFirstConnect(inputs({ account: { identities: [{ id: X, fileId: 'fx' }, { id: B, fileId: 'fb' }], rootFiles: [] } })))
      .toEqual({ action: 'choose', fileIds: ['fx', 'fb'] });
  });
});

describe('decideChosen — after picking among several', () => {
  const inputs: FirstConnectInputs = {
    account: { identities: [{ id: X, fileId: 'fx' }, { id: B, fileId: 'fb' }], rootFiles: ['r'] },
    localId: A,
    otherLocalUserIds: [B],
    localUsersByFileId: {},
  };
  it('a free identity: bind with it', () => {
    expect(decideChosen('fx', inputs)).toEqual({ action: 'bind', fileId: 'fx', identity: X });
  });
  it('an identity on this device: refused', () => {
    expect(decideChosen('fb', inputs)).toEqual({ action: 'on_device', userId: B });
  });
  it('a root file: bind, no identity', () => {
    expect(decideChosen('r', inputs)).toEqual({ action: 'bind', fileId: 'r', identity: null });
  });
});
