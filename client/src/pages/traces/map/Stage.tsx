/**
 * The map (SRF-087, T23-047), flat or standing (`scene.ts`). Flat: boxes that are buttons, over lines on a canvas. Wider or higher than its room, it scrolls;
 * nothing in it gets smaller than can be read. A press on a box or a line chooses it, and what it hangs together with stays
 * bright. The arrows go from box to box: up and down in a column, on to what is called most, back to who calls it most.
 */
import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type JSX,
  type KeyboardEvent,
  type PointerEvent,
  type RefObject,
} from 'react';
import type { TraceAttribute } from '../../../api/traces';
import { BoxScene } from '../../../charts/BoxScene';
import { onFrame, useBoxCanvas } from '../../../charts/useBoxCanvas';
import { cssVar } from '../../../explore/query/cssVar';
import { count, tm } from '../../../i18n/messages.tracesMap';
import { cx } from '../../../kit/cx';
import { reducedMotion, subscribeMotion } from '../../../theme/motion';
import { StateEncoding } from '../../../theme/stateEncoding';
import { useResolvedTheme } from '../../../theme/useResolvedTheme';
import { around, isBad, isHinted, isMaybe, type MapBox, type MapLine } from './boxes';
import { chipsOf, type Chip, type ChipOf } from './chips';
import { curve, nearest, width } from './curves';
import { placed, type Column, type Placed, type Rect } from './layout';
import { DASH_LENGTH, paintLines, type DrawnLine, type LineState } from './paintLines';
import { specOf, standingOf } from './scene';
import { Tip, type TipOf } from './Tip';
import {
  columnWords,
  hasOwnName,
  nameOf,
  percent,
  sharedStart,
  stateWords,
  subParts,
  subWords,
} from './words';
import styles from './MapPage.module.css';

/** Before it has been laid out. */
const ROOM = { w: 960, h: 600 };
/** So near is on a line, px. */
const REACH = 7;
/** Lines with their share of failures beside them. */
const CHIPS = 12;
/** Px a second. */
const SPEED = 42;

/** The sign of what may fail: nobody is known to have taken the calls. */
export const MAYBE = '?';

export interface Chosen {
  /** Of a box, or where a line begins. */
  readonly key: string | null;
  /** Where the line ends; null: a box is chosen. */
  readonly into: string | null;
}

export interface StageProps {
  readonly columns: readonly Column[];
  readonly lines: readonly MapLine[];
  readonly by: TraceAttribute;
  readonly chosen: Chosen;
  readonly onBox: (key: string | null) => void;
  readonly onLine: (from: string, to: string) => void;
  /** To the field that finds a box. */
  readonly onFind: () => void;
  /** To what is known of what is chosen, where that stands below the map. */
  readonly onFacts: () => void;
  readonly say: (key: string) => void;
  /** It stands up (ADR-0100), or is asked to. */
  readonly stands: boolean;
  readonly onStands: (to: boolean) => void;
  /** The engine is there, as far as is known. */
  readonly can3d: boolean;
  readonly onCan3d: (can: boolean) => void;
  /** Where the switch for that is. */
  readonly switchIn: Element | null;
}

/** The size of what an element shows, and the element. */
function useRoom(
  scrollerRef: RefObject<HTMLDivElement | null>,
): readonly [(el: HTMLDivElement | null) => void, typeof ROOM] {
  const [room, setRoom] = useState(ROOM);
  const ref = useCallback(
    (el: HTMLDivElement | null) => {
      scrollerRef.current = el;
      if (el === null) return undefined;
      const measure = (): void => {
        const [w, h] = [el.clientWidth, el.clientHeight];
        if (w > 0 && h > 0) setRoom((r) => (r.w === w && r.h === h ? r : { w, h }));
      };
      measure();
      const o = new ResizeObserver(measure);
      o.observe(el);
      return () => {
        o.disconnect();
      };
    },
    [scrollerRef],
  );
  return [ref, room];
}

