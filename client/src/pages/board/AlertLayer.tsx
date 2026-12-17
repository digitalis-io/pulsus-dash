/**
 * A board line panel's alert layer (#526 part B §4.3; ALR-092, ALR-093, T27-013 (a), (b)): a DOM
 * layer over the 2D plot (`ChartFrame`'s `overlay`), placed from each frame summary. The renderer
 * draws the firing tint and the range areas behind the series and reserves the lanes' band under
 * the plot (`VisSpec.alerts`); this layer draws the rest:
 *
 * - **Lines**: one solid `StaticValueLine` per bound in its rule's health, with the notch mark at the
 *   plot's right edge; none for a value off the axis. One chip a rule at the right edge (its line,
 *   else the edge it is off with ↑ or ↓; a range at its upper drawn bound, else the lower, ↑↓ when
 *   it straddles the plot), pushed 2 px apart downwards; it opens the panel's Alerts list at the
 *   rule. "+n more" under the last chip opens the list.
 * - **Lanes**: an SVG under the plot, lane k at `5k`, 4 px high on a `chart-grid` track: Firing
 *   solid, Firing·Silenced at `opacity.alert-silenced`, maintenance the same with a 1 px top edge,
 *   Pending hatched in `text-muted`, NoData and Error hatched in `unknown`, Unknown dotted; spans
 *   merged per pixel. The fold's "+n" label left of lane 4.
 * - **Marks**: ⚠ at each onset (its rule's health text), ✓ at each resolution (`ok` text), in a 12 px
 *   row on the plot's bottom; marks under 12 px apart merge and ⚠ wins.
 * - **Cues**: 🔇 for each silenced span, 🛠 for each maintenance span (centred under 10 px, else at
 *   its start), 16 px targets; cues under 12 px apart group by kind (`🔇3 🛠1`), never dropped.
 * - **Listbox**: one tab stop over the lanes, an option per span and per fold label, named from the
 *   span's own rule span and count; ←/→ in time, ↑/↓ across lanes, Enter opens the list at the
 *   span's rule, Esc clears. A tooltip (aria-hidden) on hover and on the active option.
 *
 * - **Notes** (Explore, #647): a span of a rule whose threshold compares another query than the one
 *   shown ends its option name and its tooltip with the note (", threshold on query C").
 *
 * Placement runs in layout effects through refs (CSSOM, T01-010; no React state per summary), each
 * one measured as `performance.measure('alert-layer')` (§4.4: ≤ 2 ms for 4 lanes × 200 spans).
 */
import {
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent,
  type PointerEvent,
} from 'react';
import type { PanelRule } from '../../alerts/boardAlerts';
import { exploreNote } from '../../alerts/exploreAlerts';
import {
  alertModel,
  outcomeProblems,
  type LaneSpan,
  type PanelAlertModel,
  type ProblemsOf,
} from '../../alerts/overlays';
import type { PanelOutcome } from '../../boards/panelRun';
import { ta } from '../../alerts/t';
import { CHIP_H, StaticValueLine, type StaticChip } from '../../charts/ValueHandle';
import { px, timeToX, valueToY } from '../../charts/valueY';
import type { AxisScale, FrameSummary, ThresholdState } from '../../engine/api';
import { formatHourMinute, formatValue, type Unit } from '../../i18n/format';
import { cx } from '../../kit/cx';
import { useTimeZone } from '../../state/timeZone';
import type { ExploreResult } from '../../vis/autovis';
import { size, space } from '../../styles/tokens';
import { StateEncoding } from '../../theme/stateEncoding';
import styles from './AlertLayer.module.css';

/** A lane's height and pitch, CSS px (`size.alert-lane` and the 1 px between). */
const LANE = size['alert-lane'];
const PITCH = LANE + 1;
/** The marks' row and their merge distance, CSS px. */
const MARK_ROW = space['3'];
/** Cues closer than this group. */
const CUE_GAP = space['3'];
/** A cue's target. */
const CUE_BOX = space['4'];
/** Spans narrower than this carry their cue at their centre. */
const CUE_NARROW = 10;
const SVG_NS = 'http://www.w3.org/2000/svg';

