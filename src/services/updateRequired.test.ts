import { describe, it, expect, vi, beforeEach } from 'vitest';
import { SCHEMA_VERSION } from './schemaVersion';

// ── An update this code may not go without (updateRequired.ts) ───────────────

vi.mock('./driveService', () => ({ blockDriveForUpdate: vi.fn() }));
vi.mock('./updateService', () => ({ checkForUpdateNow: vi.fn() }));

class MemoryStorage {
  private map = new Map<string, string>();
  getItem(k: string): string | null { return this.map.get(k) ?? null; }
  setItem(k: string, v: string): void { this.map.set(k, String(v)); }
  removeItem(k: string): void { this.map.delete(k); }
}

const KEY = 'cadence_update_required';
let storage: MemoryStorage;
let m: typeof import('./updateRequired');
const flush = () => new Promise(r => setTimeout(r, 0));

beforeEach(async () => {
  storage = new MemoryStorage();
  vi.stubGlobal('localStorage', storage);
  vi.resetModules();
  vi.clearAllMocks();
  m = await import('./updateRequired');
});

// The test build (vitest.config.ts) is « test », made at parseInt('test', 36).
const BUILT = parseInt('test', 36);

describe('mustUpdate', () => {
  const build = (at: number, dirty = false) => ({ build: `abc1234-${at.toString(36)}`, dirty });

  it('for a newer state version, and only a newer one', () => {
    expect(m.mustUpdate({ schema: 13 }, build(1), 12)).toBe(true);
    expect(m.mustUpdate({ schema: 12 }, build(1), 12)).toBe(false);
    expect(m.mustUpdate({ schema: 11 }, build(1), 12)).toBe(false);
    expect(m.mustUpdate({}, build(1), 12)).toBe(false);
  });

  it('for the manual lever: a build made before it', () => {
    expect(m.mustUpdate({ minBuiltAt: 1000 }, build(999), 12)).toBe(true);
    expect(m.mustUpdate({ minBuiltAt: 1000 }, build(1000), 12)).toBe(false);
    expect(m.mustUpdate({ minBuiltAt: 1000 }, build(5000), 12)).toBe(false);
  });

  it('never holds a development build by the lever, only by newer data', () => {
    expect(m.mustUpdate({ minBuiltAt: 1000 }, build(1, true), 12)).toBe(false);
    expect(m.mustUpdate({ schema: 13 }, build(1, true), 12)).toBe(true);
  });

  it('reads the time ending a build id', () => {
    expect(m.builtAt(`abc1234-${(123456789).toString(36)}`)).toBe(123456789);
  });
});

describe('requireForDeployed', () => {
  it('a deploy writing a newer state: required, kept, and Drive stopped', async () => {
    m.requireForDeployed({ schemaVersion: SCHEMA_VERSION + 1 });
    expect(m.updateRequired.value).toBe(true);
    expect(JSON.parse(storage.getItem(KEY)!)).toEqual({ schema: SCHEMA_VERSION + 1 });
    await flush();
    const drive = await import('./driveService');
    const update = await import('./updateService');
    expect(drive.blockDriveForUpdate).toHaveBeenCalledTimes(1);
    expect(update.checkForUpdateNow).toHaveBeenCalledTimes(1);
  });

  it('a deploy at this version, or one from before the field existed: nothing, and nothing kept', () => {
    m.requireForDeployed({ schemaVersion: SCHEMA_VERSION });
    m.requireForDeployed({});
    expect(m.updateRequired.value).toBe(false);
    expect(storage.getItem(KEY)).toBeNull();
  });

  it('the manual lever: a build made before it must update', () => {
    m.requireForDeployed({ schemaVersion: SCHEMA_VERSION, minBuiltAt: BUILT + 1 });
    expect(m.updateRequired.value).toBe(true);
    expect(JSON.parse(storage.getItem(KEY)!)).toEqual({ schema: SCHEMA_VERSION, minBuiltAt: BUILT + 1 });
  });

  it('drops what an earlier page kept once the code running is recent enough', () => {
    storage.setItem(KEY, JSON.stringify({ schema: SCHEMA_VERSION, minBuiltAt: BUILT - 1 }));
    m.requireForDeployed({ schemaVersion: SCHEMA_VERSION });
    expect(storage.getItem(KEY)).toBeNull();
    expect(m.updateRequired.value).toBe(false);
  });

  it('keeps a newer state met in data, whatever the deploy says', () => {
    m.requireForData(SCHEMA_VERSION + 2);
    m.requireForDeployed({ schemaVersion: SCHEMA_VERSION });
    expect(JSON.parse(storage.getItem(KEY)!).schema).toBe(SCHEMA_VERSION + 2);
    expect(m.updateRequired.value).toBe(true);
  });

  it('ignores what is not a number', () => {
    m.requireForDeployed({ schemaVersion: '99', minBuiltAt: 'tomorrow' });
    expect(m.updateRequired.value).toBe(false);
  });
});

