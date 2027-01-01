import { act, render } from '@testing-library/react';
import { useRef, type JSX } from 'react';
import { beforeEach, expect, it } from 'vitest';
import { installResizeObserver, resizeOf } from '../../../test/fakeResizeObserver';
import { useWidth } from './useWidth';

beforeEach(installResizeObserver);

const inHundreds = (w: number): number => Math.floor(w / 100) * 100;

it('renders again only when the rounded width is another', () => {
  const seen: number[] = [];
  function Box(): JSX.Element {
    const ref = useRef<HTMLDivElement>(null);
    seen.push(useWidth(ref, 0, inHundreds));
    return <div ref={ref} />;
  }
  const { container } = render(<Box />);
  const box = container.firstElementChild as HTMLElement;
  const wide = (px: number): void => {
    Object.defineProperty(box, 'clientWidth', { value: px, configurable: true });
    act(() => {
      resizeOf(box, px, 10);
    });
  };
  wide(880);
  wide(870);
  const before = seen.length;
  for (let px = 869; px >= 800; px--) wide(px);
  expect(seen).toHaveLength(before);
  expect(seen.at(-1)).toBe(800);
  wide(799);
  expect(seen.at(-1)).toBe(700);
});