export interface AlertLayerProps {
  readonly model: PanelAlertModel;
  readonly summary: FrameSummary;
  readonly scale: AxisScale;
  readonly panelId: string;
  /** Opens the panel's Alerts list at the rule (null: the whole list). */
  readonly onOpenRule: (uid: string | null) => void;
}

/** What a board panel's chart takes of its alerts (#526 part B §4.1): the model and the list opener. */
export interface PanelChartAlerts {
  readonly model: PanelAlertModel;
  readonly panelId: string;
  readonly onOpenRule: (uid: string | null) => void;
}

/**
 * A board line panel's alert model (`alertModel`), memoised on its rules, unit and outcome, so a
 * 304 (the same rules object) keeps the model, the spec and the layer as they are; null without
 * rules or for another kind.
 */
export function usePanelAlertModel(
  rules: readonly PanelRule[],
  unit: Unit | null,
  outcome: PanelOutcome | null,
  line: boolean,
): PanelAlertModel | null {
  const fmt = useUnitFormat(unit);
  return useMemo(
    () =>
      line ? alertModel(rules, fmt, outcome === null ? null : outcomeProblems(outcome)) : null,
    [line, rules, fmt, outcome],
  );
}

/** A chart unit's value format (no unit: three significant digits). */
function useUnitFormat(unit: Unit | null): (v: number) => string {
  return useMemo(
    () =>
      unit === null
        ? (v: number) => formatValue(v, { kind: 'none' })
        : (v: number) => formatValue(v, unit),
    [unit],
  );
}

/**
 * Explore's alert model (#647 §3.3): `alertModel` over the rules covering the shown query, its
 * problem series the keys of `result`'s series among each `problem: 'exact'` rule's problem keys
 * (one query: a displayed key is its raw key), and `exploreNote` for a rule matched on a query its
 * threshold does not compare. Memoised as the board's, so a 304 keeps the model; null without
 * rules or for another kind.
 */
export function useExploreAlertModel(
  rules: readonly PanelRule[],
  unit: Unit | null,
  result: ExploreResult | null,
  line: boolean,
): PanelAlertModel | null {
  const fmt = useUnitFormat(unit);
  const problemsOf = useMemo((): ProblemsOf | null => {
    if (result?.kind !== 'series') return null;
    const { series } = result;
    return (rule) => {
      const raw = new Set(rule.problemKeys);
      return series.filter((s) => raw.has(s.key)).map((s) => s.key);
    };
  }, [result]);
  return useMemo(
    () => (line ? alertModel(rules, fmt, problemsOf, exploreNote) : null),
    [line, rules, fmt, problemsOf],
  );
}

/** How a span is painted. */
type Paint = 'solid' | 'silenced' | 'maint' | 'pending' | 'unknown' | 'dots';

function paintOf(s: LaneSpan['state']): Paint {
  switch (s) {
    case 'firing':
      return 'solid';
    case 'silenced':
      return 'silenced';
    case 'maintenance':
      return 'maint';
    case 'pending':
      return 'pending';
    case 'nodata':
    case 'error':
      return 'unknown';
    case 'unknown':
      return 'dots';
  }
}

/** The paint and health of a group of a lane's spans: their path's key. */
const keyOf = (s: LaneSpan): string => `${paintOf(s.state)}|${s.health}`;

/** An option of the listbox: a span, or the fold's label. */
interface Option {
  readonly id: string;
  readonly lane: number;
  /** Its index in the lane's model (the fold's label 0): stable across pans and zooms. */
  readonly key: number;
  /** Its span's start (the fold's label: −∞): where a pan moves an active option it hid. */
  readonly t: number;
  readonly span: LaneSpan | null;
  readonly label: string;
}

const stateName = (s: LaneSpan['state']): string => ta(`alerts.overlay.state.${s}`);

