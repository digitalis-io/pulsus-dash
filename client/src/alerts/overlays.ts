/**
 * A board line panel's alert model (#526 part B §4.2; ALR-092, ALR-093, T27-009 (c), T27-013): what
 * the chart draws of the rules linked to it, from part A's overlay read.
 *
 * - **Lines**: a threshold rule's value (above, below), a range rule's low and high (inside,
 *   outside); the first 8 such rules in display order, the rest counted (`moreLines`). Each has its
 *   condition chip and its severity's health.
 * - **Lanes**: rules 1–3 a lane each (no spans: an empty track); from 4 rules, lane 4 folds the rest
 *   (`foldLane`): at each instant the worst state, ties to the worse severity, then the rule order.
 * - **Counts**: an open span's count is its rule's latest step; a closed one's the latest step before
 *   its end (the count in effect at its start, or the last change before its end).
 * - **Underlay** (the renderer's, `AlertPaint`): every rule's firing spans unioned into the tint (the
 *   worst severity's health at each instant, equal neighbours joined, no cap), the drawn range
 *   lines' areas, the lane count and the problem series (`problem: 'exact'` rules only).
 * - **Notes** (Explore, #647): a rule `noteOf` gives a note (its threshold compares another query
 *   than the one shown) draws no line, is not counted in `moreLines` and has no problem series; its
 *   lane, marks and tint stay, and its spans (a fold's pieces too) carry the note.
 */
import type { AlertOverlaySpan, AlertRuleOverlay } from '../api/types';
import type { FrameData } from '../data/frames';
import type { AlertPaint, ThresholdState, VisSpec } from '../engine/api';
import type { PanelRule } from './boardAlerts';
import { overlayCondition, ruleChip } from './ruleChip';
import { orderRules, severityHealth } from './states';

/** A rule's alert line(s) and chip. */
export interface AlertLineModel {
  readonly rule: string;
  readonly health: ThresholdState;
  readonly op: 'above' | 'below' | 'inside' | 'outside';
  /** A threshold's value; a range's low and high. */
  readonly values: readonly number[];
  readonly chip: string;
  /** It fires now. */
  readonly now: boolean;
}

/** A span of a lane: a rule's own, or the piece of one a fold shows. */
export interface LaneSpan {
  readonly fromMs: number;
  /** null: open (to the plot's right edge). */
  readonly toMs: number | null;
  /** The rule was already in this state at the window's start. */
  readonly clipped: boolean;
  readonly state: AlertOverlaySpan['state'];
  /** The rule's uid. */
  readonly rule: string;
  readonly title: string;
  /** The rule's severity's health. */
  readonly health: ThresholdState;
  /** The rule's own span this one shows (a fold's piece names the whole span). */
  readonly src: {
    readonly fromMs: number;
    readonly toMs: number | null;
    readonly clipped: boolean;
  };
  /** The firing count in effect (§4.2); null when unknown. */
  readonly n: number | null;
  /** Which query the rule's threshold compares when it is not the shown one (#647); else null. */
  readonly note: string | null;
}

/** Where a rule began to fire, or where none of its alerts fired any more. */
export interface LaneMark {
  readonly atMs: number;
  readonly kind: 'onset' | 'resolved';
  readonly rule: string;
  readonly title: string;
  /** An onset's: when the rule stopped firing; null: it fires still. Absent: not known. */
  readonly untilMs?: number | null;
}

/** A lane: one rule's, or the fold of the rules past the third. */
export interface AlertLaneModel {
  /** The rule's uid, or 'fold'. */
  readonly id: string;
  /** The rules the fold holds, active or not; 0 for a rule's lane. */
  readonly folded: number;
  readonly foldTitles: readonly string[];
  /** The uids of its rules. */
  readonly rules: readonly string[];
  readonly spans: readonly LaneSpan[];
  readonly marks: readonly LaneMark[];
}

export interface PanelAlertModel {
  /** At most 8, in rule order. */
  readonly lines: readonly AlertLineModel[];
  /** The threshold and range rules past the 8th. */
  readonly moreLines: number;
  /** At most 4; the 4th is the fold when there are more than 3 rules. */
  readonly lanes: readonly AlertLaneModel[];
  /** The displayed series keys of the problem series. */
  readonly problemKeys: readonly string[];
  /** A rule's read hit a cap: its history is incomplete. */
  readonly truncated: boolean;
  readonly underlay: AlertPaint;
}

