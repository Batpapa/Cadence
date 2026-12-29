import { beforeEach, describe, expect, it, vi } from 'vitest';

const app = vi.hoisted(() => ({ build: '', commit: '', dirty: false }));
const plugin = vi.hoisted(() => ({
  bundles: [] as { id: string; version: string; status: string }[],
  downloads: 0,
  applied: [] as string[],
}));
vi.mock('@capacitor/app', () => ({ App: { getInfo: async () => ({ build: '4' }) } }));
vi.mock('./updateOverlay', () => ({ showUpdateOverlay: () => ({ progress() {}, detail() {}, close() {} }) }));
vi.mock('../services/updateService', () => ({
  APP_BUILD: app, updateReady: { value: null }, storeUpdateAvailable: { value: false }, requireDriveFormat() {},
}));
vi.mock('@capgo/capacitor-updater', () => ({
  CapacitorUpdater: {
    list: async () => ({ bundles: plugin.bundles }),
    current: async () => ({ bundle: { id: 'builtin' } }),
    addListener: async () => ({ remove() {} }),
    notifyAppReady: async () => {},
    download: async ({ version }: { version: string }) => {
      const bundle = { id: `b${++plugin.downloads}`, version, status: 'pending' };
      plugin.bundles.push(bundle);
      return bundle;
    },
    set: async ({ id }: { id: string }) => { plugin.applied.push(plugin.bundles.find(b => b.id === id)!.version); },
  },
}));

const build = (builtAt: number) => `x-${builtAt.toString(36)}`;
let deployed: { build: string; commit: string; minNativeBuild: number } | null;

/** A page starting, on the version this device runs. */
async function start() {
  vi.resetModules();
  const ota = await import('./otaUpdate');
  vi.useFakeTimers();
  const done = ota.updateAtPageStart({} as HTMLElement);
  await vi.advanceTimersByTimeAsync(6000);
  await done;
  vi.useRealTimers();
  return ota;
}
/** The applied bundle never says it is ready: the plugin goes back to the
 *  previous one and deletes it. */
const rollBack = () => { plugin.bundles = []; };

beforeEach(() => {
  Object.assign(app, { build: build(1000), commit: 'mine', dirty: false });
  Object.assign(plugin, { bundles: [], downloads: 0, applied: [] });
  deployed = { build: build(2000), commit: 'new', minNativeBuild: 3 };
  const stored = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => stored.get(k) ?? null,
    setItem: (k: string, v: string) => { stored.set(k, v); },
    removeItem: (k: string) => { stored.delete(k); },
  });
  vi.stubGlobal('document', { querySelector: () => ({ href: 'https://example.org/' }) });
  vi.stubGlobal('fetch', async () => {
    if (!deployed) throw new TypeError('offline');
    const { minNativeBuild, ...rest } = deployed;
    return Response.json({ ...rest, version: '2', native: { bundle: 'b.zip', sha256: '', minNativeBuild } });
  });
});

describe('a page start', () => {
  it('stops applying a build that failed to start twice, until another is deployed', async () => {
    for (let i = 0; i < 4; i++) {
      (await start()).markAppReady(); // the version come back to starts well
      rollBack();
    }
    expect(plugin.applied).toEqual([build(2000), build(2000)]);
    expect(plugin.downloads).toBe(2);
    deployed = { build: build(3000), commit: 'newer', minNativeBuild: 3 };
    await start();
    expect(plugin.applied.at(-1)).toBe(build(3000));
  });

  it('forgets the failure of a build that then started', async () => {
    await start();
    Object.assign(app, { build: build(2000), commit: 'new' });
    (await start()).markAppReady();
    expect(localStorage.getItem('cadence.otaStarts')).toBeNull();
  });

  it('applies offline the bundle an earlier run downloaded', async () => {
    plugin.bundles = [{ id: 'kept', version: build(2000), status: 'success' }];
    deployed = null;
    await start();
    expect(plugin.applied).toEqual([build(2000)]);
    expect(plugin.downloads).toBe(0);
  });

  it.each([
    ['an older build', { build: build(500), commit: 'old', minNativeBuild: 3 }],
    ['the same code built again', { build: build(2000), commit: 'mine', minNativeBuild: 3 }],
    ['a build this app is too old for', { build: build(2000), commit: 'new', minNativeBuild: 5 }],
  ])('leaves %s alone', async (_, what) => {
    deployed = what;
    await start();
    expect(plugin.downloads).toBe(0);
    expect(plugin.applied).toEqual([]);
  });
});