/** An option's name (§3.5), from its rule's own span and its count. */
function spanLabel(s: LaneSpan, hm: (t: number) => string): string {
  const { src } = s;
  const state = stateName(s.state);
  let text: string;
  if (src.clipped) {
    text = ta('alerts.lane.clipped', {
      title: s.title,
      state: state.toLowerCase(),
      from: hm(src.fromMs),
    });
    if (src.toMs !== null) text += ta('alerts.lane.until', { to: hm(src.toMs) });
  } else if (src.toMs === null) {
    text = ta('alerts.lane.open', { title: s.title, state, from: hm(src.fromMs) });
  } else {
    text = ta('alerts.lane.span', {
      title: s.title,
      state,
      from: hm(src.fromMs),
      to: hm(src.toMs),
    });
  }
  if (s.n !== null) text += ta('alerts.lane.firing', { n: s.n });
  return text + noteText(s);
}

/** A noted span's ending: ", threshold on query C" (#647); else nothing. */
function noteText(s: LaneSpan): string {
  if (s.note === null) return '';
  return ta('alerts.lane.note', { note: s.note.charAt(0).toLowerCase() + s.note.slice(1) });
}

/** The tooltip of a span: "checkout p99 · Firing · since 12:40 · 3 firing". */
function tipOf(s: LaneSpan, hm: (t: number) => string, truncated: boolean): string {
  const { src } = s;
  const state = stateName(s.state);
  const when = src.clipped
    ? ta('alerts.lane.already', { state: state.toLowerCase(), from: hm(src.fromMs) })
    : src.toMs === null
      ? ta('alerts.lane.since', { from: hm(src.fromMs) })
      : `${hm(src.fromMs)}–${hm(src.toMs)}`;
  const parts = [s.title, state, when];
  if (s.n !== null) parts.push(ta('alerts.overlay.firingCount', { n: s.n }));
  if (truncated) parts.push(ta('alerts.lane.incomplete'));
  return parts.join(' · ') + noteText(s);
}

/** Where a rule's chip goes (§4.3), before the overlap push. */
function chipAnchor(
  values: readonly number[],
  op: string,
  summary: FrameSummary,
  scale: AxisScale,
): { index: number; y: number; arrow: StaticChip['arrow'] } {
  const top = summary.plot.y;
  const bottom = summary.plot.y + summary.plot.height;
  const max = summary.valueAxis?.max ?? 0;
  const min = summary.valueAxis?.min ?? 0;
  const atLine = (y: number): number =>
    y - CHIP_H - space['1'] < top ? y + space['1'] : y - CHIP_H - space['1'];
  if (op !== 'inside' && op !== 'outside') {
    const v = values[0] ?? 0;
    const y = valueToY(v, summary, scale);
    if (y !== null) return { index: 0, y: atLine(y), arrow: '' };
    return v > max
      ? { index: 0, y: top, arrow: '↑' }
      : { index: 0, y: bottom - CHIP_H, arrow: '↓' };
  }
  const low = values[0] ?? 0;
  const high = values[1] ?? 0;
  const yHigh = valueToY(high, summary, scale);
  if (yHigh !== null) return { index: 1, y: atLine(yHigh), arrow: '' };
  const yLow = valueToY(low, summary, scale);
  if (yLow !== null) return { index: 0, y: atLine(yLow), arrow: '' };
  if (low > max) return { index: 0, y: top, arrow: '↑' };
  if (high < min) return { index: 0, y: bottom - CHIP_H, arrow: '↓' };
  return { index: 0, y: top, arrow: '↑↓' };
}