describe('requireForData', () => {
  it('data from a newer Cadence: required, and Drive stopped once', async () => {
    m.requireForData(SCHEMA_VERSION + 1);
    m.requireForData(SCHEMA_VERSION + 1);
    expect(m.updateRequired.value).toBe(true);
    await flush();
    expect((await import('./driveService')).blockDriveForUpdate).toHaveBeenCalledTimes(1);
  });
});

describe('initUpdateRequired', () => {
  it('holds from the start what an earlier page learnt — offline, before any check', () => {
    storage.setItem(KEY, JSON.stringify({ schema: SCHEMA_VERSION + 1 }));
    m.initUpdateRequired();
    expect(m.updateRequired.value).toBe(true);
  });

  it('a corrupt entry is no requirement', () => {
    storage.setItem(KEY, '{nope');
    m.initUpdateRequired();
    expect(m.updateRequired.value).toBe(false);
  });
});

describe('files from a newer Cadence: refused, with their reason', () => {
  it('a card package', async () => {
    const { parseCardPackageFromText } = await import('./importExport');
    const text = JSON.stringify({ schemaVersion: SCHEMA_VERSION + 1, cards: [{ id: 'a', name: 'A' }] });
    expect(() => parseCardPackageFromText(text)).toThrow(m.NewerVersionError);
    // The current version and older still come in.
    expect(parseCardPackageFromText(JSON.stringify({ schemaVersion: SCHEMA_VERSION, cards: [{ id: 'a', name: 'A' }] }))).toHaveLength(1);
  });

  it('a backup, in JSON or as an archive', async () => {
    const { parseBackup } = await import('./fullBackup');
    const { buildZipBlob } = await import('./zip');
    const state = { schemaVersion: SCHEMA_VERSION + 1, cards: {}, profiles: {} };
    await expect(parseBackup(new File([JSON.stringify(state)], 'b.cdb'))).rejects.toThrow(m.NewerVersionError);
    const { BACKUP_DATA_ENTRY } = await import('./fullBackup');
    const zip = await buildZipBlob([{ name: BACKUP_DATA_ENTRY, data: JSON.stringify(state) }]);
    await expect(parseBackup(new File([zip], 'b.cdbf'))).rejects.toThrow(m.NewerVersionError);
  });

  it('an analysis: its package format, or the state version it was written in', async () => {
    const { importSessionFile } = await import('./sessionShareService');
    const { buildZipBlob } = await import('./zip');
    const pkg = async (data: object) => new File([await buildZipBlob([{ name: 'analysis.json', data: JSON.stringify(data) }])], 'a.cds');
    const session = { name: 'x', annotations: [] };
    await expect(importSessionFile(await pkg({ schemaVersion: 2, stateSchemaVersion: SCHEMA_VERSION + 1, session, audioMimeType: null }), false, null)).rejects.toThrow(m.NewerVersionError);
    await expect(importSessionFile(await pkg({ schemaVersion: 4, session, audioMimeType: null }), false, null)).rejects.toThrow(m.NewerVersionError);
    // The format of several (2026-12-16): the same two reasons.
    const set = async (data: object) => new File([await buildZipBlob([{ name: 'analyses.json', data: JSON.stringify(data) }])], 's.cds');
    await expect(importSessionFile(await set({ schemaVersion: 3, stateSchemaVersion: SCHEMA_VERSION + 1, folders: [], analyses: [] }), false, null)).rejects.toThrow(m.NewerVersionError);
    await expect(importSessionFile(await set({ schemaVersion: 4, folders: [], analyses: [] }), false, null)).rejects.toThrow(m.NewerVersionError);
  });

  it('says so in words, for a file and for a share', async () => {
    const { describeFailure } = await import('./networkRequest');
    const { shareFailure } = await import('./shareService');
    const { t } = await import('./i18nService');
    const e = new m.NewerVersionError(SCHEMA_VERSION + 1);
    expect(describeFailure(e, () => 'other')).toBe(t('updateRequired.newerFile'));
    expect(shareFailure(e)).toBe(t('updateRequired.newerShare'));
  });
});

