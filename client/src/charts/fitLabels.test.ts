/** unit:tooltip-single: the labels of a card by the room there is. jsdom has no layout: each row's height is given. */
import { describe, expect, it } from 'vitest';
import { fitLabels } from './fitLabels';

/** A card 60 px high without its labels, whose rows have these heights. */
function card(heights: readonly number[], total = heights.length): HTMLElement {
  const tip = document.createElement('div');
  const box = tip.appendChild(document.createElement('div'));
  box.dataset['labels'] = String(total);
  heights.forEach(() => {
    const row = box.appendChild(document.createElement('div'));
    row.dataset['labelRow'] = 'own';
    row.append(document.createElement('span'));
  });
  tip.appendChild(document.createElement('span')).dataset['labelsMore'] = '';
  const all = [...tip.querySelectorAll<HTMLElement>('[data-label-row]')];
  const bottom = (k: number): number => heights.slice(0, k + 1).reduce((a, b) => a + b, 0);
  all.forEach((r, k) => {
    const cell = r.firstElementChild;
    if (cell) cell.getBoundingClientRect = () => new DOMRect(0, 0, 10, bottom(k));
  });
  Object.defineProperty(tip, 'offsetHeight', {
    get: () => 60 + heights.reduce((a, h, k) => a + (all[k]?.hidden === true ? 0 : h), 0),
  });
  return tip;
}
const shown = (tip: HTMLElement): number =>
  tip.querySelectorAll('[data-label-row]:not([hidden])').length;
const more = (tip: HTMLElement): string =>
  tip.querySelector('[data-labels-more]')?.textContent ?? '';

describe('unit:tooltip-single fitLabels', () => {
  it('all of them where there is room, and how many there are beyond those listed', () => {
    const tip = card([20, 20, 20], 5);
    fitLabels(tip, 120);
    expect([shown(tip), more(tip)]).toEqual([3, 'and 2 more']);
  });

  it('by their drawn height: a value of two rows takes the room of two', () => {
    const tip = card([20, 40, 40, 20]);
    fitLabels(tip, 130);
    expect([shown(tip), more(tip)]).toEqual([2, 'and 2 more']);
    expect(tip.offsetHeight).toBeLessThanOrEqual(130);
    fitLabels(tip, 180);
    expect([shown(tip), more(tip)]).toEqual([4, '']);
  });

  it('its first label always, in the rows there is room for', () => {
    const tip = card([200, 20]);
    document.body.append(tip);
    const cell = tip.querySelector<HTMLElement>('[data-label-row] span');
    if (cell === null) throw new Error('no cell');
    cell.style.lineHeight = '20px';
    fitLabels(tip, 130);
    expect([shown(tip), more(tip)]).toEqual([1, 'and 1 more']);
    expect(cell.style.getPropertyValue('--lines')).toBe('3');
    // With more room it is whole again.
    fitLabels(tip, 400);
    expect([shown(tip), more(tip)]).toEqual([2, '']);
    expect(cell.style.getPropertyValue('--lines')).toBe('');
    tip.remove();
  });

  it('none where there is no room; drawn again in place it keeps its room', () => {
    const tip = card([20, 20]);
    fitLabels(tip, 50);
    expect([shown(tip), more(tip)]).toEqual([0, 'and 2 more']);
    fitLabels(tip);
    expect(shown(tip)).toBe(0);
  });
});