export function AlertLayer(p: AlertLayerProps): JSX.Element {
  const { model, summary, scale, onOpenRule } = p;
  const { plot } = summary;
  // The chips: anchored, then pushed 2 px apart downwards in their top order.
  const chips = useMemo(() => {
    const placed = model.lines.map((l) => ({
      rule: l.rule,
      ...chipAnchor(l.values, l.op, summary, scale),
    }));
    const order = [...placed].sort((a, b) => a.y - b.y);
    let prev = -Infinity;
    for (const c of order) {
      c.y = Math.max(c.y, prev + CHIP_H + space['0-5']);
      prev = c.y;
    }
    return new Map(placed.map((c) => [c.rule, c]));
  }, [model.lines, summary, scale]);
  const lastChip = Math.max(-Infinity, ...[...chips.values()].map((c) => c.y));
  const moreRef = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const b = moreRef.current;
    if (b === null) return;
    b.style.left = px(plot.x + plot.width - space['4']);
    b.style.top = px(Number.isFinite(lastChip) ? lastChip + CHIP_H + space['0-5'] : plot.y);
    b.style.height = px(CHIP_H);
  }, [plot, lastChip]);
  return (
    <div className={cx(styles['layer'])} data-alert-layer="">
      {model.lines.map((l) => {
        const c = chips.get(l.rule);
        return (
          <div key={l.rule} data-alert-rule-line={l.rule}>
            {l.values.map((v, k) => (
              <StaticValueLine
                key={String(k)}
                health={l.health}
                value={v}
                summary={summary}
                scale={scale}
                text={l.chip}
                off="hide"
                notch
                chip={
                  c?.index !== k
                    ? null
                    : {
                        y: c.y,
                        arrow: c.arrow,
                        onPress: () => {
                          onOpenRule(l.rule);
                        },
                      }
                }
              />
            ))}
          </div>
        );
      })}
      {model.moreLines > 0 && (
        <button
          ref={moreRef}
          type="button"
          className={cx(styles['more'])}
          data-alert-more=""
          onClick={() => {
            onOpenRule(null);
          }}
        >
          {ta('alerts.line.more', { n: model.moreLines })}
        </button>
      )}
      {model.lanes.length > 0 && <Lanes {...p} />}
    </div>
  );
}

/** The cues' targets (CSS px over the lanes) and their spans, for the hover. */
interface CueBox {
  readonly x0: number;
  readonly x1: number;
  readonly lane: number;
  readonly span: LaneSpan;
}

