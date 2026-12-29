// @vitest-environment jsdom
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { signal } from '@preact/signals';

// TheSession's and irishtune.info's import dialogs, with a fake network: when
// the deck question is asked, what a closed dialog leaves behind, and what a
// late answer may still write.

const h = vi.hoisted(() => ({
  state: null as any,
  routes: [] as Array<[RegExp, (u: string) => Promise<Response>]>,
  asked: [] as string[],
  /** The device refuses to write. */
  full: false,
}));
vi.mock('../store', () => ({
  get appState() { return h.state; },
  navigate: () => {},
  mutate: async (fn: (u: any) => void) => { const next = structuredClone(h.state.value); fn(next); h.state.value = next; },
  getContext: () => ({}),
}));
vi.mock('../services/attachmentStore', async () => {
  const store: any = await import('../store');
  return { mutateWithRule: async (fn: any) => { if (h.full) throw new DOMException('full', 'QuotaExceededError'); return store.mutate(fn); }, externaliseIncoming: async () => [], uploadAttachmentSoon: () => {}, hydratedEntry: async (f: any) => f };
});
vi.mock('../services/itiMappingService', () => ({ ensureItiMapping: async () => ({ total: 0, byItiId: {} }) }));
vi.mock('../services/tuneNameIndexService', () => ({
  ensureTuneSearchIndex: async () => { throw new Error('absent'); }, searchLocalTuneIndex: () => [], aliasesUnavailable: () => false,
}));

const { IrishTuneInfoBody } = await import('./irishTuneInfoImport');
const { TheSessionBody } = await import('./theSessionImport');

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
const wait = (ms: number) => act(async () => { await new Promise(r => setTimeout(r, ms)); });

let host: HTMLElement;
beforeEach(() => {
  h.state = signal<any>({ id: 'u', name: 'u', currentProfileId: 'p', profileIds: ['p'], profiles: { p: { id: 'p', name: 'p' } }, cards: {}, cardWorks: {}, decks: { X: { id: 'X', name: 'X', entries: [] } }, folders: {} });
  h.routes = [];
  h.asked = [];
  h.full = false;
  host = document.createElement('div');
  document.body.append(host);
  vi.stubGlobal('fetch', async (input: any) => {
    const url = String(input?.url ?? input);
    h.asked.push(url);
    for (const [re, answer] of h.routes) if (re.test(url)) return answer(url);
    throw new TypeError(`unexpected ${url}`);
  });
});
afterEach(() => { render(null, host); host.remove(); vi.unstubAllGlobals(); });

const type = async (text: string) => {
  const input = host.querySelector('input:not([type=checkbox])') as HTMLInputElement;
  await act(async () => { input.value = text; input.dispatchEvent(new Event('input', { bubbles: true })); });
};
const clickImport = () => act(async () => { (host.querySelector('button.btn-primary') as HTMLButtonElement).click(); });
const externalIds = () => Object.values(h.state.value.cards).map((c: any) => c.externalId).sort();

const itiTune = (id: number) => ({ id, title: `Air ${id}`, titles: [], rhythm: 'Reel', bars: 32, mode: 'G Major', structure: 'AABB', discography: [], sourceUrl: `https://www.irishtune.info/tune/${id}/`, featuredAudioUrl: null });
const tsTune = (id: number) => ({ id, name: `Tune ${id}`, type: 'reel', url: `https://thesession.org/tunes/${id}`, tunebooks: 3, aliases: [], settings: [{ id: id * 10, url: `https://thesession.org/tunes/${id}#setting${id * 10}`, key: 'Edorian', abc: 'EBBA|', member: { id: 1, name: 'x', url: '' }, date: '' }] });
const idIn = (u: string) => Number(/tunes?\/(\d+)/.exec(u)![1]);

