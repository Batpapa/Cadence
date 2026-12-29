// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import type { Attachment } from '../types';

const files: File[] = [];
vi.mock('../services/filePicker', () => ({ pickFiles: async () => files }));
const { showAddFileModal } = await import('./addFileModal');
const { ModalHost, closeAllModals } = await import('./modal');

let host: HTMLElement;
beforeEach(() => { host = document.createElement('div'); document.body.append(host); render(<ModalHost />, host); });
afterEach(async () => { await act(async () => closeAllModals()); render(null, host); host.remove(); });

it('adds every file that can be read and names the one that cannot', async () => {
  const gone = new File(['b'], 'b.txt', { type: 'text/plain' });
  files.push(new File(['a'], 'a.txt', { type: 'text/plain' }), gone, new File(['c'], 'c.txt', { type: 'text/plain' }));
  const read = FileReader.prototype.readAsDataURL;
  vi.spyOn(FileReader.prototype, 'readAsDataURL').mockImplementation(function (this: FileReader, blob: Blob) {
    if (blob === gone) setTimeout(() => this.onerror?.(new ProgressEvent('error') as ProgressEvent<FileReader>)); else read.call(this, blob);
  });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const added: string[] = [];
  await act(async () => { showAddFileModal((a: Attachment) => { if ('name' in a) added.push(String(a.name)); }); });
  await act(async () => {
    document.querySelector<HTMLElement>('[role="dialog"] button.w-full, [role="dialog"] .space-y-2 button')!.click();
    await vi.waitFor(() => expect(added).toEqual(['a.txt', 'c.txt']), 5000);
  });
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('b.txt');
});