/** The lanes, their marks, cues and fold label, and the listbox over them. */
function Lanes(p: AlertLayerProps): JSX.Element {
  const { model, summary, panelId, onOpenRule } = p;
  const tz = useTimeZone();
  const uid = useId().replace(/[^A-Za-z0-9_-]/g, '');
  const ids = { muted: `alrt-hm-${uid}`, unknown: `alrt-hu-${uid}`, dots: `alrt-dt-${uid}` };
  // Each lane's path keys (paint and health): fixed per model.
  const keys = useMemo(
    () => model.lanes.map((l) => [...new Set(l.spans.map(keyOf))]),
    [model.lanes],
  );
  // The options: the spans drawn in the summary's window (and the fold's label), each with an id
  // of this chart's own (a board panel and its full screen show the same panel).
  const { fromMs, toMs } = summary;
  const options = useMemo((): Option[][] => {
    const hm = (t: number): string => formatHourMinute(t, tz);
    return model.lanes.map((l, lane) => {
      const own: Option[] = [];
      const base = l.id === 'fold' ? 1 : 0;
      const id = (key: number): string => `alrt-${uid}-${panelId}-${String(lane)}-${String(key)}`;
      if (l.id === 'fold') {
        own.push({
          id: id(0),
          lane,
          key: 0,
          t: -Infinity,
          span: null,
          label: ta('alerts.lane.fold', { n: l.folded, titles: l.foldTitles.join(', ') }),
        });
      }
      l.spans.forEach((s, k) => {
        if (!((s.toMs ?? Infinity) > fromMs && s.fromMs < toMs)) return;
        own.push({
          id: id(base + k),
          lane,
          key: base + k,
          t: s.fromMs,
          span: s,
          label: spanLabel(s, hm),
        });
      });
      return own;
    });
  }, [model.lanes, panelId, tz, uid, fromMs, toMs]);
  // The active option by its stable key; after a pan or zoom that hid it, the nearest drawn one
  // of its lane (else the first drawn one).
  const [active, setActive] = useState<{
    readonly lane: number;
    readonly key: number;
    readonly t: number;
  } | null>(null);
  const [hover, setHover] = useState<LaneSpan | null>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const marksRef = useRef<SVGSVGElement>(null);
  const cuesRef = useRef<HTMLDivElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const foldRef = useRef<HTMLSpanElement>(null);
  const ringRef = useRef<SVGRectElement>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const cueBoxes = useRef<CueBox[]>([]);
  const rows = model.lanes.length;
  const listed = options.some((os) => os.length > 0);
  const cur = resolve(options, active);
  const activeOpt = cur === null ? null : (options[cur.lane]?.[cur.i] ?? null);
  const choose = (lane: number, i: number): void => {
    const o = options[lane]?.[i];
    if (o !== undefined) setActive({ lane, key: o.key, t: o.t });
  };

  useLayoutEffect(() => {
    performance.mark('alert-layer:start');
    const { plot } = summary;
    const top = plot.y + plot.height + 1;
    const right = plot.x + plot.width;
    const svg = svgRef.current;
    if (svg !== null) {
      svg.style.top = px(top);
      svg.setAttribute('width', String(Math.max(0, right)));
      svg.setAttribute('height', String(rows * PITCH));
    }
    const box = boxRef.current;
    if (box !== null) {
      box.style.left = px(plot.x);
      box.style.top = px(top);
      box.style.width = px(Math.max(0, plot.width));
      box.style.height = px(rows * PITCH);
    }
    // The tracks and span paths, by their data attributes (no ref per element).
    const paths = new Map<string, SVGElement>();
    for (const el of svg?.querySelectorAll<SVGElement>('[data-alert-at]') ?? []) {
      const at = el.getAttribute('data-alert-at') ?? '';
      if (at === 'track') {
        el.setAttribute('x', String(plot.x));
        el.setAttribute('width', String(Math.max(0, plot.width)));
      } else {
        paths.set(at, el);
      }
    }
    const x = (t: number): number => timeToX(summary, t);
    const inView = (s: LaneSpan): boolean =>
      (s.toMs ?? Infinity) > summary.fromMs && s.fromMs < summary.toMs;
    // The spans, merged per pixel per paint and health.
    model.lanes.forEach((lane, k) => {
      for (const key of keys[k] ?? []) {
        const maint = key.startsWith('maint|');
        let d = '';
        let edge = '';
        let open: [number, number] | null = null;
        const flush = (): void => {
          if (open === null) return;
          const w = Math.max(1, open[1] - open[0]);
          const at = open[0].toFixed(1);
          d += `M${at} 0h${w.toFixed(1)}v${String(LANE)}h${(-w).toFixed(1)}Z`;
          if (maint) edge += `M${at} 0h${w.toFixed(1)}v1h${(-w).toFixed(1)}Z`;
        };
        for (const s of lane.spans) {
          if (keyOf(s) !== key || !inView(s)) continue;
          const x0 = x(s.fromMs);
          const x1 = x(s.toMs ?? summary.toMs);
          if (open !== null && x0 - open[1] < 1) open[1] = Math.max(open[1], x1);
          else {
            flush();
            open = [x0, x1];
          }
        }
        flush();
        paths.get(`${String(k)}:${key}`)?.setAttribute('d', d);
        if (maint) paths.get(`${String(k)}:${key}:edge`)?.setAttribute('d', edge);
      }
    });
    // The fold's label, right-aligned left of lane 4.
    const fold = foldRef.current;
    if (fold !== null) {
      fold.style.left = px(plot.x - space['0-5']);
      fold.style.top = px(top + (rows - 1) * PITCH + LANE / 2);
    }
    placeMarks(marksRef.current, model, summary);
    cueBoxes.current = placeCues(cuesRef.current, model, summary, top);
    // The active option's ring.
    const ring = ringRef.current;
    if (ring !== null) {
      if (activeOpt === null) ring.setAttribute('visibility', 'hidden');
      else {
        const s = activeOpt.span;
        const x0 = s === null ? plot.x : x(s.fromMs);
        const x1 = s === null ? right : x(s.toMs ?? summary.toMs);
        ring.setAttribute('visibility', 'visible');
        ring.setAttribute('x', String(x0 - 1));
        ring.setAttribute('y', String(activeOpt.lane * PITCH - 1));
        ring.setAttribute('width', String(Math.max(2, x1 - x0 + 2)));
        ring.setAttribute('height', String(LANE + 2));
      }
    }
    performance.measure('alert-layer', 'alert-layer:start');
  }, [summary, model, keys, rows, activeOpt]);

  // The tooltip: the hovered span, else the active option's.
  const tipSpan = hover ?? activeOpt?.span ?? null;
  useLayoutEffect(() => {
    const tip = tipRef.current;
    if (tip === null || tipSpan === null) return;
    const { plot } = summary;
    tip.style.left = px(Math.min(timeToX(summary, tipSpan.fromMs), plot.x + plot.width));
    tip.style.top = px(plot.y + plot.height + 1 + rows * PITCH + space['1']);
  }, [tipSpan, summary, rows]);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (e.key === 'Escape') {
      if (active === null) return;
      e.preventDefault();
      e.stopPropagation();
      setActive(null);
      return;
    }
    const at = cur ?? firstOf(options);
    if (at === null) return;
    const lane = options[at.lane] ?? [];
    switch (e.key) {
      case 'ArrowRight':
      case 'ArrowLeft': {
        e.preventDefault();
        e.stopPropagation();
        const step = cur === null ? 0 : e.key === 'ArrowRight' ? 1 : -1;
        choose(at.lane, Math.min(lane.length - 1, Math.max(0, at.i + step)));
        return;
      }
      case 'ArrowDown':
      case 'ArrowUp': {
        e.preventDefault();
        e.stopPropagation();
        const dir = e.key === 'ArrowDown' ? 1 : -1;
        const t = lane[at.i]?.span?.fromMs ?? -Infinity;
        for (let k = at.lane + dir; k >= 0 && k < options.length; k += dir) {
          const os = options[k] ?? [];
          if (os.length === 0) continue;
          choose(k, nearest(os, t));
          return;
        }
        choose(at.lane, at.i);
        return;
      }
      case 'Enter': {
        const o = lane[at.i];
        if (o === undefined) return;
        e.preventDefault();
        choose(at.lane, at.i);
        onOpenRule(o.span?.rule ?? null);
        return;
      }
    }
  };

  const onPointerMove = (e: PointerEvent<HTMLDivElement>): void => {
    const r = e.currentTarget.getBoundingClientRect();
    const { plot } = summary;
    const xIn = e.clientX - r.left + plot.x;
    const yIn = e.clientY - r.top;
    const cue = cueBoxes.current.find(
      (c) =>
        xIn >= c.x0 && xIn <= c.x1 && Math.abs(yIn - (c.lane * PITCH + LANE / 2)) <= CUE_BOX / 2,
    );
    if (cue !== undefined) {
      setHover(cue.span);
      return;
    }
    const lane = model.lanes[Math.floor(yIn / PITCH)];
    if (lane === undefined || !(plot.width > 0)) {
      setHover(null);
      return;
    }
    const span = summary.toMs - summary.fromMs;
    const t = summary.fromMs + ((xIn - plot.x) / plot.width) * span;
    const slack = (2 / plot.width) * span;
    setHover(
      lane.spans.find((s) => s.fromMs - slack <= t && (s.toMs ?? Infinity) + slack > t) ?? null,
    );
  };

  const hatch = (id: string, cls: string) => (
    <pattern
      id={id}
      width="4"
      height="4"
      patternUnits="userSpaceOnUse"
      patternTransform="rotate(45)"
    >
      <rect className={cx(styles[cls])} width="1.5" height="4" />
    </pattern>
  );
  const fold = model.lanes.at(-1);
  return (
    <>
      <svg ref={svgRef} className={cx(styles['lanes'])} data-alert-lanes="" aria-hidden="true">
        <defs>
          {hatch(ids.muted, 'hatchMuted')}
          <g className={cx(StateEncoding.unknown.className)}>
            {hatch(ids.unknown, 'hatchUnknown')}
          </g>
          <pattern id={ids.dots} width="3" height="4" patternUnits="userSpaceOnUse">
            <rect className={cx(styles['hatchMuted'])} y="1.5" width="1" height="1" />
          </pattern>
        </defs>
        {model.lanes.map((lane, k) => (
          <g
            key={lane.id}
            data-alert-lane={lane.id}
            transform={`translate(0 ${String(k * PITCH)})`}
          >
            <rect className={cx(styles['track'])} height={LANE} data-alert-at="track" />
            {(keys[k] ?? []).map((key) => {
              const [paint, health] = key.split('|') as [Paint, ThresholdState];
              const fill =
                paint === 'pending'
                  ? `url(#${ids.muted})`
                  : paint === 'unknown'
                    ? `url(#${ids.unknown})`
                    : paint === 'dots'
                      ? `url(#${ids.dots})`
                      : undefined;
              return (
                <g key={key} className={cx(StateEncoding[health].className)}>
                  <path
                    data-alert-at={`${String(k)}:${key}`}
                    className={cx(styles[paint])}
                    {...(fill === undefined ? {} : { fill })}
                    data-alert-paint={paint}
                  />
                  {paint === 'maint' && (
                    <path
                      data-alert-at={`${String(k)}:${key}:edge`}
                      className={cx(styles['edge'])}
                    />
                  )}
                </g>
              );
            })}
          </g>
        ))}
        <rect ref={ringRef} className={cx(styles['ring'])} visibility="hidden" rx="1" />
      </svg>
      <svg ref={marksRef} className={cx(styles['marks'])} height={MARK_ROW} aria-hidden="true" />
      <div ref={cuesRef} className={cx(styles['cues'])} aria-hidden="true" />
      {fold?.id === 'fold' && (
        <span ref={foldRef} className={cx(styles['fold'])} data-alert-fold="" aria-hidden="true">
          {`+${String(fold.folded)}`}
        </span>
      )}
      {/* Lanes with no span (and no fold) have nothing to list: no stop, no empty listbox. */}
      {listed && (
        <div
          ref={boxRef}
          className={cx(styles['listbox'])}
          role="listbox"
          tabIndex={0}
          aria-label={ta('alerts.lane.listbox')}
          {...(activeOpt === null ? {} : { 'aria-activedescendant': activeOpt.id })}
          onFocus={() => {
            if (cur !== null) return;
            const f = firstOf(options);
            if (f !== null) choose(f.lane, f.i);
          }}
          onKeyDown={onKeyDown}
          onPointerMove={onPointerMove}
          onPointerLeave={() => {
            setHover(null);
          }}
        >
          {options.flat().map((o) => (
            <span
              key={o.id}
              id={o.id}
              role="option"
              aria-selected={activeOpt?.id === o.id}
              className={cx(styles['option'])}
            >
              {o.label}
            </span>
          ))}
        </div>
      )}
      <div
        ref={tipRef}
        className={cx(styles['tip'])}
        data-alert-tip=""
        aria-hidden="true"
        hidden={tipSpan === null}
      >
        {tipSpan === null ? '' : tipOf(tipSpan, (t) => formatHourMinute(t, tz), model.truncated)}
      </div>
    </>
  );
}