describe('after the review (2026-12-11)', () => {
  it('no newer version deployed than this one: the screen says it is not out yet', () => {
    m.requireForData(SCHEMA_VERSION + 1);
    m.requireForDeployed({ schemaVersion: SCHEMA_VERSION });
    expect(m.updateRequired.value).toBe(true);
    expect(m.updateNotYetOut.value).toBe(true);
    m.requireForDeployed({ schemaVersion: SCHEMA_VERSION + 1 });
    expect(m.updateNotYetOut.value).toBe(false);
  });

  it('the manual lever never holds a build of the deployed commit itself', () => {
    m.requireForDeployed({ schemaVersion: SCHEMA_VERSION, minBuiltAt: BUILT + 1, commit: __APP_VERSION__.commit });
    expect(m.updateRequired.value).toBe(false);
    m.requireForDeployed({ schemaVersion: SCHEMA_VERSION, minBuiltAt: BUILT + 1, commit: 'other' });
    expect(m.updateRequired.value).toBe(true);
  });

  it('work under way holds the screen back, until its end', () => {
    const a = m.holdUpdate();
    const b = m.holdUpdate();
    expect(m.updateHeld.value).toBe(true);
    a(); a();
    expect(m.updateHeld.value).toBe(true);
    b();
    expect(m.updateHeld.value).toBe(false);
  });

  it('a take holds it from its first step to its last', async () => {
    const { signal } = await import('@preact/signals');
    const phase = signal<'idle' | 'recording' | 'stopped'>('idle');
    m.holdUpdateWhile(phase, p => p !== 'idle');
    expect(m.updateHeld.value).toBe(false);
    phase.value = 'recording';
    phase.value = 'stopped';
    expect(m.updateHeld.value).toBe(true);
    phase.value = 'idle';
    expect(m.updateHeld.value).toBe(false);
  });

  it('a newer Cadence that ran on this device: required at the start', () => {
    storage.setItem('cadence_state_schema', String(SCHEMA_VERSION + 1));
    m.initUpdateRequired();
    expect(m.updateRequired.value).toBe(true);
  });

  it('this one is the newest yet: it says so for the older ones', () => {
    storage.setItem('cadence_state_schema', String(SCHEMA_VERSION - 1));
    m.initUpdateRequired();
    expect(m.updateRequired.value).toBe(false);
    expect(storage.getItem('cadence_state_schema')).toBe(String(SCHEMA_VERSION));
  });
});

describe('after the browser test (2026-12-11)', () => {
  it('version.json read first, newer data met after: not out yet all the same', () => {
    m.requireForDeployed({ schemaVersion: SCHEMA_VERSION });
    expect(m.updateNotYetOut.value).toBe(false);
    m.requireForData(SCHEMA_VERSION + 1);
    expect(m.updateRequired.value).toBe(true);
    expect(m.updateNotYetOut.value).toBe(true);
  });

  it('newer data met before any version.json was read: nothing said yet', () => {
    m.requireForData(SCHEMA_VERSION + 1);
    expect(m.updateNotYetOut.value).toBe(false);
  });
});

describe('a backup checked before the replace question', () => {
  it('refuses a newer one from its data alone, and says nothing of any other', async () => {
    const { checkBackup, BACKUP_DATA_ENTRY } = await import('./fullBackup');
    const { buildZipBlob } = await import('./zip');
    const newer = { schemaVersion: SCHEMA_VERSION + 1, cards: {}, profiles: {} };
    await expect(checkBackup(new File([JSON.stringify(newer)], 'b.cdb'))).rejects.toThrow(m.NewerVersionError);
    const zip = await buildZipBlob([{ name: BACKUP_DATA_ENTRY, data: JSON.stringify(newer) }]);
    await expect(checkBackup(new File([zip], 'b.cdbf'))).rejects.toThrow(m.NewerVersionError);
    await expect(checkBackup(new File([JSON.stringify({ ...newer, schemaVersion: SCHEMA_VERSION })], 'b.cdb'))).resolves.toEqual({ damaged: false });
    await expect(checkBackup(new File(['not json'], 'b.cdb'))).resolves.toEqual({ damaged: false });
  });
});

it('work held by holdUpdateDuring lets the screen go when it ends, failed or not', async () => {
  let done!: () => void;
  const work = m.holdUpdateDuring(() => new Promise<void>(r => { done = r; }));
  expect(m.updateHeld.value).toBe(true);
  done(); await work;
  expect(m.updateHeld.value).toBe(false);
  await expect(m.holdUpdateDuring(async () => { throw new Error('no'); })).rejects.toThrow('no');
  expect(m.updateHeld.value).toBe(false);
});
