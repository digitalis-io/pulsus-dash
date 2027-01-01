/**
 * The lists at the left of a query page, as wide as the person wants: the edge can be dragged as that of the menu, and the
 * button in the first head, a double click on the edge or Enter show every name whole. While they are whole, the column gets
 * wider for longer names that come into sight, and never narrower by itself. The results keep half of the page.
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type JSX,
  type ReactNode,
} from 'react';
import { t } from '../../../i18n/t';
import { cx } from '../../../kit/cx';
import { WidthEdge } from '../../../kit/WidthEdge';
import {
  clampWidth,
  readWidth,
  shownWidth,
  switchedWidth,
  WIDTH_MAX,
  WIDTH_MIN,
  writeWidth,
  type WidthState,
} from '../../../kit/widths';
import { safeStorage } from '../../../theme/theme';
import styles from './frame.module.css';
import { LISTS_KEY, LISTS_USUAL, NamesSwitchContext, widthOfLists } from './listsWidth';

const read = (): WidthState => readWidth(safeStorage(), LISTS_KEY, LISTS_USUAL);

export function ListsColumn(p: {
  readonly label: string;
  readonly children: ReactNode;
}): JSX.Element {
  const [width, setWidth] = useState(read);
  const lists = useRef<HTMLElement>(null);
  const owner = useRef<string | null>(null);
  const isWhole = width.fit !== null;
  const shown = shownWidth(width);

  const change = useCallback((next: WidthState): void => {
    writeWidth(safeStorage(), LISTS_KEY, next);
    setWidth(next);
  }, []);
  const flip = useCallback((): void => {
    const el = lists.current;
    if (el !== null) change(switchedWidth(width, widthOfLists(el), LISTS_USUAL));
  }, [change, width]);
  const names = useMemo(
    () => ({
      isWhole,
      flip,
      claim: (id: string) => (owner.current ??= id) === id,
      release: (id: string) => {
        if (owner.current === id) owner.current = null;
      },
    }),
    [isWhole, flip],
  );

  useEffect(() => {
    const el = lists.current;
    if (!isWhole || el === null) return undefined;
    let frame = 0;
    const grow = (): void => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const need = widthOfLists(el);
        setWidth((w) => {
          if (w.fit === null || need <= w.fit) return w;
          const next = { own: w.own, fit: need };
          writeWidth(safeStorage(), LISTS_KEY, next);
          return next;
        });
      });
    };
    grow();
    const rows = new MutationObserver(grow);
    rows.observe(el, { childList: true, subtree: true });
    return () => {
      cancelAnimationFrame(frame);
      rows.disconnect();
    };
  }, [isWhole]);

  return (
    <aside
      ref={lists}
      className={cx(styles['left'])}
      aria-label={p.label}
      style={{ '--lists-width': String(shown) } as CSSProperties}
    >
      <NamesSwitchContext value={names}>{p.children}</NamesSwitchContext>
      <WidthEdge
        isBeside
        label={t('explore.listsWidth')}
        value={shown}
        min={WIDTH_MIN}
        max={WIDTH_MAX}
        of={(e) => e.closest('aside')}
        onSwitch={flip}
        onDrag={(px) => {
          setWidth({ own: clampWidth(px), fit: null });
        }}
        onDrop={(px) => {
          if (px !== null) change({ own: clampWidth(px), fit: null });
        }}
        onCancel={() => {
          setWidth(read());
        }}
        onKey={(px) => {
          change({ own: clampWidth(px), fit: null });
        }}
      />
    </aside>
  );
}
