/**
 * A hint that shows at once on pointing at anything with `data-tip` (words) or `data-tip-title`, on the focus of a row
 * whose icon has one, and on that of anything with `data-tip-focus` too. One for all rows: a list of thousands has no hint of its own in each.
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
  type JSX,
  type PointerEvent,
} from 'react';
import { cx } from '../../../kit/cx';
import { space } from '../../../styles/tokens';
import styles from './browse.module.css';

export interface TipState {
  readonly title: string | null;
  readonly text: string;
  readonly at: DOMRect;
}

const SHOWS = '[data-tip], [data-tip-title]';

/** What an element says; null when its words are whole in sight anyway. */
function tipOf(el: HTMLElement): TipState | null {
  const { tip = '', tipTitle, tipCut } = el.dataset;
  if (tip === '' && tipTitle === undefined) return null;
  // Of a name in two parts each may be cut.
  const isCut = (x: Element) => x.scrollWidth > x.clientWidth;
  if (tipCut !== undefined && ![el, ...el.children].some(isCut)) return null;
  return { title: tipTitle ?? null, text: tip, at: el.getBoundingClientRect() };
}

export function useTip() {
  const [tip, setTip] = useState<TipState | null>(null);
  const over = useRef<HTMLElement | null>(null);
  const show = useCallback((el: HTMLElement | null) => {
    if (el === over.current) return;
    over.current = el;
    setTip(el === null ? null : tipOf(el));
  }, []);
  // Its words may change while it shows.
  useEffect(() => {
    const el = over.current;
    if (tip === null || el === null) return undefined;
    const watch = new MutationObserver(() => {
      setTip(tipOf(el));
    });
    watch.observe(el, { attributeFilter: ['data-tip', 'data-tip-title'] });
    return () => {
      watch.disconnect();
    };
  }, [tip]);
  const on = useMemo(
    () => ({
      onPointerOver: (e: PointerEvent) => {
        // A finger has no place to point at: it presses.
        if (e.pointerType === 'touch') return;
        show((e.target as Element).closest<HTMLElement>(SHOWS));
      },
      onPointerLeave: () => {
        show(null);
      },
      onPointerDownCapture: () => {
        show(null);
      },
      onScrollCapture: () => {
        show(null);
      },
      onFocus: (e: FocusEvent) => {
        if (!e.target.matches(':focus-visible')) return;
        show(
          e.target.matches('[data-tip-focus]')
            ? (e.target as HTMLElement)
            : e.target.querySelector<HTMLElement>('[data-tip-title]'),
        );
      },
      onBlur: () => {
        show(null);
      },
    }),
    [show],
  );
  return { tip, on };
}

export function Tip({ tip }: { readonly tip: TipState | null }): JSX.Element | null {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el === null || tip === null) return;
    const gap = space['1'] + space['0-5'];
    const { offsetHeight: h, offsetWidth: w } = el;
    const below = tip.at.bottom + gap;
    const top = below + h > window.innerHeight ? tip.at.top - h - gap : below;
    const left = Math.max(gap, Math.min(tip.at.left, window.innerWidth - w - gap));
    el.style.setProperty('--tip-x', String(left));
    el.style.setProperty('--tip-y', String(top));
  }, [tip]);
  if (tip === null) return null;
  return (
    <div ref={ref} role="tooltip" className={cx(styles['tip'])}>
      {tip.title !== null && <b>{tip.title}</b>}
      {tip.text !== '' && <span>{tip.text}</span>}
    </div>
  );
}