export function drawnLines(lines: readonly MapLine[], at: Placed): DrawnLine[] {
  const most = lines.reduce((n, l) => Math.max(n, l.rate ?? 0), 0);
  return lines.flatMap((l) => {
    const [a, b] = [at.rects.get(l.from), at.rects.get(l.to)];
    if (a === undefined || b === undefined) return [];
    return [
      { from: l.from, to: l.to, curve: curve(a, b), px: width(l.rate, most), isBad: isBad(l) },
    ];
  });
}

const lineKey = (l: { readonly from: string; readonly to: string }): string => `${l.from}\n${l.to}`;
/** The failing ones that have their share beside them: those with the most calls. */
export function badLines(
  lines: readonly MapLine[],
  drawn: readonly DrawnLine[],
): (ChipOf & { readonly of: DrawnLine })[] {
  const failed = new Map(lines.map((l) => [lineKey(l), l.failed]));
  return drawn
    .filter((l) => l.isBad)
    .sort((a, b) => b.px - a.px)
    .slice(0, CHIPS)
    .map((of) => {
      const key = lineKey(of);
      const text = tm('chip.bad', { n: percent(failed.get(key) ?? 0) });
      return { key, text, curve: of.curve, of };
    });
}

const AROUND = 12;
/** Scrolls `el` no further than it must for `r` to be in sight. */
function bringIn(el: HTMLElement | null, r: Rect): void {
  if (el === null || el.clientWidth === 0) return;
  const to = (from: number, size: number, at: number, long: number): number =>
    at - AROUND < from ? at - AROUND : Math.max(from, at + long + AROUND - size);
  el.scrollLeft = to(el.scrollLeft, el.clientWidth, r.x, r.w);
  el.scrollTop = to(el.scrollTop, el.clientHeight, r.y, r.h);
}

/** What stays bright; null: all. */
function brightOf(lines: readonly MapLine[], c: Chosen): ReadonlySet<string> | null {
  if (c.key === null) return null;
  return c.into === null ? around(lines, c.key) : new Set([c.key, c.into]);
}

