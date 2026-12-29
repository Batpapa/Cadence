// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from 'vitest';
import type { FileEntry } from '../types';
import { dismissTopModal } from './modal';
import { showPreviewModal } from './fileViewer';

const made: string[] = [], freed: string[] = [];
beforeEach(() => {
  made.length = freed.length = 0;
  URL.createObjectURL = () => { made.push(`blob:${made.length}`); return made.at(-1)!; };
  URL.revokeObjectURL = (url) => { freed.push(url); };
  HTMLMediaElement.prototype.pause = vi.fn();
  HTMLMediaElement.prototype.load = vi.fn();
  // A browser with its own PDF viewer.
  Object.defineProperty(navigator, 'pdfViewerEnabled', { value: true, configurable: true });
});

for (const [name, mimeType] of [['a.mp4', 'video/mp4'], ['a.jpg', 'image/jpeg'], ['a.pdf', 'application/pdf']] as const) {
  it(`lets go of ${name} as its window closes, not before`, () => {
    showPreviewModal({ name, mimeType, data: btoa('x') } as FileEntry);
    expect(made).toHaveLength(1);
    expect(freed).toEqual([]);
    dismissTopModal();
    expect(freed).toEqual(made);
  });
}

it('stops a film with its window', () => {
  showPreviewModal({ name: 'a.mp4', mimeType: 'video/mp4', data: btoa('x') } as FileEntry);
  dismissTopModal();
  expect(HTMLMediaElement.prototype.pause).toHaveBeenCalled();
});