/** The most alert lines a panel draws (ALR-092). */
export const MAX_LINES = 8;
/** The lanes of their own; a fourth folds the rest (ALR-093). */
const OWN_LANES = 3;

/** The worst first (the fold's order, ALR-093). */
const SPAN_ORDER: readonly AlertOverlaySpan['state'][] = [
  'firing',
  'error',
  'nodata',
  'pending',
  'silenced',
  'maintenance',
  'unknown',
];
export const HEALTH_RANK: Readonly<Record<ThresholdState, number>> = {
  watch: 1,
  degraded: 2,
  failing: 3,
};
const BY_RANK: readonly ThresholdState[] = ['watch', 'watch', 'degraded', 'failing'];

const sevRank = (sev: string): number => {
  const n = /^SEV([1-4])$/.exec(sev)?.[1];
  return n === undefined ? 5 : Number(n);
};
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/**
 * The query ref a rule's problem keys are of: its condition's ref, else its single query's ref,
 * else none (T27-009 (c)).
 */
export function ruleRef(rule: AlertRuleOverlay): string | null {
  const ref = rule.condition['ref'];
  if (typeof ref === 'string' && ref !== '') return ref;
  return rule.queryRefs.length === 1 ? (rule.queryRefs[0] ?? null) : null;
}

/** A rule's line, or null when its condition draws none (another type, a bound missing). */
function lineOf(r: PanelRule, fmt: (v: number) => string): AlertLineModel | null {
  const { rule } = r;
  const c = overlayCondition(rule.condition);
  const base = {
    rule: rule.uid,
    health: severityHealth(rule.severity),
    chip: ruleChip(c, rule.severity, rule.for, fmt),
    now: rule.state === 'firing',
  };
  if (c.type === 'threshold' && (c.op === 'above' || c.op === 'below') && isNum(c.value)) {
    return { ...base, op: c.op, values: [c.value] };
  }
  if (
    c.type === 'range' &&
    (c.op === 'inside' || c.op === 'outside') &&
    isNum(c.low) &&
    isNum(c.high)
  ) {
    return { ...base, op: c.op, values: [c.low, c.high] };
  }
  return null;
}

/** The firing count of a span: an open one's the latest step, a closed one's the latest before its end. */
function countOf(
  steps: readonly AlertRuleOverlay['steps'][number][],
  to: number | null,
): number | null {
  let best: AlertRuleOverlay['steps'][number] | null = null;
  for (const s of steps) {
    if (to !== null && !(s.at < to)) continue;
    if (best === null || s.at >= best.at) best = s;
  }
  return best?.n ?? null;
}

/** Which query a rule's threshold compares when not the shown one; null: the shown one. */
export type NoteOf = (r: PanelRule) => string | null;

/** A rule's own spans as lane spans, each with the rule's note. */
function ownSpans(r: PanelRule, note: string | null): LaneSpan[] {
  const { rule } = r;
  const health = severityHealth(rule.severity);
  return rule.spans.map((s) => ({
    fromMs: s.from,
    toMs: s.to,
    clipped: s.clipped,
    state: s.state,
    rule: rule.uid,
    title: rule.title,
    health,
    src: { fromMs: s.from, toMs: s.to, clipped: s.clipped },
    n: countOf(rule.steps, s.to),
    note,
  }));
}

/**
 * When the rule stopped firing after its mark `i`, an onset: its ✓, or the step to no firing instance (an
 * end by a pause, an error or no data has no ✓); null: its last span is open and fires.
 */
function untilOf(rule: PanelRule['rule'], i: number): number | null | undefined {
  const { marks, steps, spans } = rule;
  const [from, next] = [marks[i]?.at ?? 0, marks[i + 1]];
  if (next?.kind === 'resolved') return next.at;
  const zero = steps.find((s) => s.at > from && s.n === 0);
  if (zero !== undefined) return zero.at;
  const last = spans.at(-1);
  const fires = ['firing', 'silenced', 'maintenance'].includes(last?.state ?? '');
  return next === undefined && last?.to === null && fires ? null : undefined;
}