export function Stage(p: StageProps): JSX.Element {
  const { columns, lines, by, chosen } = p;
  const theme = useResolvedTheme();
  const still = useSyncExternalStore(subscribeMotion, reducedMotion);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const [room, size] = useRoom(scrollerRef);
  // What of the 2D picture was in sight when the map stood up: it stands up out of just that.
  const [from, setFrom] = useState({ x: 0, y: 0 });
  useLayoutEffect(() => {
    const el = scrollerRef.current;
    // Whoever turned it: the switch, a key, or the address.
    if (p.stands && el !== null) setFrom({ x: el.scrollLeft, y: el.scrollTop });
  }, [p.stands]);
  const world = useRef<HTMLDivElement>(null);
  const at = useMemo(() => placed(columns, size.w, size.h), [columns, size]);
  const drawn = useMemo(() => drawnLines(lines, at), [lines, at]);
  const curves = useMemo(() => drawn.map((l) => l.curve), [drawn]);
  const [over, setOver] = useState<Chosen>({ key: null, into: null });
  const [tip, setTip] = useState<TipOf | null>(null);
  const looked = chosen.key === null ? over : chosen;
  const bright = useMemo(() => brightOf(lines, looked), [lines, looked]);

  const stateOf = (l: DrawnLine): LineState => {
    if (looked.key === null || bright === null) return 'plain';
    const isIn =
      looked.into === null
        ? bright.has(l.from) && bright.has(l.to)
        : l.from === looked.key && l.to === looked.into;
    return isIn ? 'lit' : 'dim';
  };
  const phase = useRef(0);
  const { ref: canvas, ask } = useBoxCanvas((g) => {
    paintLines(g, drawn, stateOf, theme, phase.current);
  });
  // Only what is looked at runs: a page that is left alone does nothing.
  const runs = looked.key !== null && !still;
  useLayoutEffect(() => {
    if (!runs) return undefined;
    let last = NaN;
    let cancel = (): void => undefined;
    const step = (now: number): void => {
      // The system may have asked for rest since.
      if (reducedMotion()) return;
      if (!Number.isNaN(last))
        phase.current = (phase.current + ((now - last) / 1000) * SPEED) % DASH_LENGTH;
      last = now;
      cancel = onFrame(step);
      ask();
    };
    cancel = onFrame(step);
    return () => {
      cancel();
    };
  }, [runs, ask]);

  // What is chosen beside the map comes into sight on it; the page itself stays where it is.
  // A refresh that leaves it where it was scrolls nothing: somebody may be looking elsewhere by now.
  const shown = chosen.key === null ? undefined : at.rects.get(chosen.key);
  const broughtIn = useRef('');
  useLayoutEffect(() => {
    const place =
      shown === undefined ? '' : `${String(shown.x)} ${String(shown.y)} ${chosen.key ?? ''}`;
    if (shown !== undefined && place !== broughtIn.current)
      bringIn(world.current?.parentElement ?? null, shown);
    broughtIn.current = place;
  }, [shown, chosen.key]);

  const boxes = useMemo(() => columns.flatMap((c) => c.boxes), [columns]);
  // Names stand without what nearly all of them begin with.
  const start = useMemo(
    () => sharedStart(boxes.filter(hasOwnName).map((b) => nameOf(b, by))),
    [boxes, by],
  );
  const known = useMemo(() => new Map(boxes.map((b) => [b.key, b])), [boxes]);
  const [stop, setStop] = useState<string | null>(null);
  const first = boxes.find((b) => b.look !== null) ?? boxes[0];
  const tab = known.has(stop ?? '')
    ? stop
    : known.has(chosen.key ?? '')
      ? chosen.key
      : (first?.key ?? null);

  const go = (key: string | undefined): void => {
    if (key === undefined) return;
    const el = world.current?.querySelector<HTMLElement>(`[data-box="${CSS.escape(key)}"]`);
    el?.focus({ preventScroll: true });
    el?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    p.say(key);
  };
  const onKeyDown = (e: KeyboardEvent): void => {
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const key = e.target instanceof HTMLElement ? e.target.dataset['box'] : undefined;
    if (key === undefined) return;
    const next = towards(e.key, key, columns, lines, at.rects);
    if (next !== null) go(next);
    else if (e.key === 'Escape' && chosen.key !== null) p.onBox(null);
    else if (e.key === '/') p.onFind();
    else return;
    e.preventDefault();
  };

  const place = (e: { clientX: number; clientY: number }): readonly [number, number] => {
    const r = world.current?.getBoundingClientRect();
    return [e.clientX - (r?.left ?? 0), e.clientY - (r?.top ?? 0)];
  };
  const lineAt = (e: { clientX: number; clientY: number }): DrawnLine | undefined =>
    drawn[nearest(curves, ...place(e), REACH)];
  const onPointerMove = (e: PointerEvent): void => {
    if (e.pointerType === 'touch') return;
    const el = e.target instanceof Element ? e.target.closest<HTMLElement>('[data-box]') : null;
    const key = el?.dataset['box'];
    const line = key === undefined ? lineAt(e) : undefined;
    const now: Chosen =
      key !== undefined ? { key, into: null } : { key: line?.from ?? null, into: line?.to ?? null };
    if (now.key !== over.key || now.into !== over.into) setOver(now);
    setTip(now.key === null ? null : { ...now, key: now.key, x: e.clientX, y: e.clientY });
  };
  const leave = (): void => {
    setOver({ key: null, into: null });
    setTip(null);
  };
  const bad = useMemo(() => badLines(lines, drawn), [lines, drawn]);
  // Where they stand goes by where they stood.
  const [chips, setChips] = useState<{ readonly of: typeof bad; readonly all: readonly Chip[] }>(
    () => ({ of: bad, all: chipsOf(bad, at) }),
  );
  if (chips.of !== bad) setChips({ of: bad, all: chipsOf(bad, at, chips.all) });

  const standing = useMemo(
    () => standingOf(columns, lines, at, size.w, theme),
    [columns, lines, at, size.w, theme],
  );
  const title = tm('stand.title');
  const spec = useMemo(
    () =>
      specOf(standing, {
        columns,
        at,
        sight: { ...from, ...size },
        pose: p.stands ? 'stand' : 'plan',
        title,
        nameOf: (b) => shortName(b, by, start),
        stateOf: stateWords,
        bright,
        chosen: chosen.key,
      }),
    [standing, columns, at, from, size, p.stands, title, by, start, bright, chosen.key],
  );
  const scene = useRef<HTMLDivElement>(null);
  const flat = (
    <div ref={room} className={cx(styles['scroll'])} data-scroll-fade="">
      {/* eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- the keys are those of its buttons, and a line is in the lists and the table, too */}
      <div
        ref={(el) => {
          world.current = el;
          cssVar('--w', String(at.w))(el);
          cssVar('--h', String(at.h))(el);
        }}
        className={cx(styles['world'])}
        role="group"
        aria-label={tm('map.label', { n: count(boxes.length) })}
        data-line={over.into === null ? undefined : ''}
        onKeyDown={onKeyDown}
        onPointerMove={onPointerMove}
        onPointerLeave={leave}
        onClick={(e) => {
          if (e.target instanceof Element && e.target.closest('[data-box]') !== null) return;
          const line = lineAt(e);
          if (line === undefined) p.onBox(null);
          else p.onLine(line.from, line.to);
        }}
      >
        <canvas ref={canvas} className={cx(styles['lines'])} aria-hidden="true" />
        {columns.map((c, i) => (
          <span
            key={String(c.tier)}
            ref={cssVar('--x', String(at.middles[i] ?? 0))}
            className={cx(styles['column'], styles[`hue${String(i % 6)}`])}
          >
            {columnWords(c)}
          </span>
        ))}
        {columns.map((c, i) =>
          c.boxes.map((b) => (
            <Box
              key={b.key}
              box={b}
              by={by}
              start={start}
              rect={at.rects.get(b.key)}
              hue={i % 6}
              isChosen={chosen.key === b.key && chosen.into === null}
              isDim={bright !== null && !bright.has(b.key)}
              tab={tab === b.key ? 0 : -1}
              onFocus={setStop}
              onPress={(key) => {
                p.onBox(chosen.key === key && chosen.into === null ? null : key);
              }}
            />
          )),
        )}
        {bad.map((l, i) => {
          const { x = 0, y = 0 } = chips.all[i] ?? {};
          return (
            <span
              key={l.key}
              ref={(el) => {
                cssVar('--x', String(Math.round(x)))(el);
                cssVar('--y', String(Math.round(y)))(el);
              }}
              className={cx(
                styles['chip'],
                StateEncoding.failing.className,
                stateOf(l.of) === 'dim' && styles['dim'],
              )}
              data-chip={l.key}
              aria-hidden="true"
            >
              {l.text}
            </span>
          );
        })}
      </div>
    </div>
  );
  return (
    <div className={cx(styles['stage'])} data-map="">
      <div ref={scene} className={cx(styles['scene'])}>
        <BoxScene
          spec={spec}
          frame={standing.frame}
          flat={flat}
          switchIn={p.switchIn}
          onCan={p.onCan3d}
          onPose={(pose) => {
            leave();
            p.onStands(pose === 'stand');
          }}
          onHover={(id, where) => {
            const key = id === null ? undefined : standing.keys[id];
            if (key === undefined) {
              leave();
              return;
            }
            const r = scene.current?.getBoundingClientRect();
            setOver({ key, into: null });
            setTip({ key, into: null, x: where.x + (r?.left ?? 0), y: where.y + (r?.top ?? 0) });
          }}
          onSelect={(id) => {
            const key = id === null ? null : (standing.keys[id] ?? null);
            p.onBox(key === chosen.key && chosen.into === null ? null : key);
          }}
        />
      </div>
      <Foot chosen={chosen} known={known} by={by} onFacts={p.onFacts} />
      <Key boxes={boxes} hasBad={bad.length > 0} start={start} stands={p.stands && p.can3d} />
      {tip !== null && <Tip of={tip} boxes={known} lines={lines} by={by} />}
    </div>
  );
}

