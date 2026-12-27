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
 * - **Marks**: ⚠ at each onset (a badge filled in its rule's health), ✓ at each resolution (one outlined in
 *   `ok`), in a 12 px row on the plot's bottom, or under it where the plot is cells (#856); marks under 12 px apart merge and ⚠ wins.
 * - **Cues**: 🔇 for each silenced span, 🛠 for each maintenance span (centred under 10 px, else at
 *   its start), 16 px targets; cues under 12 px apart group by kind (`🔇3 🛠1`), never dropped.
 * - **Listbox**: one tab stop over the lanes, an option per span and per fold label, named from the
 *   span's own rule span and count; ←/→ in time, ↑/↓ across lanes, Enter opens the alert of the span
 *   (a pending or unknown one: the list at its rule), Esc clears. A tooltip (aria-hidden) on hover and
 *   on the active option.
 * - **Presses** (#793): on a span, up to 7 px under the lanes, or on a mark, by `ChartFrame`'s claim: the
 *   alerts that it shows are read then (`EventPicker`); nothing is read to draw it.
 *
 * - **Notes** (Explore, #647): a span of a rule whose threshold compares another query than the one
 *   shown ends its option name and its tooltip with the note (", threshold on query C").
 *
 * Placement runs in layout effects through refs (CSSOM, T01-010; no React state per summary), each
 * one measured as `performance.measure('alert-layer')` (§4.4: ≤ 2 ms for 4 lanes × 200 spans).
 */
import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent,
} from 'react';
import { AlertShownContext, type PanelRule } from '../../alerts/boardAlerts';
import { exploreNote } from '../../alerts/exploreAlerts';
import {
  alertModel,
  HEALTH_RANK,
  type LaneMark,
  type LaneSpan,
  type PanelAlertModel,
  type ProblemsOf,
} from '../../alerts/overlays';
import { ta } from '../../alerts/t';
import { chunkLoader } from '../../app/chunkLoader';
import { useChunk } from '../../app/useChunk';
import { CHIP_H, StaticValueLine, type StaticChip } from '../../charts/ValueHandle';
import type { OverlayNote, PressClaim } from '../../charts/ChartFrame';
import { px, timeToX, valueToY } from '../../charts/valueY';
import type { AxisScale, FrameSummary, ThresholdState } from '../../engine/api';
import { markRowOf } from '../../engine/canvas2d/layout';
import { formatMoment, formatValue, type Unit } from '../../i18n/format';
import { cx } from '../../kit/cx';
import { Dialog } from '../../kit/Dialog';
import { LoadFailed } from '../../kit/LoadFailed';
import { Popover } from '../../kit/Popover';
import { useReturnFocus } from '../../kit/returnFocus';
import { useTimeZone } from '../../state/timeZone';
import type { ExploreResult } from '../../vis/autovis';
import { size, space } from '../../styles/tokens';
import { StateEncoding } from '../../theme/stateEncoding';
import styles from './AlertLayer.module.css';
import type { EventAsk, EventPickerProps } from './EventPicker';

export const eventPickerLoader = chunkLoader(async () => (await import('./EventPicker')).default);

/** A lane's height and pitch, CSS px (`size.alert-lane` and the 1 px between). */
const LANE = size['alert-lane'];
const PITCH = LANE + 1;
/** The marks' row and their merge distance, CSS px. */
const MARK_ROW = space['3'];
/** A mark's badge is this wide. */
const MARK_W = 14;
/** Cues closer than this group. */
const CUE_GAP = space['3'];
/** A cue's target. */
const CUE_BOX = space['4'];
/** The most alert lines that are drawn whatever their state. */
const FEW_LINES = 3;
/** A narrower plot has no chips. */
const CHIP_PLOT_MIN = 200;
/** The most marks on a plot: more are drawn as fewer, each for more, as they lie over the series. */
const MOST_MARKS = 16;
/** A mark's target, over the plot's bottom. */
const MARK_BOX = space['4'];
/** A press so far under the lanes still counts, and one so far beside a span. */
const STRIP = 7;
const SLACK = 3;
/** A finger reaches so much further, to a target of about 40 px. */
const FINGER = 12;
/**
 * The bottom of the marks' row, from which the lanes hang: the plot's; under a plot that is all cells the marks
 * have a row of their own (#856).
 */
const footOf = ({ plot, kind }: FrameSummary): number => plot.y + plot.height + markRowOf(kind);
/** The most rules one question to the history takes. */
const MAX_RULES = 50;
/** Spans narrower than this carry their cue at their centre. */
const CUE_NARROW = 10;
const SVG_NS = 'http://www.w3.org/2000/svg';

export interface AlertLayerProps {
  readonly model: PanelAlertModel;
  readonly summary: FrameSummary;
  readonly scale: AxisScale;
  /**
   * The value axis: up (`y`, the default) or, of bars that lie, along (`x`). Null: the chart's values are not
   * what the conditions compare (a stack, a sum), so no line is drawn and no chip has a place on the axis. On
   * cells (#856) neither is drawn, whatever this says: the axis is another one, and a chip would cover them.
   */
  readonly axis?: 'x' | 'y' | null;
  readonly panelId: string;
  /**
   * Opens the panel's Alerts list at the rule (null: the whole list). Without it (a deleted rule's own
   * page, #792) the layer is a picture: nothing in it is a control.
   */
  readonly onOpenRule: ((uid: string | null) => void) | null;
  /** The chart's presses and its card (#793), which says what the pointer or the keyboard is on. */
  readonly claimRef?: PressClaim;
  /** A press on a span or a mark opens the alert it shows; false on the page of one alert. */
  readonly opens?: boolean;
}

/** What a board panel's chart takes of its alerts (#526 part B §4.1): the model and the list opener. */
export interface PanelChartAlerts {
  readonly model: PanelAlertModel;
  readonly panelId: string;
  readonly onOpenRule: (uid: string | null) => void;
}

/** A chart unit's value format (no unit: three significant digits). */
export function useUnitFormat(unit: Unit | null): (v: number) => string {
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

const NO_SPANS: readonly LaneSpan[] = [];

/** The picker; if it fails to load, a popover in its place says so, with Retry (#769). */
function LazyEventPicker(p: EventPickerProps): JSX.Element | null {
  const chunk = useChunk(eventPickerLoader);
  useReturnFocus();
  const anchor = useRef<HTMLSpanElement>(null);
  const { x, y } = p;
  // Placed as it mounts: the popover measures it in its own layout effect, before this component's.
  const place = useCallback(
    (el: HTMLSpanElement | null) => {
      anchor.current = el;
      if (el === null) return;
      el.style.left = px(x);
      el.style.top = px(y);
    },
    [x, y],
  );
  if (chunk.kind === 'loading') return null;
  if (chunk.kind === 'ready') {
    const EventPicker = chunk.value;
    return <EventPicker {...p} />;
  }
  return (
    <>
      <span ref={place} className={cx(styles['pick'])} aria-hidden="true" />
      <Popover
        wash
        triggerRef={anchor}
        placement="top"
        isOpen
        onOpenChange={(open) => {
          if (!open) p.onClose();
        }}
      >
        <Dialog aria-label={ta('alerts.overlay.pick')}>
          <LoadFailed load={chunk} />
        </Dialog>
      </Popover>
    </>
  );
}

/** The alerts of `ask`, to go to or to choose from. */
function pickerOf(ask: EventAsk, x: number, y: number, claim: PressClaim): JSX.Element {
  return (
    <LazyEventPicker
      key={`${String(x)} ${String(ask.from)}`}
      ask={ask}
      x={x}
      y={y}
      onClose={() => {
        claim.open(null);
      }}
    />
  );
}

/** The states of an event that a span of the lane shows; null: it shows none. */
function eventStates(s: LaneSpan['state']): EventAsk['states'] | null {
  if (s === 'pending' || s === 'unknown') return null;
  return s === 'nodata' || s === 'error' ? [s] : ['firing', 'resolved', 'interrupted'];
}

/** The alerts that these spans of a lane show, those that lie on one spot together. */
function askOf(spans: readonly LaneSpan[]): EventAsk | null {
  const shown = spans.filter((s) => eventStates(s.state) !== null);
  if (shown.length === 0) return null;
  const ends = shown.map((s) => s.src.toMs);
  return {
    rules: [...new Set(shown.map((s) => s.rule))].slice(0, MAX_RULES),
    spans: shown.map((s) => ({
      rule: s.rule,
      from: s.src.fromMs,
      to: s.src.toMs,
      state: s.state === 'nodata' || s.state === 'error' ? s.state : 'firing',
    })),
    from: Math.min(...shown.map((s) => s.src.fromMs)),
    to: ends.some((t) => t === null) ? null : Math.max(...ends.map(Number)),
    states: [...new Set(shown.flatMap((s) => eventStates(s.state) ?? []))],
  };
}

/**
 * What the marks that are drawn as one say; null: of several alerts. A mark is its rule's, whatever the
 * number of its alerts, so none is told.
 */
function markText(marks: readonly LaneMark[], hm: (t: number) => string): string | null {
  const [one, two] = marks;
  if (one === undefined) return '';
  const { title, kind, atMs, untilMs } = one;
  if (two === undefined) {
    if (typeof untilMs === 'number') {
      return ta('alerts.mark.span', { title, from: hm(atMs), to: hm(untilMs) });
    }
    const text = kind === 'onset' && untilMs === undefined ? 'began' : kind;
    return ta(`alerts.mark.${text}`, { title, time: hm(atMs) });
  }
  const whole =
    marks.length === 2 && two.rule === one.rule && kind === 'onset' && two.kind !== kind;
  return whole ? ta('alerts.mark.span', { title, from: hm(atMs), to: hm(two.atMs) }) : null;
}

/** The tooltip of a span: "checkout p99 · Firing · since 12:40 · 3 firing". */
function tipOf(s: LaneSpan, hm: (t: number) => string, truncated: boolean): string {
  const { src } = s;
  const state = stateName(s.state);
  const when = src.clipped
    ? ta('alerts.lane.already', { state: state.toLowerCase(), from: hm(src.fromMs) }) +
      (src.toMs === null ? '' : ta('alerts.lane.until', { to: hm(src.toMs) }))
    : src.toMs === null
      ? ta('alerts.lane.since', { from: hm(src.fromMs) })
      : `${hm(src.fromMs)}–${hm(src.toMs)}`;
  const parts = [s.title, state, when];
  if (s.n !== null) parts.push(ta('alerts.overlay.firingCount', { n: s.n }));
  if (truncated) parts.push(ta('alerts.lane.incomplete'));
  return parts.join(' · ') + noteText(s);
}

/**
 * What several spans that lie on one spot say; null: of several alerts. Those of one rule can be one alert,
 * as when it was silenced twice, so they tell its states; the pieces of one span that a fold cut are that span.
 */
function spansText(
  spans: readonly LaneSpan[],
  hm: (t: number) => string,
  truncated: boolean,
): string | null {
  const [one] = spans;
  if (one === undefined) return '';
  if (spans.some((s) => s.rule !== one.rule)) return null;
  if (spans.every((s) => s.src === one.src)) return tipOf(one, hm, truncated);
  return `${one.title} · ${[...new Set(spans.map((s) => stateName(s.state)))].join(', ')}`;
}

/** Of a chip whose value lies along: → and ← for ↑ and ↓. */
const ALONG = { '': '', '↑': '→', '↓': '←', '↑↓': '←→' } as const;

/** Where a rule's chip goes (§4.3), before the overlap push. */
function chipAnchor(
  values: readonly number[],
  op: string,
  summary: FrameSummary,
  scale: AxisScale,
): { index: number; y: number; arrow: keyof typeof ALONG } {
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

/** The chips' pitch, CSS px. */
const CHIP_PITCH = CHIP_H + space['0-5'];
/** A chip of this text is no wider (a glyph is about 6 px). */
const chipWidth = (text: string): number => 6.5 * text.length + space['4'];

/**
 * Where a stack of chips of this size hides no bar and no value of a bar chart: its right edge and its top.
 * Bars that stand are looked through from the right for some that end under the stack at the plot's top;
 * those that lie from the lower end, over the lines' end marks, for some that end left of it. Either way the
 * room between two bars will do (#883). Null: nowhere.
 */
export function chipRoom(
  { plot, bars }: Pick<FrameSummary, 'plot' | 'bars'>,
  width: number,
  height: number,
): { readonly right: number; readonly y: number } | null {
  const { along = false, ends = [], across = [] } = bars ?? {};
  const edge = plot.x + plot.width - space['4'];
  const [from, to, need] = along
    ? [plot.y, plot.y + plot.height - space['2'], height]
    : [plot.x, edge, width];
  const step = (along ? plot.height : plot.width) / Math.max(1, ends.length);
  // The bars and values in the way, each with a hairline around it.
  const taken = ends.flatMap((end, i) => {
    if (along ? end < edge - width : end > plot.y + height) return [];
    const mid = from + (i + 0.5) * step;
    const half = Math.min(step, (across[i] ?? step) + space['0-5']) / 2;
    return [{ lo: mid - half, hi: mid + half }];
  });
  // The stack's far edge: at the end, else before each of them in turn.
  for (const b of [to, ...taken.map((t) => Math.min(to, t.lo)).reverse()]) {
    if (b - need < from) return null;
    if (taken.every((t) => t.lo >= b || t.hi <= b - need)) {
      return along ? { right: edge, y: b - height } : { right: b, y: plot.y };
    }
  }
  return null;
}

/** A rule's chip in its place, how many more rules "+n more" stands for, and the chips' right edge. */
interface PlacedChips {
  readonly chips: ReadonlyMap<string, Pick<StaticChip, 'y' | 'arrow'> & { readonly index: number }>;
  readonly more: number;
  readonly right: number;
}

function placeChips(
  model: PanelAlertModel,
  summary: FrameSummary,
  scale: AxisScale,
  axis: 'x' | 'y' | null,
): PlacedChips {
  const { plot } = summary;
  // The chips cover the series: at most half the plot's height of them, and none on a plot that is hardly
  // wider than one (the panel's badge leads to the rules too).
  const most =
    plot.width < CHIP_PLOT_MIN || markRowOf(summary.kind) > 0
      ? 0
      : Math.max(1, Math.floor(plot.height / 2 / CHIP_PITCH));
  // Anchored, then pushed 2 px apart downwards in their top order; and back up from the plot's bottom, as
  // under it lies what isn't theirs. On a bar chart as many as have room beside the bars.
  const edge = plot.x + plot.width - space['4'];
  const moreAt = (n: number): number => model.moreLines + Math.max(0, model.lines.length - n);
  const place = (n: number) =>
    model.lines.slice(0, n).map((l) => {
      const at = chipAnchor(l.values, l.op, summary, scale);
      if (axis === null) return { rule: l.rule, index: 0, y: plot.y, arrow: '' as const };
      return {
        rule: l.rule,
        ...at,
        arrow: summary.bars?.along === true ? ALONG[at.arrow] : at.arrow,
      };
    });
  if (summary.kind === 'barchart') {
    for (let n = Math.min(most, model.lines.length); n > 0; n -= 1) {
      const placed = place(n);
      const height = (n + (moreAt(n) > 0 ? 1 : 0)) * CHIP_PITCH - space['0-5'];
      // An arrow and its space are not in the text.
      const width = Math.max(...model.lines.slice(0, n).map((l) => chipWidth(l.chip) + space['4']));
      const room = chipRoom(summary, width, height);
      if (room === null) continue;
      const at = placed.map((c, k) => ({ ...c, y: room.y + k * CHIP_PITCH }));
      return { chips: new Map(at.map((c) => [c.rule, c])), more: moreAt(n), right: room.right };
    }
    return { chips: new Map(), more: 0, right: edge };
  }
  const more = most === 0 ? 0 : moreAt(most);
  const placed = place(most);
  const order = [...placed].sort((a, b) => a.y - b.y);
  let prev = -Infinity;
  for (const c of order) {
    c.y = Math.max(c.y, prev + CHIP_PITCH);
    prev = c.y;
  }
  // "+n more" stands under the last, and over the marks.
  let lowest = plot.y + plot.height - CHIP_H - (more > 0 ? CHIP_PITCH + MARK_ROW : 0);
  for (const c of order.reverse()) {
    c.y = Math.min(c.y, lowest);
    lowest = c.y - CHIP_PITCH;
  }
  return { chips: new Map(placed.map((c) => [c.rule, c])), more, right: edge };
}

export function AlertLayer(p: AlertLayerProps): JSX.Element {
  const { model, summary, scale, onOpenRule, axis: own = 'y' } = p;
  const cells = markRowOf(summary.kind) > 0;
  const axis = cells ? null : own;
  const { plot } = summary;
  // Many lines lie close together over the series: past a few, only those of what fires now are drawn, and
  // that of the chip in use.
  const [raised, setRaised] = useState<string | null>(null);
  const drawn = useMemo(
    () =>
      new Set(
        (model.lines.length <= FEW_LINES
          ? model.lines
          : model.lines.filter((l) => l.now).slice(0, FEW_LINES)
        ).map((l) => l.rule),
      ),
    [model.lines],
  );
  const { chips, more, right } = useMemo(
    () => placeChips(model, summary, scale, axis),
    [model, summary, scale, axis],
  );
  const lastChip = Math.max(-Infinity, ...[...chips.values()].map((c) => c.y));
  const moreRef = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const b = moreRef.current;
    if (b === null) return;
    b.style.left = px(right);
    b.style.top = px(Number.isFinite(lastChip) ? lastChip + CHIP_H + space['0-5'] : plot.y);
    b.style.height = px(CHIP_H);
  }, [plot, right, lastChip]);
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
                line={axis !== null && (drawn.has(l.rule) || raised === l.rule)}
                axis={axis ?? 'y'}
                cased={summary.kind !== 'line'}
                chip={
                  c?.index !== k
                    ? null
                    : {
                        y: c.y,
                        right,
                        arrow: c.arrow,
                        onOver: (on) => {
                          setRaised(on ? l.rule : null);
                        },
                        onPress:
                          onOpenRule === null
                            ? null
                            : () => {
                                onOpenRule(l.rule);
                              },
                      }
                }
              />
            ))}
          </div>
        );
      })}
      {more > 0 && onOpenRule !== null && (
        <button
          ref={moreRef}
          type="button"
          className={cx(styles['more'])}
          data-alert-more=""
          onClick={() => {
            onOpenRule(null);
          }}
        >
          {ta('alerts.line.more', { n: more })}
        </button>
      )}
      {/* Bars by category have no time axis: nothing there could lie at a time. Cells may have left no band. */}
      {model.lanes.length > 0 &&
        summary.kind !== 'barchart' &&
        (!cells || (summary.alertBand ?? 0) > 0) && <Lanes {...p} />}
    </div>
  );
}