const marksOf = (rules: readonly PanelRule[]): AlertLaneModel['marks'] =>
  rules
    .flatMap(({ rule }) =>
      rule.marks.map((m, i): LaneMark => {
        const mark = { atMs: m.at, kind: m.kind, rule: rule.uid, title: rule.title };
        const untilMs = m.kind === 'onset' ? untilOf(rule, i) : undefined;
        return untilMs === undefined ? mark : { ...mark, untilMs };
      }),
    )
    .sort((a, b) => a.atMs - b.atMs);

/** A rule's own lane. */
function ruleLane(r: PanelRule, noteOf: NoteOf | null): AlertLaneModel {
  return {
    id: r.rule.uid,
    folded: 0,
    foldTitles: [],
    rules: [r.rule.uid],
    spans: ownSpans(r, noteOf?.(r) ?? null),
    marks: marksOf([r]),
  };
}

interface Piece<T> {
  readonly from: number;
  /** Infinity: open. */
  readonly to: number;
  readonly item: T;
}

/**
 * The winner of every instant covered by `pieces`, in time order: each run of one winner is one
 * `[from, to)` (to Infinity when open). `better(a, b)` is true when `a` beats `b`.
 */
function sweep<T>(
  pieces: readonly Piece<T>[],
  better: (a: T, b: T) => boolean,
): { from: number; to: number; item: T }[] {
  const ps = pieces.filter((p) => p.to > p.from).sort((a, b) => a.from - b.from);
  const bounds = [...new Set(ps.flatMap((p) => [p.from, p.to]))].sort((a, b) => a - b);
  const out: { from: number; to: number; item: T }[] = [];
  let active: Piece<T>[] = [];
  let next = 0;
  for (let k = 0; k < bounds.length; k++) {
    const at = bounds[k] ?? Infinity;
    const end = bounds[k + 1] ?? Infinity;
    if (at === Infinity) break;
    active = active.filter((p) => p.to > at);
    while (next < ps.length && (ps[next]?.from ?? Infinity) <= at) {
      const p = ps[next];
      if (p !== undefined && p.to > at) active.push(p);
      next++;
    }
    let win: Piece<T> | null = null;
    for (const p of active) if (win === null || better(p.item, win.item)) win = p;
    if (win === null) continue;
    const last = out.at(-1);
    if (last !== undefined && last.item === win.item && last.to === at) {
      last.to = end;
    } else {
      out.push({ from: at, to: end, item: win.item });
    }
  }
  return out;
}

/**
 * The fold of `rules` (lane 4, ALR-093): at each instant the worst state (firing, error, nodata,
 * pending, silenced, maintenance, unknown), ties to the worse severity, then the rule order; each
 * piece keeps its rule's title, health, own span (`src`) and note; the marks are every folded
 * rule's.
 */
export function foldLane(
  rules: readonly PanelRule[],
  noteOf: NoteOf | null = null,
): AlertLaneModel {
  const ordered = orderRules(rules);
  const cands = ordered.flatMap((r, order) =>
    ownSpans(r, noteOf?.(r) ?? null).map((span) => ({
      span,
      order,
      sev: sevRank(r.rule.severity),
      state: SPAN_ORDER.indexOf(span.state),
    })),
  );
  type Cand = (typeof cands)[number];
  const better = (a: Cand, b: Cand): boolean =>
    a.state !== b.state ? a.state < b.state : a.sev !== b.sev ? a.sev < b.sev : a.order < b.order;
  const runs = sweep(
    cands.map((c) => ({ from: c.span.fromMs, to: c.span.toMs ?? Infinity, item: c })),
    better,
  );
  return {
    id: 'fold',
    folded: ordered.length,
    foldTitles: ordered.map((r) => r.rule.title),
    rules: ordered.map((r) => r.rule.uid),
    spans: runs.map(({ from, to, item }) => ({
      ...item.span,
      fromMs: from,
      toMs: to === Infinity ? null : to,
      clipped: item.span.src.clipped && from === item.span.src.fromMs,
    })),
    marks: marksOf(ordered),
  };
}