/** The name without what nearly all begin with. */
function shortName(b: MapBox, by: TraceAttribute, start: string): string {
  const name = nameOf(b, by);
  return hasOwnName(b) && name.startsWith(start) ? name.slice(start.length) : name;
}

/** Where an arrow leads from a box; undefined: nowhere, null: it is no arrow. */
export function towards(
  arrow: string,
  key: string,
  columns: readonly Column[],
  lines: readonly MapLine[],
  rects: ReadonlyMap<string, Rect>,
): string | undefined | null {
  const c = columns.findIndex((x) => x.boxes.some((b) => b.key === key));
  const of = columns[c]?.boxes ?? [];
  const i = of.findIndex((b) => b.key === key);
  if (arrow === 'ArrowDown') return of[i + 1]?.key;
  if (arrow === 'ArrowUp') return of[i - 1]?.key;
  const way = arrow === 'ArrowRight' ? 1 : arrow === 'ArrowLeft' ? -1 : 0;
  if (way === 0) return null;
  const x = rects.get(key)?.x ?? 0;
  const isOn = (to: string): boolean => ((rects.get(to)?.x ?? x) - x) * way > 0;
  const [line] = lines
    .filter((l) => (way > 0 ? l.from === key && isOn(l.to) : l.to === key && isOn(l.from)))
    .sort((a, b) => b.count - a.count);
  if (line !== undefined) return way > 0 ? line.to : line.from;
  // Nobody is called: the box beside it.
  const y = rects.get(key)?.y ?? 0;
  const near = (b: MapBox): number => Math.abs((rects.get(b.key)?.y ?? 0) - y);
  return [...(columns[c + way]?.boxes ?? [])].sort((a, b) => near(a) - near(b))[0]?.key;
}

