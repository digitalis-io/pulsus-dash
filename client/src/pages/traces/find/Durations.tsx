/**
 * Requests by time and duration (SRF-040), counted, for whatever the query finds. A drag selects a part; with the keys the
 * arrows go from cell to cell and S begins a selection. Our own events stand in it as lines. The same as a table: Shift+T.
 */
import {
  useEffect,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from 'react';
import type { Annotation } from '../../../api/types';
import { useBoxCanvas } from '../../../charts/useBoxCanvas';
import { cssVar } from '../../../explore/query/cssVar';
import { formatMoment } from '../../../i18n/format';
import { count, tf } from '../../../i18n/messages.tracesFind';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { Icon } from '../../../kit/Icon';
import { inTextField } from '../../../kit/inTextField';
import { Tooltip } from '../../../kit/Tooltip';
import type { TraceSelected } from '../../../state/tracesParams';
import { useResolvedTheme } from '../../../theme/useResolvedTheme';
import type { Uncounted } from './asks';
import {
  countAt,
  countIn,
  isInTime,
  rowBounds,
  selectionOf,
  type Cell,
  type DurationGrid,
} from './bucketGrid';
import { GridTable } from './GridTable';
import { paintGrid, Place, PLOT } from './paintGrid';
import { Failed, Slow } from './Reading';
import { amount, between, notesWords, timeBetween } from './said';
import { MOST, type Picture, type ReadState } from './useFind';
import styles from './FindPage.module.css';

/** A press that moves less than this is no drag, px. */
const STILL = 4;
/** Lines of events whose words are written; the rest say them on pointing. */
const MOST_EVENTS = 40;

export interface DurationsProps {
  readonly picture: Picture | null;
  readonly state: ReadState;
  readonly ofRequests: boolean;
  readonly uncounted: Uncounted | null;
  readonly sel: TraceSelected | null;
  readonly events: readonly Annotation[];
  readonly now: number;
  readonly timeZone: string;
  readonly onSelect: (sel: TraceSelected | null, o: { readonly replace: boolean }) => void;
  /** Puts its durations into the query; null: they can't be. */
  readonly onAdd: ((sel: TraceSelected) => void) | null;
  readonly onZoom: (sel: TraceSelected) => void;
  readonly say: (words: string) => void;
  readonly sizeRef: (el: HTMLDivElement | null) => void;
}

interface Drag {
  readonly from: Cell;
  readonly x: number;
  readonly y: number;
  readonly to: Cell | null;
}

export function Durations({ sizeRef, ...p }: DurationsProps): JSX.Element {
  const { picture, state } = p;
  const grid = picture?.grid ?? null;
  const [table, setTable] = useState(false);
  const [draft, setDraft] = useState<TraceSelected | null>(null);
  const shown = draft ?? p.sel;
  const canTable = grid !== null && grid.rows > 0;

  // Shift+T anywhere on the page but in a field (T22-013).
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent): void => {
      if (e.defaultPrevented || !e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key.toLowerCase() !== 't' || inTextField(e.composedPath()[0] ?? e.target)) return;
      e.preventDefault();
      setTable((on) => !on);
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, []);

  return (
    <section
      className={cx(styles['card'], styles['picture'])}
      aria-label={tf(p.ofRequests ? 'pic.name' : 'pic.name.steps')}
      data-old={state.isOld ? '' : undefined}
      data-picture=""
    >
      <header className={cx(styles['picHead'])}>
        {grid !== null && shown !== null && !state.isOld ? (
          <Selected {...p} grid={grid} sel={shown} />
        ) : (
          <>
            <PictureWords {...p} />
            <span className={cx(styles['grow'])} />
            {canTable && !table && <span className={cx(styles['hint'])}>{tf('pic.hint')}</span>}
          </>
        )}
        {canTable && !table && (
          <Tooltip label={tf('pic.table')} placement="bottom end">
            <Button
              variant="ghost"
              className={cx(styles['icon'])}
              aria-label={tf('pic.table')}
              onPress={() => {
                setTable(true);
              }}
            >
              <Icon name="list" />
            </Button>
          </Tooltip>
        )}
      </header>
      {state.error !== null && <Failed words={tf('pic.failed')} state={state} />}
      <div ref={sizeRef} className={cx(styles['stage'])}>
        {picture === null || grid === null ? (
          state.isReading && <Slow words={tf('pic.reading')} />
        ) : grid.rows === 0 ? (
          <div className={cx(styles['nothing'])}>
            <p>{tf('pic.none')}</p>
            <p>{tf('pic.none.out')}</p>
          </div>
        ) : table ? (
          <GridTable
            grid={grid}
            now={p.now}
            timeZone={p.timeZone}
            onClose={() => {
              setTable(false);
            }}
          />
        ) : (
          <Cells {...p} grid={grid} shown={shown} setDraft={setDraft} />
        )}
      </div>
    </section>
  );
}