/** Writes the marks row: ⚠ at onsets, ✓ at resolutions, merged under 12 px (⚠ wins). */
function placeMarks(
  marks: SVGSVGElement | null,
  model: PanelAlertModel,
  summary: FrameSummary,
): void {
  if (marks === null) return;
  const { plot } = summary;
  marks.style.top = px(plot.y + plot.height - MARK_ROW);
  marks.setAttribute('width', String(Math.max(0, plot.x + plot.width)));
  const all = model.lanes
    .flatMap((lane) =>
      lane.marks
        .filter((m) => m.atMs >= summary.fromMs && m.atMs <= summary.toMs)
        .map((m) => ({
          x: timeToX(summary, m.atMs),
          kind: m.kind,
          health: healthAt(lane.spans, m.atMs),
        })),
    )
    .sort((a, b) => a.x - b.x);
  const groups: { x: number; kind: 'onset' | 'resolved'; health: ThresholdState }[] = [];
  for (const m of all) {
    const g = groups.at(-1);
    if (g !== undefined && m.x - g.x < MARK_ROW) {
      if (m.kind === 'onset' && g.kind !== 'onset') {
        g.kind = 'onset';
        g.health = m.health;
      }
    } else groups.push({ ...m });
  }
  marks.replaceChildren(
    ...groups.map((g) => {
      const t = document.createElementNS(SVG_NS, 'text');
      t.setAttribute('x', String(Math.round(g.x)));
      t.setAttribute('y', String(MARK_ROW - 2));
      t.setAttribute('data-alert-mark', g.kind);
      const enc = g.kind === 'onset' ? StateEncoding[g.health] : StateEncoding.ok;
      t.setAttribute('class', cx(styles['mark'], enc.className));
      t.textContent = g.kind === 'onset' ? '⚠' : '✓';
      return t;
    }),
  );
}

