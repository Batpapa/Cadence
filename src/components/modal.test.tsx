// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useEffect } from 'preact/hooks';
import { act } from 'preact/test-utils';
import { closeAllModals, closeModal, closeModalOf, dismissTopModal, renderModalBody, showModal } from './modal';

afterEach(() => closeAllModals());

describe('a Preact body', () => {
  /** A dialog open on a body that says when it is unmounted. */
  const open = async () => {
    const gone = vi.fn(), dismissed = vi.fn();
    function Body() { useEffect(() => gone, []); return <p>here</p>; }
    let el!: HTMLElement;
    await act(() => { el = renderModalBody(<Body />).el; });
    showModal('t', el, [], { onDismiss: dismissed });
    return { el, gone, dismissed };
  };

  it('is unmounted once however its dialog closes, and only a dismissal says it was dismissed', async () => {
    const closings: Array<[(el: HTMLElement) => void, number]> = [
      [closeModal, 0], [closeModalOf, 0], [dismissTopModal, 1], [closeAllModals, 1],
    ];
    for (const [close, dismissals] of closings) {
      const { el, gone, dismissed } = await open();
      close(el);
      expect(gone).toHaveBeenCalledOnce();
      expect(el.childElementCount).toBe(0);
      expect(dismissed).toHaveBeenCalledTimes(dismissals);
    }
  });

  it('takes its caller unmounting it as well', async () => {
    const { el } = renderModalBody(<p>here</p>);
    const { cleanup } = renderModalBody(<p>there</p>);
    showModal('t', el, [], { onDismiss: cleanup });
    dismissTopModal();
    cleanup();
    expect(el.childElementCount).toBe(0);
  });
});