/** The firing tint: every rule's firing spans, the worst severity's health at each instant. */
function tintOf(rules: readonly PanelRule[]): AlertPaint['tint'] {
  const pieces = rules.flatMap((r) => {
    const rank = HEALTH_RANK[severityHealth(r.rule.severity)];
    return r.rule.spans
      .filter((s) => s.state === 'firing')
      .map((s) => ({ from: s.from, to: s.to ?? Infinity, item: rank }));
  });
  // Equal ranks are one item, so equal neighbours join.
  return sweep(pieces, (a, b) => a > b).map(({ from, to, item }) => ({
    fromMs: from,
    toMs: to === Infinity ? null : to,
    state: BY_RANK[item] ?? 'watch',
  }));
}

/** A drawn range line's areas: inside its band, outside the two sides. */
function areasOf(lines: readonly AlertLineModel[]): AlertPaint['areas'] {
  return lines.flatMap((l): AlertPaint['areas'][number][] => {
    const [low, high] = l.values;
    if (low === undefined || high === undefined) return [];
    if (l.op === 'inside') return [{ lo: low, hi: high, state: l.health }];
    if (l.op === 'outside') {
      return [
        { lo: null, hi: low, state: l.health },
        { lo: high, hi: null, state: l.health },
      ];
    }
    return [];
  });
}

/** The value axis has sums, which no condition compares: stacked bars, or counts of log lines. */
export function sumsOf(spec: VisSpec, data: FrameData | null): boolean {
  if (spec.kind !== 'bars') return false;
  return spec.counts === true || (data?.kind === 'series' && data.series.length > 1);
}

/**
 * The spec with what its kind draws of the alerts (#856); the same object for a kind without a time axis and
 * without `paint`. A state timeline has no tint: its rows are in the same colours.
 */
export function alertedSpec(spec: VisSpec, paint: AlertPaint | undefined, sums: boolean): VisSpec {
  if (paint === undefined) return spec;
  switch (spec.kind) {
    case 'line':
      return { ...spec, alerts: paint };
    case 'bars':
      return { ...spec, alerts: { ...paint, problem: [], ...(sums ? { areas: [] } : {}) } };
    case 'heatmap':
      return { ...spec, alerts: { ...paint, problem: [], areas: [] } };
    case 'stateTimeline':
      return { ...spec, alerts: { ...paint, problem: [], areas: [], tint: [] } };
    default:
      return spec;
  }
}

/** The displayed series keys of a `problem: 'exact'` rule's problem series. */
export type ProblemsOf = (rule: AlertRuleOverlay) => readonly string[];

/** The panel's alert model; null without rules. */
export function alertModel(
  rules: readonly PanelRule[],
  fmt: (v: number) => string,
  problemsOf: ProblemsOf | null,
  noteOf: NoteOf | null = null,
): PanelAlertModel | null {
  if (rules.length === 0) return null;
  const ordered = orderRules(rules);
  const noted = new Set(
    noteOf === null ? [] : ordered.filter((r) => noteOf(r) !== null).map((r) => r.rule.uid),
  );
  const lines: AlertLineModel[] = [];
  let moreLines = 0;
  for (const r of ordered) {
    if (noted.has(r.rule.uid)) continue;
    const l = lineOf(r, fmt);
    if (l === null) continue;
    if (lines.length < MAX_LINES) lines.push(l);
    else moreLines++;
  }
  const lanes =
    ordered.length <= OWN_LANES
      ? ordered.map((r) => ruleLane(r, noteOf))
      : [
          ...ordered.slice(0, OWN_LANES).map((r) => ruleLane(r, noteOf)),
          foldLane(ordered.slice(OWN_LANES), noteOf),
        ];
  const problem: string[] = [];
  if (problemsOf !== null) {
    const seen = new Set<string>();
    for (const { rule } of ordered) {
      if (rule.problem !== 'exact' || noted.has(rule.uid)) continue;
      for (const k of problemsOf(rule)) {
        if (seen.has(k)) continue;
        seen.add(k);
        problem.push(k);
      }
    }
  }
  return {
    lines,
    moreLines,
    lanes,
    problemKeys: problem,
    truncated: ordered.some((r) => r.rule.truncated),
    underlay: {
      tint: tintOf(ordered),
      areas: areasOf(lines),
      laneRows: lanes.length,
      problem,
    },
  };
}