function Box(p: {
  readonly box: MapBox;
  readonly by: TraceAttribute;
  /** Left out of the name. */
  readonly start: string;
  readonly rect: Rect | undefined;
  readonly hue: number;
  readonly isChosen: boolean;
  readonly isDim: boolean;
  readonly tab: 0 | -1;
  readonly onFocus: (key: string) => void;
  readonly onPress: (key: string) => void;
}): JSX.Element | null {
  const { box: b, rect } = p;
  const el = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (rect === undefined) return;
    const style = el.current?.style;
    style?.setProperty('--x', String(rect.x));
    style?.setProperty('--y', String(rect.y));
    style?.setProperty('--w', String(rect.w));
    style?.setProperty('--h', String(rect.h));
  }, [rect]);
  if (rect === undefined) return null;
  const name = nameOf(b, p.by);
  const sub = subWords(b);
  const state = b.look === null ? null : b.look === 'slow' ? 'degraded' : 'failing';
  return (
    <button
      ref={el}
      type="button"
      className={cx(
        styles['box'],
        styles[`hue${String(p.hue)}`],
        state !== null && StateEncoding[state].className,
        isHinted(b) && StateEncoding.failing.className,
      )}
      data-box={b.key}
      data-look={b.look ?? undefined}
      data-maybe={isMaybe(b) ? '' : undefined}
      data-few={isHinted(b) ? '' : undefined}
      data-kind={b.gone ? 'gone' : b.of.length > 0 ? 'joined' : b.recorded ? undefined : 'outside'}
      data-dim={p.isDim ? '' : undefined}
      aria-pressed={p.isChosen}
      tabIndex={p.tab}
      onFocus={() => {
        p.onFocus(b.key);
      }}
      onClick={() => {
        p.onPress(b.key);
      }}
    >
      <span
        className={cx(styles['srOnly'])}
      >{`${name}, ${sub}${b.recorded || b.of.length > 0 ? '' : `, ${tm('key.outside')}`}`}</span>
      {/* The same with a name that fits. */}
      <b aria-hidden="true">
        {(state !== null || isMaybe(b)) && (
          <i>{state === null || b.look === 'untold' ? MAYBE : StateEncoding[state].glyph}</i>
        )}
        <span>{shortName(b, p.by, p.start)}</span>
      </b>
      <small aria-hidden="true" data-state={stateWords(b) === '' ? undefined : ''}>
        {subParts(b).map((x) => (
          <span key={x}>{x}</span>
        ))}
      </small>
    </button>
  );
}

