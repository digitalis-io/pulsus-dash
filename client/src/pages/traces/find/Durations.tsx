/**
 * Requests by time and duration (SRF-040), counted, for whatever the query finds. A drag selects a part; with the keys the
 * arrows go from cell to cell and S begins a selection. Our own events stand in it as lines. The same as a table: Shift+T.
 */
import {
  useEffect,
  useMemo,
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
import { IconButton } from '../../../kit/IconButton';
import { inTextField } from '../../../kit/inTextField';
import { Section } from '../../../kit/Section';
import { HUES } from '../../explore/browse/hues';
import { Tooltip } from '../../../kit/Tooltip';
import type { TraceSelected } from '../../../state/tracesParams';
import { useResolvedTheme } from '../../../theme/useResolvedTheme';
import type { Uncounted } from './asks';
import {
  countAt,
  countIn,
  countOf,
  isInTime,
  rowBounds,
  sameCell,
  selectionOf,
  type Cell,
  type DurationGrid,
} from './bucketGrid';
import { GridTable } from './GridTable';
import { layWords, paintGrid, Place, PLOT } from './paintGrid';
import { Failed, Slow } from './Reading';
import { amount, between, notesWords, timeBetween } from './said';
import type { Listed, Picture, ReadState } from './useFind';
import styles from './FindPage.module.css';

/** A press that moves less than this is no drag, px. */
const STILL = 4;
/** Events whose words are written, the newest; the lines of all say them on pointing and to the keys. */
const MOST_EVENTS = 40;
/** As near is pointing at a line, px. */
const NEAR = 5;
/** Of many at one place, the newest. */
const MOST_SAID = 5;

export interface DurationsProps {
  readonly picture: Picture | null;
  readonly state: ReadState;
  readonly ofRequests: boolean;
  readonly uncounted: Uncounted | null;
  readonly sel: TraceSelected | null;
  /** The traces that are listed; null: not those of this query and selection. */
  readonly listed: Listed | null;
  readonly events: readonly Annotation[];
  readonly eventsFailed: boolean;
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
  /** Of the picture that it began in. */
  readonly grid: DurationGrid;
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
  const selected = grid !== null && shown !== null && !state.isOld ? shown : null;
  const head =
    grid !== null && selected !== null
      ? selectedWords({ ...p, grid, sel: selected, isDraft: draft !== null })
      : pictureWords(p);

  // Shift+T anywhere on the page but in a field (T22-013).
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent): void => {
      if (e.defaultPrevented || !e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key.toLowerCase() !== 't' || inTextField(e.composedPath()[0] ?? e.target)) return;
      e.preventDefault();
      // A selection that was begun has nowhere to go on there.
      setDraft(null);
      setTable((on) => !on);
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, []);

  return (
    <Section
      hue={HUES.result}
      isFilled
      isPadded
      title={head.title}
      count={head.about}
      aria-label={tf(p.ofRequests ? 'pic.name' : 'pic.name.steps')}
      data-old={state.isOld ? '' : undefined}
      data-picture=""
      actions={
        <>
          <span className={cx(styles['tools'])}>
            {selected !== null && grid !== null ? (
              <SelectedTools
                isHere={isInTime(grid, selected)}
                onAdd={p.onAdd && (() => p.onAdd?.(selected))}
                onZoom={() => {
                  p.onZoom(selected);
                }}
                onDrop={() => {
                  setDraft(null);
                  if (p.sel !== null) p.onSelect(null, { replace: false });
                }}
              />
            ) : (
              <>
                {canTable && !table && <span className={cx(styles['hint'])}>{tf('pic.hint')}</span>}
                <span inert aria-hidden="true" className={cx(styles['kept'])}>
                  <SelectedTools
                    isHere
                    onAdd={p.onAdd && nothing}
                    onZoom={nothing}
                    onDrop={nothing}
                  />
                </span>
              </>
            )}
          </span>
          {canTable && !table && (
            <Tooltip label={tf('pic.table')} placement="bottom end">
              <IconButton
                icon="list"
                aria-label={tf('pic.table')}
                onPress={() => {
                  setDraft(null);
                  setTable(true);
                }}
              />
            </Tooltip>
          )}
        </>
      }
    >
      <div className={cx(styles['filling'])}>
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
              ofRequests={p.ofRequests}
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
      </div>
    </Section>
  );
}

/** What a panel's head says. */
interface Head {
  readonly title: string;
  readonly about: string;
}