type Ask = (ready: () => void, cancel?: () => void) => void;
const props = (ask: Ask) => ({ ctx: { navigate() {} } as any, withDeckChoice: ask, getTargetDeckIds: () => new Set(['X']) });
const sources = [
  { name: 'TheSession', Body: TheSessionBody, tune: tsTune, route: /thesession\.org\/tunes\/\d+/, prefix: 'thesession' },
  { name: 'irishtune.info', Body: IrishTuneInfoBody, tune: itiTune, route: /\/tune\/\d+/, prefix: 'irishtuneinfo' },
] as const;

describe.each(sources)('$name import dialog', ({ Body, tune, route, prefix }) => {
  const open = (ask: Ask) => act(async () => { render(<Body {...props(ask)} />, host); });
  const slowly = async (u: string) => { await new Promise(r => setTimeout(r, 40)); return json(tune(idIn(u))); };

  it('asks for the decks before writing a single tune', async () => {
    h.routes.push([route, async u => json(tune(idIn(u)))]);
    const ask = vi.fn<Ask>();
    await open(ask);
    await type('1461'); await wait(250);
    await clickImport(); await wait(50);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(externalIds()).toEqual([]);
    await act(async () => { ask.mock.calls[0]![0](); await new Promise(r => setTimeout(r, 10)); });
    expect(externalIds()).toEqual([`${prefix}:1461`]);
    expect(h.state.value.decks.X.entries).toHaveLength(1);
  });

  it.each(['1461', '1;2;3'])('says a write refused, and lets go of the button (%s)', async ids => {
    h.routes.push([route, async u => json(tune(idIn(u)))]);
    h.full = true;
    const ask = vi.fn<Ask>();
    await open(ask);
    await type(ids); await wait(250);
    await clickImport(); await wait(50);
    await act(async () => { ask.mock.calls[0]![0](); await new Promise(r => setTimeout(r, 10)); });
    expect(host.textContent).not.toMatch(/Fetching/);
    expect((host.querySelector('input:not([type=checkbox])') as HTMLInputElement).disabled).toBe(false);
  });

  it('stops a batch, and asks nothing, once the dialog is closed', async () => {
    let answer!: () => void;
    h.routes.push([route, u => new Promise(r => { answer = () => r(json(tune(idIn(u)))); })]);
    const ask = vi.fn<Ask>();
    await open(ask); await type('1;2;3'); await clickImport();
    await vi.waitFor(() => expect(h.asked).toHaveLength(1), 5000);
    await act(async () => { render(null, host); });
    answer();
    await wait(250);
    expect(h.asked).toHaveLength(1);
    expect(ask).not.toHaveBeenCalled();
  });

  it('adds each tune once when two batches of the same tunes are confirmed', async () => {
    h.routes.push([route, slowly]);
    const ready: Array<() => void> = [];
    for (let i = 0; i < 2; i++) {
      await open(r => { ready.push(r); }); await type('1;2;3'); await clickImport(); await wait(300);
      await act(async () => { render(null, host); });
    }
    expect(ready).toHaveLength(2);
    for (const r of ready) await act(async () => { r(); await new Promise(x => setTimeout(x, 10)); });
    expect(externalIds()).toEqual([1, 2, 3].map(n => `${prefix}:${n}`));
    expect(h.state.value.decks.X.entries).toHaveLength(3);
  });
});

describe('a search by name answered late', () => {
  it('writes nothing over the tune found since', async () => {
    let answer!: (r: Response) => void;
    h.routes.push([/\/search/, () => new Promise(r => { answer = r; })]);
    h.routes.push([/\/tune\/\d+/, async () => json(itiTune(1461))]);
    await act(async () => { render(<IrishTuneInfoBody {...props(() => {})} />, host); });
    await type('kesh'); await wait(400);
    await type('1461'); await wait(300);
    const before = document.body.textContent;
    await act(async () => { answer(new Response('{}', { status: 502 })); await new Promise(r => setTimeout(r, 50)); });
    expect(document.body.textContent).toBe(before);
  });
});
