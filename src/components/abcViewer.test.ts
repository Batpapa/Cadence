// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { h, render } from 'preact';
import * as abcjs from 'abcjs';
import { mountScoreViewer } from './scoreViewer';
import { ModalHost } from './modal';
import { takeSound } from '../services/audioSession';
import { lendLiveTap } from '../session/audio/liveTap';

// The Play-along opens the microphone: a stand-in for its view.
vi.mock('../session/ui/PlayAlongView', () => ({
  mountPlayAlong: () => ({ setVersion() {}, setFace() {}, setExpanded() {}, setTranspose() {}, settleTake: () => false, unmount() {} }),
}));

// The score viewer whole, abcjs's own engraving included; only its sound is
// not made.

const wait = (ms: number) => new Promise(r => setTimeout(r, ms));
const starts = vi.fn(), pauses = vi.fn();
/** What abcjs was asked for, at each sound made. */
const made: Array<{ millisecondsPerMeasure: number; options: Record<string, unknown> }> = [];

beforeAll(() => {
  // What jsdom has not.
  Object.assign(window.SVGElement.prototype, {
    getBBox(this: SVGElement) { return { x: 0, y: 0, width: (this.textContent ?? '').length * 7, height: 12 }; },
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  Object.assign(window, { matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) });
  Object.assign(window.Element.prototype, { scrollBy() {}, scrollTo() {} });
  const lib = (abcjs as unknown as { default?: typeof abcjs }).default ?? abcjs;
  Object.assign(lib.synth, {
    CreateSynth: class { async init(o: (typeof made)[number]) { made.push(o); } async prime() {} start() { starts(); } stop() {} pause() { pauses(); } seek() {} },
    supportsAudio: () => true,
  });
  const modals = document.body.appendChild(document.createElement('div'));
  render(h(ModalHost, {}), modals);
});

type Opts = Parameters<typeof mountScoreViewer>[1];
let open: Array<() => void> = [];
afterEach(() => { for (const close of open.splice(0)) close(); });

const HEAD = 'M:4/4\nL:1/8\nK:D';
const ONE = `X: 1\nT:A\n${HEAD}\nABcd efga|abcd efga|\n`;
const TWO = `${ONE}\nX: 2\nT:B\n${HEAD}\nGABc defg|gfed cBAG|\n`;

/** The viewer on `text`, drawn. */
async function mount(text: string, opts: Partial<Opts> = {}) {
  const host = document.body.appendChild(document.createElement('div'));
  const viewer = mountScoreViewer(host, { text, name: 'a.abc', sources: false, ...opts } as Opts);
  open.push(() => { viewer.dispose(); host.remove(); });
  await vi.waitFor(() => { if (!host.querySelector('svg.abcjs-container, .abcjs-container svg, svg')) throw new Error('not drawn'); }, { timeout: 5000 });
  await wait(100);
  return { host, viewer, textarea: host.querySelector('textarea')!, playButton: host.querySelector<HTMLButtonElement>('[data-tour="abc-play"] button')! };
}

describe('the sound of a score', () => {
  it('pauses what was playing when it starts, and is paused by what starts next', async () => {
    const { playButton } = await mount(ONE);
    const recording = vi.fn();
    takeSound(recording);
    playButton.click();
    await vi.waitFor(() => expect(starts).toHaveBeenCalled());
    expect(recording).toHaveBeenCalledOnce();
    expect(pauses).not.toHaveBeenCalled();
    takeSound(() => {});
    expect(pauses).toHaveBeenCalledOnce();
  });

  it('says a live at the microphone hears it, for as long as there is one', async () => {
    const { host } = await mount(ONE);
    const said = () => Array.from(host.querySelectorAll('p')).filter(p => !p.hidden && /microphone/i.test(p.textContent ?? '')).length;
    expect(said()).toBe(0);
    const tap = (kind: 'mic' | 'device') => lendLiveTap({ kind } as Parameters<typeof lendLiveTap>[0]);
    const mic = tap('mic');
    expect(said()).toBe(1);
    mic.withdraw();
    expect(said()).toBe(0);
    const device = tap('device');
    expect(said()).toBe(0);
    device.withdraw();
  });
});

describe('the playing settings', () => {
  const chip = (host: HTMLElement, name: string) => host.querySelector<HTMLButtonElement>(`[data-tour="abc-practice"] button[title="${name}"]`)!;

  it('are heard, each as its button says it', async () => {
    const { host, playButton } = await mount(ONE);
    playButton.click();
    await vi.waitFor(() => expect(starts).toHaveBeenCalled());
    const bar = made.at(-1)!.millisecondsPerMeasure;
    const heard = async (press: () => void) => {
      const before = made.length;
      press();
      await vi.waitFor(() => expect(made.length).toBeGreaterThan(before));
      return made.at(-1)!;
    };
    const speed = chip(host, 'Default speed');
    expect(speed.textContent).toBe('100 %');
    expect((await heard(() => chip(host, 'Slower').click())).millisecondsPerMeasure).toBeGreaterThan(bar);
    expect([speed.textContent, speed.classList.contains('text-accent')]).toEqual(['95 %', true]);
    // Back as it was: the sound made for it is played again, or made again.
    speed.click();
    expect([speed.textContent, speed.classList.contains('text-accent')]).toEqual(['100 %', false]);

    const metronome = chip(host, 'Metronome');
    expect(metronome.getAttribute('aria-pressed')).toBe('false');
    expect((await heard(() => metronome.click())).options.drum).toMatch(/^dddd /);
    expect(metronome.getAttribute('aria-pressed')).toBe('true');

    chip(host, 'Transpose').click();
    const dialog = await vi.waitFor(() => { const d = document.querySelector('[data-tour="modal"]'); if (!d) throw new Error('no dialog'); return d; });
    const up = Array.from(dialog.querySelectorAll('button')).find(b => b.getAttribute('aria-label') === 'One semitone up')!;
    expect((await heard(() => up.click())).options).toMatchObject({ midiTranspose: 1, drum: expect.any(String) });
    expect(chip(host, 'Transpose').textContent).toBe('+1');
    dialog.querySelector<HTMLButtonElement>('[data-tour="modal-close"]')!.click();
  });

  it('open with the key asked for, and offer the swing where the metre has one', async () => {
    const { host } = await mount(`${ONE}\nX: 2\nT:B\nM:5/8\nL:1/8\nK:D\nABcde|\n`, { initialTranspose: -2 });
    expect(chip(host, 'Transpose').textContent).toBe('-2');
    const swing = host.querySelector('[data-tour="abc-practice"]')!.children[2] as HTMLElement;
    expect(swing.style.display).toBe('');
    host.querySelector<HTMLButtonElement>('button[title="Next version"]')!.click();
    await wait(20);
    expect(swing.style.display).toBe('none');
  });
});

const button = (within: ParentNode, name: RegExp) =>
  Array.from(within.querySelectorAll('button')).find(b => name.test(b.title) || name.test(b.textContent ?? ''))!;
/** A button of the dialog over the viewer. */
const answer = async (name: RegExp) => {
  const asked = () => Array.from(document.querySelectorAll('[data-tour="modal"]')).pop();
  await vi.waitFor(() => { if (!asked() || !button(asked()!, name)) throw new Error('not asked'); });
  button(asked()!, name).click();
  await wait(50);
};
const type = (box: HTMLTextAreaElement, from: string, to: string) => {
  box.value = box.value.replace(from, to);
  box.dispatchEvent(new Event('input'));
};
/** The editor's face, saving into `saved`. */
const edit = async (text: string, opts: Partial<Opts> = {}) => {
  const saved: string[] = [];
  return { ...await mount(text, { initialFace: 'both', save: async (t) => { saved.push(t); return 'saved' as const; }, ...opts }), saved };
};

describe('writing in the score', () => {
  it('saves the version on screen, the others as they were', async () => {
    const { host, textarea, saved, viewer } = await edit(TWO);
    const save = button(host, /^Save$/);
    expect(save.disabled).toBe(true);
    type(textarea, 'ABcd', 'AAcd');
    expect(save.disabled).toBe(false);
    expect(viewer.pendingText()).toBe(TWO.replace('ABcd', 'AAcd'));
    save.click();
    await wait(50);
    expect(saved).toEqual([TWO.replace('ABcd', 'AAcd')]);
    expect(save.disabled).toBe(true);
    expect(viewer.pendingText()).toBeNull();
  });

  it('has nothing to save once the text is back as it was', async () => {
    const { host, textarea, viewer } = await edit(ONE);
    type(textarea, 'ABcd', 'AAcd');
    type(textarea, 'AAcd', 'ABcd');
    expect(button(host, /^Save$/).disabled).toBe(true);
    expect(viewer.pendingText()).toBeNull();
  });

  it('keeps the edit when it was not saved: a refusal, a failure', async () => {
    for (const outcome of ['refused', 'failed'] as const) {
      const { host, textarea, viewer } = await edit(ONE, { save: async () => outcome });
      type(textarea, 'ABcd', 'AAcd');
      const save = button(host, /^Save$/);
      save.click();
      await wait(50);
      expect(textarea.value).toContain('AAcd');
      expect(viewer.pendingText()).toContain('AAcd');
      expect(save.disabled).toBe(false);
    }
  });

  it('keeps what is typed while it saves', async () => {
    const done: Array<() => void> = [];
    const { host, textarea, viewer } = await edit(ONE, { save: () => new Promise(r => { done.push(() => r('saved')); }) });
    type(textarea, 'ABcd', 'AAcd');
    const save = button(host, /^Save$/);
    save.click();
    type(textarea, 'AAcd', 'AAAA');
    done[0]!();
    await wait(50);
    expect(textarea.value).toContain('AAAA');
    expect(viewer.pendingText()).toContain('AAAA');
    expect(save.disabled).toBe(false);
    // Back to what it was before the save: no longer what is written.
    save.click();
    type(textarea, 'AAAA', 'ABcd');
    done[1]!();
    await wait(50);
    expect(viewer.pendingText()).toContain('ABcd');
  });

  it('asks before leaving a version edited, and saves it or drops it', async () => {
    const { host, textarea, saved, viewer } = await edit(TWO);
    type(textarea, 'ABcd', 'AAcd');
    button(host, /^Next version$/).click();
    await answer(/^Save$/);
    expect(saved).toEqual([TWO.replace('ABcd', 'AAcd')]);
    expect(textarea.value).toContain('T:B');
    type(textarea, 'GABc', 'GGGG');
    button(host, /^Previous version$/).click();
    await answer(/^Discard$/);
    expect(viewer.pendingText()).toBeNull();
    expect(textarea.value).toContain('AAcd');
    expect(saved).toHaveLength(1);
  });

  it('adds a version on the header of this one, its edit saved with it', async () => {
    const { host, textarea, saved } = await edit(ONE);
    type(textarea, 'ABcd', 'AAcd');
    button(host, /^Add a version$/).click();
    await wait(100);
    expect(saved[0]).toContain('AAcd');
    expect(saved[0]).toMatch(/X: 2\nT: A\nM: 4\/4\nL: 1\/8\nK: D\n/);
    expect(host.textContent).toContain('2/2');
  });

  it('deletes a version, and the star with it', async () => {
    const starred: Array<number | undefined> = [];
    const { host, textarea, saved } = await edit(TWO, { favoriteIndex: 0, onSetPreferredIndex: (i) => { starred.push(i); } });
    button(host, /^Delete this version$/).click();
    await answer(/^Delete$/);
    expect(saved[0]!.trim()).toBe(TWO.slice(TWO.indexOf('X: 2')).trim());
    expect(textarea.value).toContain('T:B');
    expect(starred).toEqual([undefined]);
  });

  it('deletes none under the Play-along, which knows them by their places', async () => {
    const { host } = await edit(TWO, { sources: true });
    const bin = button(host, /^Delete this version$/);
    expect(bin.style.display).toBe('');
    host.querySelector<HTMLButtonElement>('button[aria-label="Play-along"]')!.click();
    expect(bin.style.display).toBe('none');
    button(host, /^Synth/).click();
    expect(bin.style.display).toBe('');
  });

  it('stays on the version typed on while another is added', async () => {
    let done!: () => void;
    const { host, textarea, viewer } = await edit(ONE, { save: () => new Promise(r => { done = () => r('saved'); }) });
    type(textarea, 'ABcd', 'AAcd');
    button(host, /^Add a version$/).click();
    type(textarea, 'AAcd', 'AAAA');
    done();
    await wait(50);
    expect(host.textContent).toContain('1/2');
    expect(textarea.value).toContain('AAAA');
    expect(viewer.pendingText()).toMatch(/AAAA[^]*X: 2/);
  });

  it('does not leave with what was typed while it saved', async () => {
    let done!: () => void;
    const { host, textarea } = await edit(TWO, { save: () => new Promise(r => { done = () => r('saved'); }) });
    type(textarea, 'ABcd', 'AAcd');
    button(host, /^Next version$/).click();
    await answer(/^Save$/);
    type(textarea, 'AAcd', 'AAAA');
    done();
    await wait(50);
    expect(host.textContent).toContain('1/2');
    expect(textarea.value).toContain('AAAA');
  });

  it('saves by itself when the page keeps the text, the box left alone', async () => {
    const { textarea, saved, viewer } = await edit(ONE, { autoSave: true });
    type(textarea, 'ABcd', 'AAcd');
    await vi.waitFor(() => expect(saved).toHaveLength(1), { timeout: 5000 });
    expect(saved[0]).toContain('AAcd');
    await wait(20);
    expect(viewer.pendingText()).toBeNull();
  });
});

describe('the cursor on the stave', () => {
  const caret = async (box: HTMLTextAreaElement, at: string) => {
    box.focus();
    const i = box.value.indexOf(at);
    box.setSelectionRange(i, i);
    box.dispatchEvent(new Event('keyup'));
    await wait(60);
  };

  it('is there on the next version after an edit was dropped', async () => {
    const { host, textarea } = await edit(TWO);
    await caret(textarea, 'efga');
    expect(host.querySelector('.abcjs-cursor')).not.toBeNull();
    type(textarea, 'ABcd', 'AAcd');
    button(host, /^Next version$/).click();
    await answer(/^Discard$/);
    await caret(textarea, 'defg');
    expect(host.querySelector('.abcjs-cursor')).not.toBeNull();
  });
});

describe('transposing the selection', () => {
  /** The tool started from the wrench, and its line's buttons. */
  const start = async (host: HTMLElement) => {
    button(host, /^Tools$/).click();
    const entry = await vi.waitFor(() => { const b = button(document, /^Transpose the selection$/); if (!b) throw new Error('no menu'); return b; });
    entry.click();
    await vi.waitFor(() => { if (!button(host, /^OK$/)) throw new Error('not started'); });
    const press = async (name: RegExp) => { button(host, name).click(); await wait(150); };
    return {
      up: () => press(/^One semitone up$/), down: () => press(/^One semitone down$/),
      cancel: () => press(/^Cancel$/), ok: () => press(/^OK$/),
      on: () => !!button(host, /^OK$/),
      said: () => host.querySelector('.bg-accent\\/10 [role="status"]')?.textContent,
    };
  };
  const select = (box: HTMLTextAreaElement, passage: string) => {
    const at = box.value.indexOf(passage);
    box.setSelectionRange(at, at + passage.length);
  };

  it('moves the passage a semitone a press, stays on it, and gives back what was written', async () => {
    const { host, textarea } = await edit(ONE);
    const was = textarea.value;
    select(textarea, 'efga');
    const tool = await start(host);
    expect(tool.said()).toBe('Transpose the selection');
    await tool.up();
    expect(textarea.value).toContain('ABcd =fg_a_b|abcd efga|');
    await tool.up();
    expect(textarea.value).toContain('ABcd f^gab|abcd efga|');
    expect(textarea.value.slice(textarea.selectionStart, textarea.selectionEnd)).toBe('f^gab');
    expect(Array.from(host.querySelectorAll('.abc-text-picked'), x => x.textContent).join('')).toBe('f^gab');
    await tool.down(); await tool.down();
    expect(textarea.value).toBe(was);
    await tool.down();
    await tool.cancel();
    expect(textarea.value).toBe(was);
    expect(tool.on()).toBe(false);
  });

  it('moves the whole tune, its key with it, when nothing is selected', async () => {
    const { host, textarea, saved } = await edit(ONE);
    const tool = await start(host);
    expect(tool.said()).toBe('Transpose everything');
    await tool.up(); await tool.up();
    expect(textarea.value).toContain('K:E\nBcde fgab|');
    await tool.ok();
    expect(tool.on()).toBe(false);
    button(host, /^Save/).click();
    await vi.waitFor(() => expect(saved.at(-1)).toContain('X: 1\nT:A\nM:4/4\nL:1/8\nK:E\nBcde'));
  });

  it('takes two quick presses, and says when there is no note', async () => {
    const { host, textarea } = await edit(ONE);
    select(textarea, 'ABcd efga|');
    const tool = await start(host);
    button(host, /^One semitone up$/).click();
    await tool.up();
    expect(textarea.value).toContain('Bc^de f^gab|');
    select(textarea, 'T:A');
    await tool.up();
    expect(tool.said()).toBe('No note in the selection.');
    expect(textarea.value).toContain('Bc^de f^gab|');
  });

  it('keeps the passage to play on its notes, and Cancel gives it back', async () => {
    const { host, textarea } = await edit(ONE);
    const marks = () => ['in', 'out'].map(side => {
      const el = host.querySelector(`.abc-text-${side}`);
      return el?.textContent ?? null;
    });
    textarea.focus();
    select(textarea, 'cd efg');
    button(host, /^Set the start of the passage at the cursor$/).click();
    button(host, /^Set the end of the passage at the cursor$/).click();
    await wait(50);
    const were = marks();
    expect(were).toEqual(['c', 'g']);
    textarea.setSelectionRange(0, 0);
    const tool = await start(host);
    await tool.up(); await tool.up();
    await wait(50);
    expect(textarea.value).toContain('Bcde fgab|');
    expect(marks()).toEqual(['d', 'a']);
    const moved = textarea.value;
    await tool.cancel();
    await wait(50);
    expect(marks()).toEqual(were);
    // Ctrl+Z, which jsdom has not: the browser puts a text back in the box.
    const put = async (text: string) => {
      textarea.value = text;
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
      await wait(50);
    };
    const was = textarea.value;
    await put(moved);
    expect(marks()).toEqual(['d', 'a']);
    await put(was);
    expect(marks()).toEqual(were);
  });

  it('goes past a semitone it cannot write, and back from where the text is', async () => {
    const { host, textarea } = await edit(ONE);
    // A quarter tone in a grace note, which abcjs does not sound as one.
    type(textarea, 'ABcd', '{^/c}Bcd');
    const was = textarea.value;
    select(textarea, '{^/c}B');
    const tool = await start(host);
    await tool.up();
    expect(tool.said()).toBe('No exact transposition: text unchanged.');
    expect(textarea.value).toBe(was);
    await tool.up();
    expect(textarea.value).toContain('{^/d}c^/c=d');
    await tool.cancel();
    expect(textarea.value).toBe(was);
  });

  it('gives the focus back to the button pressed with the keyboard', async () => {
    const { host, textarea } = await edit(ONE);
    select(textarea, 'efga');
    const matchMedia = window.matchMedia;
    window.matchMedia = ((q: string) => ({ ...matchMedia?.(q), matches: q.includes('fine') })) as typeof matchMedia;
    try {
      const tool = await start(host);
      button(host, /^One semitone up$/).focus();
      await tool.up();
      expect(textarea.value).toContain('ABcd =fg_a_b|');
      expect(document.activeElement).toBe(button(host, /^One semitone up$/));
    } finally { window.matchMedia = matchMedia; }
  });

  it('ends when the text is typed in, or another version shown', async () => {
    const { host, textarea } = await edit(TWO);
    let tool = await start(host);
    type(textarea, 'ABcd', 'AAcd');
    await wait(20);
    expect(tool.on()).toBe(false);
    type(textarea, 'AAcd', 'ABcd');
    tool = await start(host);
    button(host, /^Next version$/).click();
    await wait(50);
    expect(tool.on()).toBe(false);
  });

  it('is offered where the score can be written only', async () => {
    const { host } = await mount(ONE);
    expect(button(host, /^Tools$/)).toBeUndefined();
  });
});