/** How many there are, and whether all of them were counted. */
function pictureWords(p: Omit<DurationsProps, 'sizeRef'>): Head {
  const { picture, uncounted } = p;
  const name = tf(p.ofRequests ? 'pic.name' : 'pic.name.steps');
  const missing = p.eventsFailed ? tf('pic.noEvents') : '';
  if (p.state.isOld) {
    const { from, to } = p.state.of;
    return {
      title: name,
      about: tf('pic.old', { time: timeBetween(from, to, p.now, p.timeZone) }),
    };
  }
  if (picture === null || picture.grid.rows === 0) return { title: name, about: missing };
  const { grid, traces, isCut, notes } = picture;
  const said = notesWords(tf('pic.cut'), traces === null && isCut, notes);
  const how =
    traces === null
      ? tf('pic.byTime')
      : uncounted !== null && isCut
        ? tf(`pic.sample.${uncounted}`, { n: count(traces.length) })
        : tf('pic.allFound');
  return {
    title: amount(grid.total, p.ofRequests),
    about: [how, said, missing].filter((x) => x !== '').join('. '),
  };
}

/**
 * How many are selected: as the picture counts them; where it can't, as the list has them, if it has all. Blank: nobody
 * knows.
 */
function amountOf(p: OfSelection): string {
  const { grid, sel, listed, ofRequests } = p;
  const n = countOf(grid, sel);
  if (n !== null) return tf('pic.selected', { n: count(n), all: amount(grid.total, ofRequests) });
  if (p.isDraft || listed === null || listed.isCut) return '';
  return amount(
    listed.among === null
      ? listed.traces.reduce((sum, t) => sum + t.matched, 0)
      : listed.traces.length,
    ofRequests,
  );
}

type OfSelection = Omit<DurationsProps, 'sizeRef'> & {
  readonly grid: DurationGrid;
  readonly sel: TraceSelected;
  /** It isn't ended yet, so nothing is listed for it. */
  readonly isDraft: boolean;
};

function selectedWords(p: OfSelection): Head {
  const { grid, sel, now, timeZone } = p;
  const name = tf(p.ofRequests ? 'pic.name' : 'pic.name.steps');
  if (!isInTime(grid, sel)) return { title: name, about: tf('pic.sel.out') };
  const n = amountOf(p);
  return {
    title: n === '' ? name : n,
    about: `${between(sel.min, sel.max)}, ${timeBetween(sel.from, sel.to, now, timeZone)}`,
  };
}

const nothing = (): void => undefined;

/** What can be done with what is selected. Out of sight it keeps their line free where that is one of its own. */
function SelectedTools(p: {
  readonly isHere: boolean;
  readonly onAdd: (() => void) | null;
  readonly onZoom: () => void;
  readonly onDrop: () => void;
}): JSX.Element {
  return (
    <span data-selected={p.onDrop === nothing ? undefined : ''} className={cx(styles['selected'])}>
      {p.isHere && (
        <>
          {p.onAdd !== null && (
            <Button variant="ghost" onPress={p.onAdd}>
              {tf('pic.sel.add')}
            </Button>
          )}
          <Button variant="ghost" onPress={p.onZoom}>
            {tf('pic.sel.zoom')}
          </Button>
        </>
      )}
      <Tooltip label={tf('pic.sel.drop')} placement="bottom end">
        <IconButton icon="x" aria-label={tf('pic.sel.drop')} onPress={p.onDrop} />
      </Tooltip>
    </span>
  );
}

/** What is said where somebody points. */
interface Tip {
  readonly cell: Cell | null;
  readonly events: readonly Annotation[];
  readonly x: number;
  readonly y: number;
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
  const [tip, setTip] = useState<Tip | null>(null);
  const [focused, setFocused] = useState(false);
  // A refresh moves the time on: what was pointed at stays at its time and duration, not at its place.
  const [of, setOf] = useState(grid);
  if (of !== grid) {
    setOf(grid);
    setTip(null);
    if (cursor !== null) setCursor(sameCell(of, grid, cursor));
    if (anchor !== null) setAnchor(sameCell(of, grid, anchor));
  }
  const drag = useRef<Drag | null>(null);
  const place = useRef<Place | null>(null);
  const marks = useRef<HTMLDivElement>(null);
  /** From left to right, however they come. */
  const events = useMemo(() => [...p.events].sort((a, b) => a.at - b.at), [p.events]);
  const written = useMemo(() => events.slice(-MOST_EVENTS), [events]);
  /** Where the words of each stand, px. */
  const words = useRef<ReturnType<typeof layWords>>([]);
  const { ref, ask } = useBoxCanvas((g, size) => {
    const own = new Place(grid, size, events.length > 0);
    place.current = own;
    paintGrid(g, size, grid, theme, {
      sel: shown,
      cursor: focused ? cursor : null,
      events: events.map((e) => e.at),
      timeZone,
    });
    words.current = putWords(
      marks.current,
      own,
      written.map((e) => e.at),
    );
  });
  useEffect(ask, [ask, tip]);

