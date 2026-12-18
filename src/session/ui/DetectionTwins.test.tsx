// @vitest-environment jsdom
// The twins' lines in the detection confirmation modal: drawn when the twins
// come, named as every line names a tune, nothing at all when there are none.
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import type { Twin } from '../recognition/twins';

let answer: Twin[] = [];
vi.mock('../twinsClient', () => ({ twinsOf: async () => answer }));
// The score button and the key read an index this page has not got.
vi.mock('./abcPreview', () => ({
  AbcPreview: () => null,
  TuneFacts: ({ dance, meter }: { dance: string; meter?: string }) => `${dance} · ${meter}`,
}));

// A page without a library searches TheSession's index alone (indexSource.ts);
// with one, the store's user searches the cards too.
let library = true;
vi.mock('../../services/pageMode', () => ({ hasLibrary: () => library }));

const { DetectionTwins } = await import('./DetectionTwins');

const twin = (tuneId: string, title: string): Twin => ({ tuneId, settingId: `${tuneId}0`, title, dance: 'reel', meter: '4/4', score: 0.8 });

async function draw(props: { listed?: string[]; onAdd?: (t: unknown) => void } = {}) {
  const box = document.createElement('div');
  await act(async () => {
    render(<DetectionTwins tuneId="thesession:1" settingId="thesession:1" name="The Kesh" listed={props.listed ?? []} onAdd={props.onAdd} />, box);
  });
  // the twins' answer, then its render
  await act(async () => { await Promise.resolve(); });
  return box;
}

beforeEach(() => { answer = []; library = true; });

describe('the twins in the confirmation modal', () => {
  it('shows each twin, its name in natural order, and its index when more than one is searched', async () => {
    answer = [twin('thesession:2', 'Kesh Jig, The'), twin('card:3', 'Kesh')];
    const box = await draw();
    expect(box.textContent).toContain('The Kesh');
    expect(box.textContent).toContain('The Kesh Jig');
    expect(box.textContent).not.toContain('Kesh Jig, The');
    expect(box.textContent).toContain('reel · 4/4 · TheSession');
    expect(box.textContent).toContain('reel · 4/4 · Card');
  });

  it('says no index when TheSession\'s alone is searched', async () => {
    library = false;
    answer = [twin('thesession:2', 'Kesh Jig, The')];
    const box = await draw();
    expect(box.textContent).toContain('The Kesh Jig');
    expect(box.textContent).not.toContain('TheSession');
  });

  it('renders nothing when there are none', async () => {
    const box = await draw();
    expect(box.innerHTML).toBe('');
  });

  it('adds a twin to the variants as a tune named by hand, unless it is there already', async () => {
    answer = [twin('thesession:2', 'Kesh Jig, The'), twin('thesession:4', 'Other, The')];
    const added: unknown[] = [];
    const box = await draw({ listed: ['thesession:4'], onAdd: t => added.push(t) });
    const buttons = box.querySelectorAll('button');
    expect(buttons.length).toBe(1);
    await act(async () => { buttons[0]!.click(); });
    expect(added).toEqual([{ tuneId: 'thesession:2', settingId: 'thesession:20', title: 'Kesh Jig, The', dance: 'reel', meter: '4/4', meanScore: 0 }]);
  });

  it('offers nothing to add where the modal cannot add', async () => {
    answer = [twin('thesession:2', 'Kesh Jig, The')];
    const box = await draw();
    expect(box.querySelectorAll('button').length).toBe(0);
  });
});