/** Marks that are drawn as one, and where. */
interface MarkGroup {
  readonly x: number;
  /** Its colour; null for an end. */
  readonly health: ThresholdState | null;
  readonly marks: readonly LaneMark[];
}

/** The cues' targets (CSS px over the lanes) and their spans, for the hover. */
interface CueBox {
  readonly x0: number;
  readonly x1: number;
  readonly lane: number;
  /** All that it stands for. */
  readonly spans: readonly LaneSpan[];
}

/** The lanes, their marks, cues and fold label, and the listbox over them. */
function Lanes(p: AlertLayerProps): JSX.Element {
  const { model, summary, panelId, onOpenRule, claimRef } = p;
  const opens = claimRef !== undefined && p.opens !== false;
  const tz = useTimeZone();
  const shown = useContext(AlertShownContext);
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
    const hm = (t: number): string => formatMoment(t, toMs, tz);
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
  /** The spans under the pointer. */
  const [hover, setHover] = useState<readonly LaneSpan[]>(NO_SPANS);
  /** The timeline has the focus. */
  const [focused, setFocused] = useState(false);
  /** The marks drawn as one under the pointer. */
  const [over, setOver] = useState<MarkGroup | null>(null);
  const markGroups = useRef<readonly MarkGroup[]>([]);
  const focusMark = useRef<SVGPathElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const marksRef = useRef<SVGSVGElement>(null);
  const cuesRef = useRef<HTMLDivElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const foldRef = useRef<HTMLSpanElement>(null);
  const ringRef = useRef<SVGRectElement>(null);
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
    const top = footOf(summary) + 1;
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
    markGroups.current = placeMarks(marksRef.current, model, summary);
    // The alert that the board was opened for: a bracket round its time in its rule's lane.
    const bracket = focusMark.current;
    if (bracket !== null) {
      const k = model.lanes.findIndex((l) => l.rules.includes(shown?.rule ?? ''));
      const mine = shown?.panel === panelId && k >= 0;
      const [a, b] = mine ? [x(shown.fromMs), x(shown.toMs ?? summary.toMs)] : [0, 0];
      const seen = mine && b >= plot.x && a <= right;
      const [x0, x1] = [Math.max(a, plot.x), Math.min(Math.max(b, a + 2), right)];
      const foot = (k + 1) * PITCH;
      bracket.setAttribute('visibility', seen ? 'visible' : 'hidden');
      bracket.setAttribute('data-x0', String(x0));
      bracket.setAttribute('data-x1', String(x1));
      bracket.setAttribute(
        'd',
        `M${String(x0)} ${String(-MARK_ROW)}V${String(foot)}H${String(x1)}V${String(-MARK_ROW)}`,
      );
    }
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
  }, [summary, model, keys, rows, activeOpt, shown, panelId]);

  /** What lies at the point: a group of marks, else the spans of a lane, the one hit first. */
  const hit = useCallback(
    (
      xIn: number,
      yIn: number,
      touch = false,
    ): { marks: MarkGroup } | { spans: readonly LaneSpan[] } | null => {
      const { plot } = summary;
      const foot = footOf(summary);
      const reach = touch ? FINGER : 0;
      // Cells are the chart's to their last row, for a finger too.
      if (yIn <= plot.y + plot.height && markRowOf(summary.kind) > 0) return null;
      if (yIn <= foot && yIn >= foot - MARK_BOX - reach) {
        const near = markGroups.current.filter((g) => Math.abs(g.x - xIn) <= MARK_BOX / 2 + reach);
        const [first] = near.sort((a, b) => Math.abs(a.x - xIn) - Math.abs(b.x - xIn));
        if (first !== undefined) return { marks: first };
      }
      // Above the lanes the plot is the chart's, but for a finger that is meant for them.
      if (yIn < foot + 1 - reach || !(plot.width > 0)) return null;
      const y0 = Math.max(yIn - foot - 1, 0);
      if (y0 >= rows * PITCH + STRIP + reach) return null;
      const cue = cueBoxes.current.find(
        (c) =>
          xIn >= c.x0 && xIn <= c.x1 && Math.abs(y0 - (c.lane * PITCH + LANE / 2)) <= CUE_BOX / 2,
      );
      if (cue !== undefined) return { spans: cue.spans };
      const x = (t: number): number => timeToX(summary, t);
      const at = (lane: number): LaneSpan[] => {
        const seen = (model.lanes[lane]?.spans ?? []).filter(
          (s) =>
            (s.toMs ?? Infinity) > summary.fromMs &&
            s.fromMs < summary.toMs &&
            x(s.fromMs) - SLACK - reach <= xIn &&
            x(s.toMs ?? summary.toMs) + SLACK + reach > xIn,
        );
        // One that is wide enough to be meant; else all that lie under the pointer together.
        const own = seen.find((s) => {
          const [a, b] = [x(s.fromMs), x(s.toMs ?? summary.toMs)];
          return a <= xIn && b > xIn && b - a > 2 * SLACK;
        });
        return own === undefined ? seen : [own];
      };
      // A finger covers every lane.
      if (touch) {
        const spans = model.lanes.flatMap((_, k) => at(k));
        const known = spans.filter((s) => eventStates(s.state) !== null);
        return spans.length === 0 ? null : { spans: known.length > 0 ? known : spans };
      }
      // The strip under the lanes belongs to the nearest one with a span there.
      for (let k = Math.min(Math.floor(y0 / PITCH), rows - 1); k >= 0; k -= 1) {
        const spans = at(k);
        if (spans.length > 0) return { spans };
        if (y0 < rows * PITCH) return null;
      }
      return null;
    },
    [summary, model.lanes, rows],
  );
  /** Opens what the spans show: their alerts, or for a pending or unknown time the rules' list. */
  const openSpans = useCallback(
    (spans: readonly LaneSpan[], x: number, y: number): void => {
      const ask = opens ? askOf(spans) : null;
      if (ask === null) onOpenRule?.(spans[0]?.rule ?? null);
      else claimRef?.open(pickerOf(ask, x, y, claimRef));
    },
    [opens, onOpenRule, claimRef],
  );
  useLayoutEffect(() => {
    if (claimRef === undefined || !opens) return undefined;
    claimRef.current = (x, y, touch) => {
      const at = hit(x, y, touch);
      if (at === null) return false;
      if ('spans' in at) {
        openSpans(at.spans, x, y);
        return true;
      }
      const { marks } = at.marks;
      const times = marks.map((m) => m.atMs);
      const ask: EventAsk = {
        rules: [...new Set(marks.map((m) => m.rule))].slice(0, MAX_RULES),
        // An alert that ends here still ran a moment before.
        from: Math.min(...times) - 1,
        to: Math.max(...times) + 1,
        states: ['firing', 'resolved', 'interrupted'],
        marks,
      };
      claimRef.open(pickerOf(ask, at.marks.x, y, claimRef));
      return true;
    };
    return () => {
      claimRef.current = null;
    };
  }, [claimRef, opens, hit, openSpans]);
  // Over the plot the pointer is the chart's: the marks only listen to it.
  useEffect(() => {
    const host = svgRef.current?.closest<HTMLElement>('[data-chart-frame]');
    if (host == null) return undefined;
    const say = (g: MarkGroup | null, spans: readonly LaneSpan[]): void => {
      setOver(g);
      setHover((was) =>
        was.length === spans.length && was.every((x, k) => x === spans[k]) ? was : spans,
      );
      host.toggleAttribute('data-over-alert', opens && (g !== null || spans.length > 0));
    };
    const onMove = (e: globalThis.PointerEvent): void => {
      const r = host.getBoundingClientRect();
      const at = e.buttons === 0 ? hit(e.clientX - r.left, e.clientY - r.top) : null;
      say(
        at !== null && 'marks' in at ? at.marks : null,
        at !== null && 'spans' in at ? at.spans : NO_SPANS,
      );
    };
    const onLeave = (): void => {
      say(null, NO_SPANS);
    };
    host.addEventListener('pointermove', onMove);
    host.addEventListener('pointerleave', onLeave);
    return () => {
      host.removeEventListener('pointermove', onMove);
      host.removeEventListener('pointerleave', onLeave);
      host.removeAttribute('data-over-alert');
    };
  }, [opens, hit]);

  // What the chart's card says: of the marks or the span under the pointer, else of the active option while
  // the timeline has the focus.
  const known = useMemo(() => hover.filter((s) => eventStates(s.state) !== null), [hover]);
  const tipSpan =
    over === null ? (known[0] ?? hover[0] ?? (focused ? activeOpt?.span : null) ?? null) : null;
  const note = useMemo((): OverlayNote | null => {
    const hm = (t: number): string => formatMoment(t, toMs, tz);
    const { plot } = summary;
    const place = (t: number, health: ThresholdState | null) => ({
      className: StateEncoding[health ?? 'unknown'].className,
      xCss: Math.min(Math.max(timeToX(summary, t), plot.x), plot.x + plot.width),
      yCss: plot.y + plot.height,
    });
    const hintOf = (many: boolean) =>
      opens ? ta(many ? 'alerts.lane.pressMany' : 'alerts.lane.press') : null;
    const mark = over?.marks[0];
    if (over !== null && mark !== undefined) {
      const text = markText(over.marks, hm);
      return {
        text: text ?? ta('alerts.mark.many'),
        hint: hintOf(text === null),
        pointed: true,
        ...place(mark.atMs, over.health),
      };
    }
    if (tipSpan === null) return null;
    const plain = tipSpan.state === 'pending' || tipSpan.state === 'unknown';
    const grey = plain || tipSpan.state === 'nodata' || tipSpan.state === 'error';
    const text = spansText(known.length > 1 ? known : [tipSpan], hm, model.truncated);
    return {
      text: text ?? ta('alerts.mark.many'),
      hint: plain ? null : hintOf(text === null),
      pointed: hover.length > 0,
      ...place(tipSpan.fromMs, grey ? null : tipSpan.health),
    };
  }, [over, tipSpan, known, hover, summary, toMs, tz, opens, model.truncated]);
  useEffect(() => {
    claimRef?.say(note);
  }, [claimRef, note]);
  useEffect(
    () => () => {
      claimRef?.say(null);
    },
    [claimRef],
  );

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
        if (o.span === null) onOpenRule?.(null);
        else {
          const x = timeToX(summary, Math.max(o.span.fromMs, summary.fromMs));
          openSpans([o.span], x, footOf(summary) + 1 + o.lane * PITCH);
        }
        return;
      }
    }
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
        {shown?.panel === panelId && (
          <path
            ref={focusMark}
            className={cx(styles['shown'])}
            visibility="hidden"
            data-alert-focus=""
          />
        )}
      </svg>
      <svg ref={marksRef} className={cx(styles['marks'])} height={MARK_ROW} aria-hidden="true" />
      <div ref={cuesRef} className={cx(styles['cues'])} aria-hidden="true" />
      {fold?.id === 'fold' && (
        <span ref={foldRef} className={cx(styles['fold'])} data-alert-fold="" aria-hidden="true">
          {`+${String(fold.folded)}`}
        </span>
      )}
      {/* Lanes with no span (and no fold) have nothing to list: no stop, no empty listbox. */}
      {listed && onOpenRule !== null && (
        <div
          ref={boxRef}
          className={cx(styles['listbox'])}
          role="listbox"
          tabIndex={0}
          aria-label={ta('alerts.lane.listbox')}
          {...(activeOpt === null ? {} : { 'aria-activedescendant': activeOpt.id })}
          onBlur={() => {
            setFocused(false);
          }}
          onFocus={() => {
            setFocused(true);
            if (cur !== null) return;
            const f = firstOf(options);
            if (f !== null) choose(f.lane, f.i);
          }}
          onKeyDown={onKeyDown}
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
    </>
  );
}