/** How many there are, and whether all of them were counted. */
function PictureWords(p: Omit<DurationsProps, 'sizeRef'>): JSX.Element | null {
  const { picture, uncounted } = p;
  if (picture === null || p.state.isOld) return p.state.isOld ? <span>{tf('pic.old')}</span> : null;
  const { grid, traces, isCut, notes } = picture;
  if (grid.rows === 0) return null;
  const said = notesWords(tf('pic.cut'), traces === null && isCut, notes);
  const how =
    traces === null
      ? tf('pic.byTime')
      : uncounted !== null && isCut
        ? tf(`pic.sample.${uncounted}`, { n: count(MOST) })
        : tf('pic.allFound');
  return (
    <p className={cx(styles['amount'])}>
      <b>{amount(grid.total, p.ofRequests)}</b> {how}
      {said !== '' && `. ${said}`}
    </p>
  );
}

/** What is selected, and what can be done with it. */
function Selected(
  p: Omit<DurationsProps, 'sizeRef'> & { readonly grid: DurationGrid; readonly sel: TraceSelected },
) {
  const { grid, sel, now, timeZone } = p;
  const isHere = isInTime(grid, sel);
  return (
    <div className={cx(styles['selected'])} data-selected="">
      <span>
        {isHere ? (
          <>
            <b>
              {tf('pic.selected', {
                n: count(countIn(grid, sel)),
                all: amount(grid.total, p.ofRequests),
              })}
            </b>{' '}
            {between(sel.min, sel.max)}, {timeBetween(sel.from, sel.to, now, timeZone)}
          </>
        ) : (
          tf('pic.sel.out')
        )}
      </span>
      {isHere && (
        <>
          {p.onAdd !== null && (
            <Button className={cx(styles['small'])} onPress={() => p.onAdd?.(sel)}>
              {tf('pic.sel.add')}
            </Button>
          )}
          <Button
            className={cx(styles['small'])}
            onPress={() => {
              p.onZoom(sel);
            }}
          >
            {tf('pic.sel.zoom')}
          </Button>
        </>
      )}
      <Tooltip label={tf('pic.sel.drop')} placement="bottom end">
        <Button
          variant="ghost"
          className={cx(styles['icon'])}
          aria-label={tf('pic.sel.drop')}
          onPress={() => {
            p.onSelect(null, { replace: false });
          }}
        >
          <Icon name="x" />
        </Button>
      </Tooltip>
    </div>
  );
}