  const eventWords = (e: Annotation): string => `${e.text}, ${formatMoment(e.at, now, timeZone)}`;
  /** The events whose lines or words are at a place. */
  const eventsAt = (x: number, y: number): readonly Annotation[] => {
    const own = place.current;
    if (own === null || x < PLOT.left || x > PLOT.left + own.w || y > own.top + own.h) return [];
    const under =
      y < own.top ? words.current.findIndex((w) => w !== null && x >= w.from && x <= w.to) : -1;
    const named = written[under];
    return named === undefined
      ? events.filter((e) => Math.abs(own.x(e.at) - x) <= NEAR).slice(-MOST_SAID)
      : [named];
  };
  const cellTime = ({ c }: Cell): string => {
    const from = grid.from + c * grid.step;
    return timeBetween(from, from + grid.step, now, timeZone);
  };
  const cellTook = ({ r }: Cell): string => between(...rowBounds(grid, r));
  const cellWords = (c: Cell): string => {
    const cell = tf('say.cell', {
      n: amount(countAt(grid, c), p.ofRequests),
      took: cellTook(c),
      time: cellTime(c),
    });
    const from = grid.from + c.c * grid.step;
    const own = events.filter((e) => e.at >= from && e.at < from + grid.step).slice(-MOST_SAID);
    return own.length === 0
      ? cell
      : tf('say.events', { cell, events: own.map(eventWords).join('; ') });
  };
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
  /** What there is to say of a place: its cell, and our events at it. */
  const tipAt = (e: PointerEvent<HTMLCanvasElement>): Tip | null => {
    const { x, y } = at(e);
    const isIn = place.current?.isIn(x, y) === true;
    const cell = isIn ? (place.current?.cellAt(x, y) ?? null) : null;
    const own = {
      cell: cell !== null && countAt(grid, cell) > 0 ? cell : null,
      events: eventsAt(x, y),
    };
    return own.cell === null && own.events.length === 0
      ? null
      : { ...own, x: e.clientX, y: e.clientY };
  };
  const onDown = (e: PointerEvent<HTMLCanvasElement>): void => {
    const { x, y } = at(e);
    const cell =
      e.button === 0 && place.current?.isIn(x, y) === true ? place.current.cellAt(x, y) : null;
    if (cell === null) return;
    drag.current = { grid, from: cell, x, y, to: null };
    setTip(null);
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
      setDraft(selectionOf(grid, sameCell(d.grid, grid, d.from), cell));
      setTip(null);
      return;
    }
    if (e.pointerType !== 'touch') setTip(tipAt(e));
  };
  const onUp = (e: PointerEvent<HTMLCanvasElement>): void => {
    const d = drag.current;
    drag.current = null;
    if (d === null) return;
    const from = sameCell(d.grid, grid, d.from);
    if (d.to === null) {
      // A press says what the cell has, also to a finger, which can't point.
      setTip(tipAt(e));
      say(cellWords(from));
      return;
    }
    const sel = selectionOf(grid, from, place.current?.cellAt(at(e).x, at(e).y) ?? from);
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
        onPointerCancel={() => {
          setTip(null);
          drop();
        }}
        onPointerLeave={(e) => {
          // A finger that is lifted leaves, too: what its press said stays until the next one.
          if (e.pointerType !== 'touch') setTip(null);
        }}
        onFocus={(e) => {
          setFocused(e.currentTarget.matches(':focus-visible'));
        }}
        onBlur={() => {
          setFocused(false);
          setTip(null);
          drop();
        }}
        onKeyDown={onKeyDown}
      />
      <div ref={marks} className={cx(styles['events'])}>
        {written.map((e) => (
          <span key={e.id}>{e.text}</span>
        ))}
      </div>
      {tip !== null && (
        <CellTip x={tip.x} y={tip.y}>
          {tip.events.map((e) => (
            <b key={e.id}>{eventWords(e)}</b>
          ))}
          {tip.cell !== null && (
            <>
              <b>{amount(countAt(grid, tip.cell), p.ofRequests)}</b>
              <span>
                {cellTook(tip.cell)}, {cellTime(tip.cell)}
              </span>
            </>
          )}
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

/** Puts the words of events at their lines, and those without room out of sight. */
function putWords(
  el: HTMLElement | null,
  place: Place,
  times: readonly number[],
): ReturnType<typeof layWords> {
  const all = [...(el?.children ?? [])].filter((x) => x instanceof HTMLElement);
  const laid = layWords(
    times.map((t) => place.x(t)),
    all.map((x) => x.offsetWidth),
    place,
  );
  all.forEach((x, i) => {
    const own = laid[i] ?? null;
    if (own !== null) x.style.setProperty('--x', String(Math.round(own.from)));
    x.toggleAttribute('data-out', own === null);
  });
  return laid;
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
