// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { moveItem, useRowReorder } from './rowReorder';

const moved = (from: string, to: string, before: boolean) => {
  const list = ['a', 'b', 'c', 'd'];
  moveItem(list, x => x === from, x => x === to, before);
  return list.join('');
};

describe('moveItem', () => {
  it('puts an item just before or just after another, whichever way it goes', () => {
    expect(moved('a', 'c', true)).toBe('bacd');
    expect(moved('a', 'c', false)).toBe('bcad');
    expect(moved('d', 'b', true)).toBe('adbc');
    expect(moved('d', 'b', false)).toBe('abdc');
  });

  it('goes to the end when the target is gone, and moves nothing that is not there', () => {
    expect(moved('a', 'z', true)).toBe('bcda');
    expect(moved('z', 'a', true)).toBe('abcd');
  });

  it('moves the entry itself, not its id', () => {
    const entries = [{ cardId: 'a', importance: 2 }, { cardId: 'b' }];
    moveItem(entries, e => e.cardId === 'a', e => e.cardId === 'b', false);
    expect(entries).toEqual([{ cardId: 'b' }, { cardId: 'a', importance: 2 }]);
  });
});

describe('useRowReorder', () => {
  it('shows where the row would go, and says it once at the drop', async () => {
    const moves: unknown[] = [];
    function List() {
      const rows = useRowReorder((from, to, before) => { moves.push([from, to, before]); });
      return <div>{['a', 'b'].map(id => <div key={id} id={id} class={rows.rowClasses(id).join(' ').trim()} {...rows.rowProps(id)} />)}</div>;
    }
    const box = document.createElement('div');
    document.body.append(box);
    await act(async () => { render(<List />, box); });
    const row = (id: string) => {
      const el = box.querySelector<HTMLElement>(`#${id}`)!;
      el.getBoundingClientRect = () => ({ top: 0, height: 20 }) as DOMRect;
      return el;
    };
    const fire = (id: string, type: string, clientY = 0) => act(async () => {
      row(id).dispatchEvent(Object.assign(new Event(type, { bubbles: true, cancelable: true }), { clientY }));
      await new Promise(r => setTimeout(r, 5));
    });
    await fire('a', 'dragstart');
    expect(row('a').className).toBe('opacity-40');
    await fire('a', 'dragover', 15); // itself: nothing
    expect(row('a').className).toBe('opacity-40');
    await fire('b', 'dragover', 5);
    expect(row('b').className).toBe('drop-before');
    await fire('b', 'dragover', 15);
    expect(row('b').className).toBe('drop-after');
    await fire('b', 'drop', 15);
    await fire('a', 'dragend');
    expect(moves).toEqual([['a', 'b', false]]);
    expect([row('a').className, row('b').className]).toEqual(['', '']);
  });
});
