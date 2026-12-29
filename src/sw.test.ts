import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

// The service worker as it is shipped, run on a cache and a network of our own.

const SITE = 'https://example.org/Cadence/';
const SHELL_HTML = '<script src="main.js"></script><link href="app.css">';

type Answer = Response | 'offline' | 'silent';
let answers: Record<string, () => Answer>;
let kept: Map<string, string>;
let listeners: Record<string, (e: unknown) => void>;

const TOOL_HTML = '<script src="../tool.js"></script>';
const urlOf = (r: string | { url: string }) => (typeof r === 'string' ? new URL(r, SITE).href : r.url);

function start(): void {
  const cache = {
    put: async (r: string | { url: string }, res: Response) => { const body = await res.text(); kept.set(urlOf(r), body); },
    match: async (r: string | { url: string }, { ignoreSearch = false } = {}) => {
      const url = urlOf(r);
      const key = [...kept.keys()].find(k => k === url || (ignoreSearch && k.split('?')[0] === url.split('?')[0]));
      return key === undefined ? undefined : new Response(kept.get(key));
    },
    delete: async () => false,
    addAll: async (urls: string[]) => { for (const u of urls) await cache.put(u, await network(u)); },
  };
  const network = async (r: string | { url: string }): Promise<Response> => {
    const answer = answers[urlOf(r).slice(SITE.length)]?.() ?? new Response('', { status: 404 });
    if (answer === 'offline') throw new TypeError('Failed to fetch');
    return answer === 'silent' ? new Promise(() => {}) : answer;
  };
  listeners = {};
  vm.runInNewContext(readFileSync('src/sw.js', 'utf8'), {
    URL, Response, setTimeout, clearTimeout,
    Request: class { url: string; constructor(url: string) { this.url = url; } },
    caches: { open: async () => cache, match: cache.match, keys: async () => ['cadence-v2'], delete: async () => true },
    fetch: network,
    self: {
      location: new URL('sw.js', SITE),
      addEventListener: (name: string, fn: (e: unknown) => void) => { listeners[name] = fn; },
      skipWaiting: async () => {}, clients: { claim() {} },
    },
  });
}

async function install(): Promise<void> {
  let done: Promise<unknown> = Promise.resolve();
  listeners.install!({ waitUntil: (p: Promise<unknown>) => { done = p; } });
  await done;
}

/** What a request gets from the worker, 'untouched' when it leaves it alone. */
async function ask(file: string, mode = 'no-cors'): Promise<string> {
  let answer: Promise<Response> | null = null;
  listeners.fetch!({ request: { url: SITE + file, method: 'GET', mode }, respondWith: (p: Promise<Response>) => { answer = p; } });
  if (!answer) return 'untouched';
  const text = await (answer as Promise<Response>).then(r => r.text());
  await new Promise(r => setImmediate(r));
  return text;
}

beforeEach(async () => {
  kept = new Map();
  answers = { '': () => new Response(SHELL_HTML), 'main.js': () => new Response('main'), 'app.css': () => new Response('') };
  start();
  await install();
});
afterEach(() => { vi.useRealTimers(); });

it('opens offline after one visit, at any address of the app', async () => {
  answers = {};
  answers[''] = answers['main.js'] = answers['?mode=recovery'] = () => 'offline';
  expect(await ask('', 'navigate')).toBe(SHELL_HTML);
  expect(await ask('?mode=recovery', 'navigate')).toBe(SHELL_HTML);
  expect(await ask('main.js')).toBe('main');
});

it('never shows the app in place of a page of its own: its scripts would not be found there', async () => {
  answers['TuneAnalyser/'] = () => new Response(TOOL_HTML);
  expect(await ask('TuneAnalyser/', 'navigate')).toBe(TOOL_HTML);
  answers['Trending/'] = () => 'offline';
  expect(await ask('Trending/', 'navigate')).not.toBe(SHELL_HTML);
  answers['TuneAnalyser/?lang=fr'] = () => 'offline';
  expect(await ask('TuneAnalyser/?lang=fr', 'navigate')).toBe(TOOL_HTML);
});

it('takes the page of a new version from the network, and keeps it', async () => {
  answers[''] = () => new Response('new page');
  expect(await ask('', 'navigate')).toBe('new page');
  expect(kept.get(SITE)).toBe('new page');
});

it('shows the copy kept rather than an error page of the host', async () => {
  for (const status of [503, 404]) {
    answers[''] = () => new Response('unavailable', { status });
    expect(await ask('', 'navigate')).toBe(SHELL_HTML);
  }
});

it('waits three seconds for a network that says nothing, then shows the copy kept', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  start();
  answers[''] = () => 'silent';
  let shown = '';
  void ask('', 'navigate').then(text => { shown = text; });
  await vi.advanceTimersByTimeAsync(2900);
  expect(shown).toBe('');
  await vi.advanceTimersByTimeAsync(200);
  await vi.waitFor(() => expect(shown).toBe(SHELL_HTML));
});

it('never touches the update check: version.json, and the page it reads', async () => {
  expect(await ask('version.json')).toBe('untouched');
  expect(await ask('', 'cors')).toBe('untouched');
});