/** Writes the cues (🔇, 🛠) on their lanes, grouped under 12 px; returns their targets. */
function placeCues(
  cues: HTMLDivElement | null,
  model: PanelAlertModel,
  summary: FrameSummary,
  top: number,
): CueBox[] {
  if (cues === null) return [];
  cues.style.top = px(top);
  const all: { x: number; kind: 'silenced' | 'maintenance'; lane: number; span: LaneSpan }[] = [];
  model.lanes.forEach((lane, k) => {
    for (const s of lane.spans) {
      if (s.state !== 'silenced' && s.state !== 'maintenance') continue;
      if (!((s.toMs ?? Infinity) > summary.fromMs && s.fromMs < summary.toMs)) continue;
      const x0 = timeToX(summary, s.fromMs);
      const x1 = timeToX(summary, s.toMs ?? summary.toMs);
      const x = x1 - x0 < CUE_NARROW ? (x0 + x1) / 2 : x0 + CUE_BOX / 2;
      all.push({ x, kind: s.state, lane: k, span: s });
    }
  });
  all.sort((a, b) => a.lane - b.lane || a.x - b.x);
  const groups: { lane: number; items: typeof all }[] = [];
  for (const c of all) {
    const g = groups.at(-1);
    const prev = g?.items.at(-1);
    if (g !== undefined && prev !== undefined && g.lane === c.lane && c.x - prev.x < CUE_GAP) {
      g.items.push(c);
    } else groups.push({ lane: c.lane, items: [c] });
  }
  const boxes: CueBox[] = [];
  cues.replaceChildren(
    ...groups.map((g) => {
      const count = (k: string): number => g.items.filter((c) => c.kind === k).length;
      const first = g.items[0];
      const text =
        g.items.length === 1
          ? first?.kind === 'silenced'
            ? '🔇'
            : '🛠'
          : [
              count('silenced') > 0 ? `🔇${String(count('silenced'))}` : '',
              count('maintenance') > 0 ? `🛠${String(count('maintenance'))}` : '',
            ]
              .filter((t) => t !== '')
              .join(' ');
      const xs = g.items.map((c) => c.x);
      const x0 = Math.min(...xs) - CUE_BOX / 2;
      const el = document.createElement('span');
      el.textContent = text;
      el.className = cx(styles['cue']);
      el.setAttribute('data-alert-cue', '');
      el.style.left = px(x0);
      el.style.top = px(g.lane * PITCH + LANE / 2 - CUE_BOX / 2);
      if (first !== undefined) {
        boxes.push({
          x0,
          x1: Math.max(...xs) + CUE_BOX / 2,
          lane: g.lane,
          span: first.span,
        });
      }
      return el;
    }),
  );
  return boxes;
}