/** In a small window the facts are below the map, out of sight: what is chosen, and the way there. */
function Foot({
  chosen,
  known,
  by,
  onFacts,
}: {
  readonly chosen: Chosen;
  readonly known: ReadonlyMap<string, MapBox>;
  readonly by: TraceAttribute;
  readonly onFacts: () => void;
}): JSX.Element | null {
  const box = known.get(chosen.key ?? '');
  if (box === undefined) return null;
  const into = known.get(chosen.into ?? '');
  const name = nameOf(box, by);
  return (
    <button type="button" className={cx(styles['foot'])} onClick={onFacts}>
      <span>
        {into === undefined ? (
          <>
            <b>{name}</b> {subWords(box)}
          </>
        ) : (
          <b>{tm('line.title', { a: name, b: nameOf(into, by) })}</b>
        )}
      </span>
      <span>{tm('foot.facts')}</span>
    </button>
  );
}

/** What the forms and colours mean, of those that are there. */
function Key({
  boxes,
  hasBad,
  start,
  stands,
}: {
  readonly boxes: readonly MapBox[];
  readonly hasBad: boolean;
  readonly start: string;
  readonly stands: boolean;
}): JSX.Element {
  const has = (f: (b: MapBox) => boolean): boolean => boxes.some(f);
  return (
    <ul className={cx(styles['key'])}>
      {stands && (
        <li>{tm(boxes.some((b) => b.tier === null) ? 'stand.height.uncalled' : 'stand.height')}</li>
      )}
      <li>
        <i data-key="calls" />
        {tm('key.calls')}
      </li>
      {hasBad && (
        <li className={StateEncoding.failing.className}>
          <i data-key="bad" />
          {tm('key.bad')}
        </li>
      )}
      {has((b) => b.look === 'failed') && (
        <li className={StateEncoding.failing.className}>
          <i data-key="state">{StateEncoding.failing.glyph}</i>
          {tm('key.failed')}
        </li>
      )}
      {has(isMaybe) && (
        <li className={StateEncoding.failing.className}>
          <i data-key="state">{MAYBE}</i>
          {tm('key.untold')}
        </li>
      )}
      {has((b) => isHinted(b) && !isMaybe(b)) && (
        <li className={StateEncoding.failing.className}>
          <i data-key="seen" />
          {tm('key.seen')}
        </li>
      )}
      {has((b) => b.look === 'slow') && (
        <li className={StateEncoding.degraded.className}>
          <i data-key="state">{StateEncoding.degraded.glyph}</i>
          {tm('key.slow')}
        </li>
      )}
      {has((b) => !b.recorded && !b.gone) && (
        <li>
          <i data-key="outside" />
          {tm('key.outside')}
        </li>
      )}
      {has((b) => b.of.length > 0) && (
        <li>
          <i data-key="joined" />
          {tm('key.joined')}
        </li>
      )}
      {start !== '' && <li>{tm('key.start', { start })}</li>}
    </ul>
  );
}
