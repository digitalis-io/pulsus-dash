/**
 * Cards beside each other whose widths and height can be dragged (T09 §4.9), or folded to a strip of their heads; on a phone
 * one at a time, under tabs. Hints on their rows show at once, on pointing and, for icons, on focus.
 */
import {
  Activity,
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type JSX,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from 'react';
import { usePhone } from '../../../explore/query/useNarrow';
import { cx } from '../../../kit/cx';
import { safeStorage } from '../../../theme/theme';
import styles from './browse.module.css';
import { Strip, Tabs } from './Strip';
import { Tip, useTip } from './Tip';
import { SaidContext, TraysContext, type TraysControl } from './traysContext';
import { LOWEST, moved, NARROWEST, readSizes, writeSizes, type TraySizes } from './trayWidths';

export interface TrayEntry {
  readonly id: string;
  readonly title: string;
  /** What is chosen in it, in a few words: for the strip and the tabs. */
  readonly said?: string;
  readonly card: ReactNode;
}

export interface TraysProps {
  readonly trays: readonly TrayEntry[];
  /** The tabs of a phone. */
  readonly tabsLabel: string;
  /** The card on a phone. */
  readonly tab: string;
  readonly onTab: (id: string) => void;
  /** Their heads alone, in place of them while `isFolded`. Not on a phone, whose tabs say the same. */
  readonly strip?: {
    readonly label: string;
    readonly isFolded: boolean;
    readonly onUnfold: () => void;
  };
  /** Where the sizes are kept. */
  readonly storageKey: string;
  readonly widthLabel: (left: string, right: string) => string;
  readonly heightLabel: string;
  /** Filled with how to go into the lists. */
  readonly control: (c: TraysControl) => void;
}

const STEP = 16;
/** What stays free for the query and the result. */
const BELOW = 330;
/** The most height the cards may have in this window. */
const mostHeight = (): number => Math.max(LOWEST, window.innerHeight - BELOW);
const onResize = (l: () => void): (() => void) => {
  window.addEventListener('resize', l);
  return () => {
    window.removeEventListener('resize', l);
  };
};

/** A part of the strip, or the first. */
const partOf = (strip: HTMLElement | null, id: string | null): HTMLElement | null =>
  strip?.querySelector<HTMLElement>(
    id === null ? '[data-kind] button' : `[data-kind="${id}"] button`,
  ) ?? null;

function focusOn(el: HTMLElement | null): boolean {
  el?.focus();
  return el !== null;
}

export function Trays(p: TraysProps): JSX.Element {
  const { trays, storageKey, onTab, control } = p;
  const phone = usePhone();
  const root = useRef<HTMLDivElement>(null);
  const row = useRef<HTMLDivElement>(null);
  const strip = useRef<HTMLDivElement>(null);
  const isFolded = p.strip?.isFolded === true && !phone;
  const [sizes, setSizes] = useState(() => readSizes(safeStorage(), storageKey, trays.length));
  const change = (s: TraySizes, isDone = true): void => {
    setSizes(s);
    if (isDone) writeSizes(safeStorage(), storageKey, s);
  };
  const { widths } = sizes;
  // What was dragged in a high window leaves no room in a low one; it comes back with the room.
  const most = useSyncExternalStore(onResize, mostHeight);
  const height = phone || sizes.height === null ? null : Math.min(sizes.height, most);
  useLayoutEffect(() => {
    const el = root.current;
    if (widths === null) el?.style.removeProperty('--tray-widths');
    else
      el?.style.setProperty('--tray-widths', widths.map((w) => `${w}fr`).join(' var(--tray-gap) '));
    if (height === null) el?.style.removeProperty('--tray-px');
    else el?.style.setProperty('--tray-px', String(height));
    el?.toggleAttribute('data-sized', height !== null);
  }, [widths, height]);

  // The lists, by their cards.
  const [lists] = useState(() => new Map<string, () => boolean>());
  const ids = trays.map((t) => t.id).join(' ');
  const context = useMemo<TraysControl>(() => {
    const order = ids.split(' ');
    const go = (id: string): boolean => {
      if (lists.get(id)?.() !== true) return false;
      onTab(id);
      return true;
    };
    return {
      enter: (id, focus) => {
        lists.set(id, focus);
        return () => {
          if (lists.get(id) === focus) lists.delete(id);
        };
      },
      cross: (from, by) => {
        for (let i = order.indexOf(from) + by; i >= 0 && i < order.length; i += by)
          if (go(order[i] ?? '')) return true;
        return false;
      },
      into: (id) => {
        if (isFolded) return focusOn(partOf(strip.current, id));
        return id === null ? order.some(go) : go(id);
      },
      search: (id) => {
        root.current
          ?.querySelector<HTMLElement>(`[data-tray="${id}"] [data-tray-search]:not(:disabled)`)
          ?.focus();
      },
    };
  }, [ids, lists, onTab, isFolded]);
  useEffect(() => {
    control(context);
  }, [control, context]);

  // The focus stays with its column when that becomes a part of the strip, or a part its column.
  const goTo = useRef<string | null>(null);
  useLayoutEffect(() => {
    const now = document.activeElement;
    const from = isFolded ? root.current : strip.current;
    if (now === null || from?.contains(now) !== true) return;
    goTo.current ??=
      now.closest<HTMLElement>('[data-kind][data-tray], [data-strip] > [data-kind]')?.dataset[
        'kind'
      ] ?? null;
    if (isFolded) focusOn(partOf(strip.current, goTo.current));
  }, [isFolded]);
  // The lists are there again only after that.
  useEffect(() => {
    const id = goTo.current;
    goTo.current = null;
    if (id === null || isFolded || context.into(id)) return;
    context.search(id);
    // Nothing in it takes the focus: the column itself does.
    const column = root.current?.querySelector<HTMLElement>(`[data-tray="${id}"]`) ?? null;
    if (column === null || column.contains(document.activeElement)) return;
    column.tabIndex = -1;
    column.focus();
  }, [isFolded, context]);

  const tip = useTip();
  const now = useCallback(
    () =>
      [...(row.current?.querySelectorAll<HTMLElement>('[data-tray]') ?? [])].map(
        (el) => el.offsetWidth,
      ),
    [],
  );
  const tall = () => row.current?.offsetHeight ?? LOWEST;
  const clampHeight = (h: number) => Math.round(Math.max(LOWEST, Math.min(mostHeight(), h)));

  const saidOf = useMemo(() => new Map(trays.map((t) => [t.id, t.said])), [trays]);

  return (
    <TraysContext.Provider value={context}>
      <SaidContext.Provider value={saidOf}>
        <div ref={root} className={cx(styles['trays'])} {...tip.on} data-trays="">
          {phone && <Tabs label={p.tabsLabel} parts={trays} tab={p.tab} onTab={onTab} />}
          {p.strip !== undefined && !phone && (
            <Strip
              ref={strip}
              label={p.strip.label}
              parts={trays}
              isHidden={!isFolded}
              onOpen={(id) => {
                goTo.current = id;
                p.strip?.onUnfold();
              }}
            />
          )}
          {/* Folded, the lists rest: they keep their place, and read nothing for rows that nobody sees. */}
          <Activity mode={isFolded ? 'hidden' : 'visible'}>
            <div ref={row} className={cx(styles['cards'])}>
              {trays.map((t, i) => (
                <Fragment key={t.id}>
                  {i > 0 && !phone && (
                    <Handle
                      label={p.widthLabel(trays[i - 1]?.title ?? '', t.title)}
                      value={now}
                      at={i - 1}
                      onMove={(from, by, isDone) => {
                        change({ widths: moved(from, i - 1, by), height: sizes.height }, isDone);
                      }}
                      onReset={() => {
                        change({ widths: null, height: sizes.height });
                      }}
                    />
                  )}
                  {(!phone || t.id === p.tab) && t.card}
                </Fragment>
              ))}
            </div>
            {!phone && (
              <Handle
                isFlat
                label={p.heightLabel}
                value={() => [tall()]}
                at={0}
                onMove={([from = 0], by, isDone) => {
                  change({ widths, height: clampHeight(from + by) }, isDone);
                }}
                onReset={() => {
                  change({ widths, height: null });
                }}
              />
            )}
          </Activity>
          <Tip tip={tip.tip} />
        </div>
      </SaidContext.Provider>
    </TraysContext.Provider>
  );
}

/** An edge that can be dragged, or moved with the arrows (an APG window splitter); a double click gives the usual size. */
function Handle(p: {
  readonly label: string;
  /** Between rows, not columns. */
  readonly isFlat?: boolean;
  /** The sizes as they are now, and which of them is before the edge. */
  readonly value: () => readonly number[];
  readonly at: number;
  readonly onMove: (from: readonly number[], by: number, isDone: boolean) => void;
  readonly onReset: () => void;
}): JSX.Element {
  const isFlat = p.isFlat === true;
  const grab = useRef<{ readonly at: number; readonly from: readonly number[] } | null>(null);
  const [value, setValue] = useState(NARROWEST);
  const place = (e: PointerEvent) => (isFlat ? e.clientY : e.clientX);
  const move = (e: PointerEvent, isDone: boolean): void => {
    const g = grab.current;
    if (g !== null) p.onMove(g.from, place(e) - g.at, isDone);
  };
  const onKey = (e: KeyboardEvent): void => {
    const [less, more] = isFlat ? ['ArrowUp', 'ArrowDown'] : ['ArrowLeft', 'ArrowRight'];
    if (e.key === 'Enter') p.onReset();
    else if (e.key === less || e.key === more) {
      const by = (e.key === more ? 1 : -1) * STEP * (e.shiftKey ? 4 : 1);
      const from = p.value();
      p.onMove(from, by, true);
      setValue((from[p.at] ?? 0) + by);
    } else return;
    e.preventDefault();
    e.stopPropagation();
  };
  return (
    // A window splitter is focusable (APG): its keys move it.
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
    <div
      role="separator"
      aria-orientation={isFlat ? 'horizontal' : 'vertical'}
      aria-label={p.label}
      aria-valuenow={Math.round(value)}
      aria-valuemin={isFlat ? LOWEST : NARROWEST}
      // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
      tabIndex={0}
      className={cx(styles[isFlat ? 'handleFlat' : 'handle'])}
      onFocus={() => {
        setValue(p.value()[p.at] ?? NARROWEST);
      }}
      onDoubleClick={p.onReset}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        grab.current = { at: place(e), from: p.value() };
      }}
      onPointerMove={(e) => {
        move(e, false);
      }}
      onPointerUp={(e) => {
        if (grab.current !== null && place(e) !== grab.current.at) move(e, true);
        grab.current = null;
      }}
      onPointerCancel={() => {
        grab.current = null;
      }}
      onKeyDown={onKey}
    />
  );
}