/** The position of `active` among the drawn options, reconciled after a pan or zoom. */
function resolve(
  options: readonly (readonly Option[])[],
  active: { readonly lane: number; readonly key: number; readonly t: number } | null,
): { readonly lane: number; readonly i: number } | null {
  if (active === null) return null;
  const os = options[active.lane] ?? [];
  const i = os.findIndex((o) => o.key === active.key);
  if (i >= 0) return { lane: active.lane, i };
  if (os.length > 0) return { lane: active.lane, i: nearest(os, active.t) };
  return firstOf(options);
}

/** The first option of the first lane that has one. */
function firstOf(
  options: readonly (readonly Option[])[],
): { readonly lane: number; readonly i: number } | null {
  const lane = options.findIndex((os) => os.length > 0);
  return lane < 0 ? null : { lane, i: 0 };
}

/** The option whose span starts nearest `t` (a fold label: the lane's first). */
function nearest(os: readonly Option[], t: number): number {
  let best = 0;
  let d = Infinity;
  os.forEach((o, i) => {
    if (o.span === null) return;
    const e = Math.abs(o.span.fromMs - t);
    if (e < d) {
      d = e;
      best = i;
    }
  });
  return best;
}

/** The health of the span of `spans` at `t` (a mark's colour), else the first's. */
function healthAt(spans: readonly LaneSpan[], t: number): ThresholdState {
  const s = spans.find((x) => x.fromMs <= t && (x.toMs ?? Infinity) >= t) ?? spans[0];
  return s?.health ?? 'degraded';
}
