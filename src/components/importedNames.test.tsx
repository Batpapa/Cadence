// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import type { AppState, Card } from '../types';

// What a card package from someone else may put on screen: text, never markup,
// and no page of its own inside Cadence.

vi.mock('../store', () => ({ navigate: () => {}, getContext: () => ({}) }));
vi.stubGlobal('ResizeObserver', class {
  constructor(private cb: (e: unknown[]) => void) {}
  observe() { this.cb([{ contentRect: { width: 400 } }]); }
  disconnect() {}
  unobserve() {}
});

const { CardMap } = await import('./cardMap');
const { parseCardPackageFromText } = await import('../services/importExport');
const { showEmbedModal } = await import('./embedViewer');
const { ModalHost } = await import('./modal');

const boxes: HTMLElement[] = [];
const mount = async (what: preact.ComponentChild) => {
  const box = document.createElement('div');
  document.body.append(box);
  boxes.push(box);
  await act(async () => { render(what, box); });
  return box;
};
afterEach(() => { for (const b of boxes.splice(0)) { render(null, b); b.remove(); } });

describe('a card received in a package', () => {
  it('shows its name, and its decks\', as text on the card map', async () => {
    const [card] = parseCardPackageFromText(JSON.stringify({ cards: [{ id: 'c1', name: 'Tune <new> <iframe srcdoc="x"></iframe>' }] })) as [Card];
    const user = {
      currentProfileId: 'p', availabilityThreshold: 0.9, cards: { c1: card },
      decks: { d: { id: 'd', name: '<img src=x>', entries: [{ cardId: 'c1' }] } },
      cardWorks: { 'p:c1': { history: [{ ts: Date.now() - 86400000, rating: 3 }] } },
    } as unknown as AppState;
    const box = await mount(<CardMap user={user} cards={[card]} />);
    await act(async () => { await new Promise(r => setTimeout(r, 60)); });
    box.querySelector('circle')!.dispatchEvent(new MouseEvent('mouseenter'));
    expect(box.querySelector('iframe, img')).toBeNull();
    expect(box.textContent).toContain('Tune <new> <iframe');
    expect(box.textContent).toContain('<img src=x>');
  });

  it('opens a platform\'s player only, else offers its link', async () => {
    await mount(<ModalHost />);
    const open = (embedUrl: string) => act(async () => { showEmbedModal({ id: 'e', url: 'https://www.youtube.com/watch?v=x', title: 'x', embedUrl }); });
    await open('https://evil.example/google-login');
    expect(document.querySelector('iframe')).toBeNull();
    expect(document.querySelector('a[target=_blank]')?.getAttribute('href')).toBe('https://www.youtube.com/watch?v=x');
    await open('https://www.youtube.com/embed/x');
    expect(document.querySelector('iframe')?.getAttribute('src')).toBe('https://www.youtube.com/embed/x');
  });
});