/** Writes the marks row: ⚠ at onsets, ✓ at resolutions, merged under 12 px (⚠ wins). */
function placeMarks(
  marks: SVGSVGElement | null,
  model: PanelAlertModel,
  summary: FrameSummary,
): readonly MarkGroup[] {
  if (marks === null) return [];
  const { plot } = summary;
  marks.style.top = px(footOf(summary) - MARK_ROW);
  marks.setAttribute('width', String(Math.max(0, plot.x + plot.width)));
  const all = model.lanes
    .flatMap((lane) =>
      lane.marks
        .filter((m) => m.atMs >= summary.fromMs && m.atMs <= summary.toMs)
        .map((m) => ({
          x: timeToX(summary, m.atMs),
          kind: m.kind,
          health: healthAt(lane.spans, m.atMs),
          marks: [m],
        })),
    )
    .sort((a, b) => a.x - b.x);
  const grouped = (gap: number) => {
    const groups: {
      x: number;
      kind: 'onset' | 'resolved';
      health: ThresholdState;
      marks: LaneMark[];
    }[] = [];
    for (const m of all) {
      const g = groups.at(-1);
      if (g !== undefined && m.x - g.x < gap) {
        g.marks.push(...m.marks);
        const worse = HEALTH_RANK[m.health] > HEALTH_RANK[g.health];
        if (m.kind === 'onset' && (g.kind !== 'onset' || worse)) {
          g.kind = 'onset';
          g.health = m.health;
        }
      } else groups.push({ ...m, marks: [...m.marks] });
    }
    return groups;
  };
  const near = grouped(MARK_ROW);
  const groups = near.length > MOST_MARKS ? grouped(plot.width / MOST_MARKS) : near;
  marks.replaceChildren(
    ...groups.map((g) => {
      // A badge, so that it is seen over the series as well: filled where an alert was raised.
      const x = Math.round(g.x);
      const enc = g.kind === 'onset' ? StateEncoding[g.health] : StateEncoding.ok;
      const badge = document.createElementNS(SVG_NS, 'g');
      badge.setAttribute('class', cx(styles[g.kind], enc.className));
      const box = document.createElementNS(SVG_NS, 'rect');
      box.setAttribute('x', String(x - MARK_W / 2));
      box.setAttribute('y', '0.5');
      box.setAttribute('width', String(MARK_W));
      box.setAttribute('height', String(MARK_ROW - 1));
      box.setAttribute('rx', '3');
      const t = document.createElementNS(SVG_NS, 'text');
      t.setAttribute('x', String(x));
      t.setAttribute('y', String(MARK_ROW - 2));
      t.setAttribute('data-alert-mark', g.kind);
      t.setAttribute('class', cx(styles['mark']));
      t.textContent = g.kind === 'onset' ? '⚠' : '✓';
      badge.append(box, t);
      return badge;
    }),
  );
  return groups.map((g) => ({ ...g, health: g.kind === 'onset' ? g.health : null }));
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
      boxes.push({
        x0,
        x1: Math.max(...xs) + CUE_BOX / 2,
        lane: g.lane,
        spans: g.items.map((c) => c.span),
      });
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