function Cells(
  p: Omit<DurationsProps, 'sizeRef'> & {
    readonly grid: DurationGrid;
    readonly shown: TraceSelected | null;
    readonly setDraft: (s: TraceSelected | null) => void;
  },
): JSX.Element {
  const { grid, shown, setDraft, now, timeZone, say } = p;
  const theme = useResolvedTheme();
  const [cursor, setCursor] = useState<Cell | null>(null);
  /** Where a selection by the keys began. */
  const [anchor, setAnchor] = useState<Cell | null>(null);
  const [tip, setTip] = useState<{ cell: Cell; x: number; y: number } | null>(null);
  const [focused, setFocused] = useState(false);
  const drag = useRef<Drag | null>(null);
  const place = useRef<Place | null>(null);
  const marks = useRef<HTMLDivElement>(null);
  const events = p.events.slice(0, MOST_EVENTS);
  const times = events.map((e) => e.at);
  const { ref, ask } = useBoxCanvas((g, size) => {
    place.current = new Place(grid, size, times.length > 0);
    paintGrid(g, size, grid, theme, {
      sel: shown,
      cursor: focused ? cursor : null,
      events: times,
      timeZone,
    });
    layEvents(marks.current, place.current, times);
  });
  useEffect(ask, [ask, tip]);

  const cellTime = ({ c }: Cell): string => {
    const from = grid.from + c * grid.step;
    return timeBetween(from, from + grid.step, now, timeZone);
  };
  const cellTook = ({ r }: Cell): string => between(...rowBounds(grid, r));
  const cellWords = (c: Cell): string =>
    tf('say.cell', {
      n: amount(countAt(grid, c), p.ofRequests),
      took: cellTook(c),
      time: cellTime(c),
    });
  const selWords = (s: TraceSelected): string =>
    tf('say.sel', {
      n: count(countIn(grid, s)),
      took: between(s.min, s.max),
      time: timeBetween(s.from, s.to, now, timeZone),
    });

  const at = (e: PointerEvent<HTMLCanvasElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  const onDown = (e: PointerEvent<HTMLCanvasElement>): void => {
    const { x, y } = at(e);
    const cell =
      e.button === 0 && place.current?.isIn(x, y) === true ? place.current.cellAt(x, y) : null;
    if (cell === null) return;
    drag.current = { from: cell, x, y, to: null };
    setAnchor(null);
    setCursor(cell);
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onMove = (e: PointerEvent<HTMLCanvasElement>): void => {
    const { x, y } = at(e);
    const cell = place.current?.cellAt(x, y) ?? null;
    const d = drag.current;
    if (d !== null && cell !== null) {
      if (d.to === null && Math.hypot(x - d.x, y - d.y) < STILL) return;
      drag.current = { ...d, to: cell };
      setDraft(selectionOf(grid, d.from, cell));
      setTip(null);
      return;
    }
    const isOn = cell !== null && place.current?.isIn(x, y) === true && countAt(grid, cell) > 0;
    setTip(isOn && e.pointerType !== 'touch' ? { cell, x: e.clientX, y: e.clientY } : null);
  };
  const onUp = (e: PointerEvent<HTMLCanvasElement>): void => {
    const d = drag.current;
    drag.current = null;
    if (d === null) return;
    if (d.to === null) {
      // A press says what the cell has, also to a finger, which can't point.
      if (countAt(grid, d.from) > 0) setTip({ cell: d.from, x: e.clientX, y: e.clientY });
      say(cellWords(d.from));
      return;
    }
    const sel = selectionOf(grid, d.from, d.to);
    setDraft(null);
    p.onSelect(sel, { replace: false });
    say(selWords(sel));
  };
  const drop = (): void => {
    drag.current = null;
    setAnchor(null);
    setDraft(null);
  };

  const onKeyDown = (e: KeyboardEvent): void => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const from = cursor ?? busiest(grid);
    const go = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] }[
      e.key
    ];
    if (go !== undefined) {
      const by = e.shiftKey ? 5 : 1;
      const [dc = 0, dr = 0] = go;
      const to = {
        c: Math.max(0, Math.min(grid.columns - 1, from.c + dc * by)),
        r: Math.max(0, Math.min(grid.rows - 1, from.r + dr)),
      };
      setCursor(to);
      if (anchor === null) say(cellWords(to));
      else {
        const sel = selectionOf(grid, anchor, to);
        setDraft(sel);
        say(selWords(sel));
      }
    } else if (e.key.toLowerCase() === 's' && !e.shiftKey) {
      if (anchor !== null) return;
      setCursor(from);
      setAnchor(from);
      setDraft(selectionOf(grid, from, from));
      say(tf('say.start'));
    } else if (e.key === 'Enter' && anchor !== null) {
      const sel = selectionOf(grid, anchor, from);
      drop();
      p.onSelect(sel, { replace: false });
      say(selWords(sel));
    } else if (e.key === 'Escape' && (anchor !== null || p.sel !== null)) {
      if (anchor === null) p.onSelect(null, { replace: false });
      drop();
      say(tf('say.dropped'));
    } else return;
    e.preventDefault();
    e.stopPropagation();
  };

  return (
    <>
      <canvas
        ref={ref}
        className={cx(styles['cells'])}
        tabIndex={0}
        // It has keys of its own, and says what they lead to.
        // eslint-disable-next-line jsx-a11y/no-interactive-element-to-noninteractive-role
        role="application"
        aria-roledescription={tf('pic.role')}
        aria-label={tf('pic.label', { name: tf(p.ofRequests ? 'pic.name' : 'pic.name.steps') })}
        onPointerDown={onDown}
        onPointerMove={onMove}
        onPointerUp={onUp}
        onPointerCancel={drop}
        onPointerLeave={() => {
          setTip(null);
        }}
        onFocus={(e) => {
          setFocused(e.currentTarget.matches(':focus-visible'));
        }}
        onBlur={() => {
          setFocused(false);
          drop();
        }}
        onKeyDown={onKeyDown}
      />
      <div ref={marks} className={cx(styles['events'])}>
        {events.map((e) => (
          <span key={e.id} title={`${e.text}, ${formatMoment(e.at, now, timeZone)}`}>
            {e.text}
          </span>
        ))}
      </div>
      {tip !== null && (
        <CellTip x={tip.x} y={tip.y}>
          <b>{amount(countAt(grid, tip.cell), p.ofRequests)}</b>
          <span>
            {cellTook(tip.cell)}, {cellTime(tip.cell)}
          </span>
        </CellTip>
      )}
    </>
  );
}

