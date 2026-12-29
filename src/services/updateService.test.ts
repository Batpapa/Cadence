// @vitest-environment jsdom
// @vitest-environment-options { "url": "https://example.org/Cadence/" }
import { beforeEach, describe, expect, it, vi } from 'vitest';

/** This page's build is commit `test`, build `test` (vitest.config.ts). */
const DEPLOYED = { version: '2026.12.29', commit: 'new1234', dirty: false, build: 'new1234-b', assets: ['main.new.js', 'app.new.css'], files: ['main.new.js', 'app.new.css', 'player.js'] };
const OLD_SHELL = '<script defer="defer" src="main.old.js"></script>';
const NEW_SHELL = '<link href="app.new.css" rel="stylesheet"><script defer="defer" src="main.new.js"></script>';
const at = (file: string) => new URL(file, location.href).href;

/** One cache, as sw.js fills it: what the page fetches of its own site is kept. */
let kept: Map<string, string>;
let deployed: object;
let refused: string[];
let shell: string;

beforeEach(() => {
  vi.resetModules();
  localStorage.clear();
  kept = new Map([['./', OLD_SHELL], ['main.old.js', ''], ['player.js', ''], ['score.old.js', '']].map(([f, b]) => [at(f!), b!]));
  refused = [];
  shell = NEW_SHELL;
  const cache = {
    match: async (r: string | Request) => { const url = typeof r === 'string' ? at(r) : r.url; return kept.has(url) ? new Response(kept.get(url)) : undefined; },
    keys: async () => [...kept.keys()].map(url => new Request(url)),
    delete: async (r: Request) => kept.delete(r.url),
    put: async (r: string, res: Response) => { kept.set(at(r), await res.text()); },
  };
  vi.stubGlobal('caches', { keys: async () => ['cadence-v2'], open: async () => cache, match: cache.match });
  Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: { controller: {} } });
  vi.stubGlobal('fetch', vi.fn(async (r: string) => {
    if (r === './version.json') return Response.json(deployed);
    const url = at(r);
    if (refused.some(f => url.endsWith(f))) return new Response('', { status: 503 });
    if (!url.endsWith('/')) kept.set(url, '');
    return new Response(url.endsWith('/') ? shell : '');
  }));
});

/** Runs a check against that deploy, and gives what it offers. */
async function check(what: object) {
  deployed = { ...DEPLOYED, ...what };
  const service = await import('./updateService');
  service.initUpdateCheck();
  window.dispatchEvent(new Event('online'));
  await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
  await new Promise(r => setTimeout(r, 20));
  return service;
}

const has = (file: string) => kept.has(at(file));

// jsdom cannot reload, and says so in the log: that is applyUpdate's last step.

describe('the update check', () => {
  it('offers another code once its boot files are here, and deletes nothing', async () => {
    const { updateReady } = await check({});
    expect(updateReady.value?.commit).toBe('new1234');
    expect(has('main.new.js') && has('main.old.js') && has('score.old.js')).toBe(true);
  });

  it('offers nothing when a boot file did not come', async () => {
    refused = ['app.new.css'];
    expect((await check({})).updateReady.value).toBeNull();
  });

  it('neither offers nor prunes the same code built again', async () => {
    const { updateReady } = await check({ commit: 'test' });
    expect(updateReady.value).toBeNull();
    expect(has('main.old.js')).toBe(true);
    expect(has('main.new.js')).toBe(false);
  });

  it('puts the new page in place of the old one when the update is applied, not before', async () => {
    const { applyUpdate } = await check({});
    expect(kept.get(at('./'))).toBe(OLD_SHELL);
    applyUpdate();
    await vi.waitFor(() => expect(kept.get(at('./'))).toBe(shell));
  });

  it('never stores a page that is not of the build offered', async () => {
    shell = 'a page of yet another build';
    const { applyUpdate, updateReady } = await check({});
    expect(updateReady.value).not.toBeNull();
    applyUpdate();
    await new Promise(r => setTimeout(r, 20));
    expect(kept.get(at('./'))).toBe(OLD_SHELL);
  });

  it('brings over what the device used of the build before, and only that', async () => {
    const mine = { commit: 'test', build: 'test' };
    // The player had been opened (its file is here), the score never.
    localStorage.setItem('cadence.buildParts', JSON.stringify({ files: ['main.old.js', 'player.js', 'score.gone.js'], parts: [['player.tsx', 1], ['score.tsx', 2]] }));
    const files = ['main.new.js', 'app.new.css', 'player.new.js', 'player.wasm', 'score.new.js'];
    const parts = [['player.tsx', 2, 3], ['score.tsx', 4]];
    refused = ['player.wasm'];
    await check({ ...mine, files, parts });
    expect(has('player.js')).toBe(true); // not to be had yet: nothing is dropped
    refused = [];
    vi.resetModules();
    await check({ ...mine, files, parts });
    expect(has('player.new.js') && has('player.wasm')).toBe(true);
    expect(has('score.new.js') || has('player.js')).toBe(false);
  });

  it('prunes what the running build no longer ships, never the shell', async () => {
    await check({ commit: 'test', build: 'test' });
    expect(has('main.old.js') || has('score.old.js')).toBe(false);
    expect(has('./') && has('player.js')).toBe(true);
  });

  const mine = { commit: 'test', build: 'test' };

  it('puts this build\'s page in place of an old one whose script it is about to delete', async () => {
    // The new version first opened at ./?mode=recovery: sw.js kept it there.
    kept.set(at('./?mode=recovery'), NEW_SHELL);
    await check(mine);
    expect(kept.get(at('./'))).toBe(NEW_SHELL);
    expect(has('./?mode=recovery')).toBe(true);
    expect(has('main.old.js')).toBe(false);
  });

  it('deletes nothing while the page kept is an old one that cannot be replaced', async () => {
    shell = 'a page of yet another build';
    await check(mine);
    expect(kept.get(at('./'))).toBe(OLD_SHELL);
    expect(has('main.old.js') && has('score.old.js')).toBe(true);
    // Done at the next check of the same page, once it can be.
    shell = NEW_SHELL;
    vi.setSystemTime(Date.now() + 24 * 3600_000);
    window.dispatchEvent(new Event('online'));
    await vi.waitFor(() => expect(has('main.old.js')).toBe(false));
    expect(kept.get(at('./'))).toBe(NEW_SHELL);
    vi.useRealTimers();
  });

  it('keeps a page of its own only while its files are here', async () => {
    kept.set(at('./'), NEW_SHELL);
    kept.set(at('./?mode=recovery'), OLD_SHELL);
    kept.set(at('Trending/'), '<script src="../main.new.js"></script>');
    kept.set(at('TuneAnalyser/'), '<script src="../analyser.old.js"></script>');
    kept.set(at('TuneAnalyser/index.html'), '<script src="../analyser.old.js"></script>');
    kept.set(at('Gone/'), '<script src="../main.new.js"></script>');
    await check({ ...mine, files: [...DEPLOYED.files, 'Trending/index.html', 'TuneAnalyser/index.html'] });
    expect(has('Trending/')).toBe(true);
    expect(has('TuneAnalyser/') || has('TuneAnalyser/index.html') || has('Gone/') || has('./?mode=recovery')).toBe(false);
  });
});