/** Where the keys begin: at the cell with the most. */
function busiest(g: DurationGrid): Cell {
  let at = 0;
  g.counts.forEach((n, i) => {
    if (n > (g.counts[at] ?? 0)) at = i;
  });
  return { c: at % g.columns, r: Math.floor(at / g.columns) };
}

/** Puts the words of the events at their lines, those that would cover the one before out of sight. */
function layEvents(el: HTMLElement | null, place: Place, times: readonly number[]): void {
  let end = -Infinity;
  const { left } = PLOT;
  [...(el?.children ?? [])].forEach((child, i) => {
    if (!(child instanceof HTMLElement)) return;
    const x = place.x(times[i] ?? 0);
    const w = child.offsetWidth;
    // At the left of the line, as long as there is room.
    const from = x - w < left ? x : x - w;
    const isIn = x >= left && x <= left + place.w && from > end;
    child.style.setProperty('--x', String(Math.round(from)));
    child.toggleAttribute('data-out', !isIn);
    if (isIn) end = from + w + 4;
  });
}

function CellTip(p: { readonly x: number; readonly y: number; readonly children: ReactNode }) {
  const x = Math.min(p.x + 14, window.innerWidth - 250);
  const y = p.y + 70 > window.innerHeight ? p.y - 56 : p.y + 16;
  return (
    <div
      ref={(el) => {
        cssVar('--tip-x', String(x))(el);
        cssVar('--tip-y', String(y))(el);
      }}
      role="tooltip"
      className={cx(styles['tip'])}
    >
      {p.children}
    </div>
  );
}
