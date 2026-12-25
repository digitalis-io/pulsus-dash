/**
 * The state timeline's transforms (T21-003 to T21-005; T21 §5): `coverage` splits the window into
 * parts per series, `stateRuns` merges equal display parts into runs, `reduceRow` turns a row's runs
 * into marks at a plot width (runs narrower than 6 CSS px become neutral reduction marks with alert
 * cues), and `hitTest` maps an instant to the part, its run and what is drawn there. They are pure
 * and allocation-bounded by the input; the Canvas 2D frame and the table use them now, and the
 * engine port runs the same fixtures (T21-002).
 *
 * Missing data is never a state: uncovered time and non-finite samples are Unknown ("no data", the
 * text of the first `nan` mapping, or "no longer returned" for a vanished series), drawn with the
 * hatch. Categories (every non-health value) are numbered once across the frame: `series` mappings
 * first in mapping order, then unmapped values in order of first appearance; j ≥ 7 merge into
 * "other (n)".
 */
import type { SeriesFrame } from '../../data/frames';
import type {
  DisplayColour,
  HealthState,
  HoverItem,
  PartFacts,
  RunFacts,
  RunMember,
  RunMemberList,
  TimeWindow,
  Unit,
  ValueMapping,
} from '../../engine/api';
import {
  CATEGORY_PATTERNS,
  HEALTH_PATTERN,
  NO_DATA_PATTERN,
  OTHER_PATTERN,
} from '../../engine/patterns';
import { formatValue } from '../../i18n/format';
import { t } from '../../i18n/t';
import { matchMapping } from '../valueMappings';

export type Pattern =
  | (typeof CATEGORY_PATTERNS)[number]
  | typeof HEALTH_PATTERN
  | typeof OTHER_PATTERN
  | typeof NO_DATA_PATTERN;

/** A part (T21 §5): covered (`sample`, the sample's index) or uncovered (null). */
export interface Part extends PartFacts {
  readonly sample: number | null;
}

/** A run of equal display parts in series `series` (T21-004). */
export interface Run extends RunFacts {
  readonly series: number;
  readonly key: string;
  readonly parts: readonly Part[];
  readonly colour: DisplayColour;
  readonly pattern: Pattern;
  /** The merged "other (n)" category. */
  readonly other: boolean;
  /** Every part is no data. */
  readonly noData: boolean;
}

export interface Cue {
  /** CSS px from the plot's left edge. */
  readonly x: number;
  readonly state: HealthState;
}

/** Where a mark is drawn when that isn't its own extent: the newest run and the mark it is cut from (#857). */
interface Drawn {
  readonly from?: number;
  readonly to?: number;
}

export type Mark =
  | (Drawn & { readonly kind: 'run'; readonly run: Run })
  | (Drawn & {
      readonly kind: 'reduction';
      readonly facts: RunFacts;
      /** Every member run, complete, in order. */
      readonly runs: readonly Run[];
      /** One per watch, degraded or failing member of a cluster (T21-003), one per device px. */
      readonly ticks: readonly Cue[];
      /**
       * The alert cues an isolated run or cluster centres on. The Canvas 2D draw no longer puts a
       * glyph on each (owner decision 2026-11-30: glyphs only where they fit, `stateGlyphs.ts`).
       */
      readonly glyphs: readonly Cue[];
    });

export interface Hit {
  readonly selected: Part;
  readonly selectedRun: Run;
  readonly displayed: RunFacts;
  readonly reason: 'covers' | 'reduced';
}

/** A run narrower than this (CSS px) is short (T21-003). */
export const SHORT_PX = 6;
/** Alert run centres within this (CSS px) chain into a cluster (T21-003). */
export const CLUSTER_PX = 8;
/** Members and texts a run lists before "+k more" (T25-011). */
export const LISTED = 8;
/** Categories with their own pattern; j ≥ 7 is "other (n)". */
const OWN_PATTERNS = CATEGORY_PATTERNS.length;

/** T21-005: failing 4, degraded 3, watch 2, unknown 1, ok and categories 0. */
export function healthRank(s: HealthState | null): number {
  switch (s) {
    case 'failing':
      return 4;
    case 'degraded':
      return 3;
    case 'watch':
      return 2;
    case 'unknown':
      return 1;
    default:
      return 0;
  }
}

/** The frame's categories (T21-003): `series` mappings by index, then unmapped values. */
export interface Categories {
  /** Mapping index → j. */
  readonly byMapping: ReadonlyMap<number, number>;
  /** Unmapped finite value → j. */
  readonly byValue: ReadonlyMap<number, number>;
  /** The text of each j (the mapping's, or the value in the unit). */
  readonly texts: readonly string[];
}

/** The categories of `series` under `m`: one scan of every finite value. */
export function categoriesOf(
  series: readonly SeriesFrame[],
  m: readonly ValueMapping[],
  unit: Unit = { kind: 'none' },
): Categories {
  const byMapping = new Map<number, number>();
  const byValue = new Map<number, number>();
  const texts: string[] = [];
  m.forEach((x, i) => {
    if (x.colour.role === 'series') {
      byMapping.set(i, texts.length);
      texts.push(x.text);
    }
  });
  for (const s of series) {
    for (const v of s.values) {
      if (!Number.isFinite(v) || byValue.has(v) || matchMapping(m, v) !== null) continue;
      byValue.set(v, texts.length);
      texts.push(formatValue(v, unit));
    }
  }
  return { byMapping, byValue, texts };
}

/** The "other (n)" n: the categories past the seventh. */
export const otherCount = (c: Categories): number => Math.max(0, c.texts.length - OWN_PATTERNS);

interface Ctx {
  readonly m: readonly ValueMapping[];
  readonly unit: Unit;
  readonly cats: Categories;
  readonly otherText: string;
}

type Display = Pick<PartFacts, 'displayText' | 'displayColour' | 'inOther'> & {
  readonly pattern: Pattern;
};

const UNKNOWN_COLOUR: DisplayColour = Object.freeze({ role: 'state', state: 'unknown' });
const OTHER_COLOUR: DisplayColour = Object.freeze({ role: 'other' });

function categoryDisplay(c: Ctx, j: number, text: string, mapped: number | null): Display {
  if (j >= OWN_PATTERNS) {
    return {
      displayText: c.otherText,
      displayColour: OTHER_COLOUR,
      inOther: true,
      pattern: OTHER_PATTERN,
    };
  }
  const colour = mapped === null ? null : c.m[mapped]?.colour;
  return {
    displayText: text,
    displayColour: colour?.role === 'series' ? colour : { role: 'series', index: j % 8 },
    inOther: false,
    pattern: CATEGORY_PATTERNS[j] ?? OTHER_PATTERN,
  };
}

/** One part with its mapping resolved (T21-004). */
function partOf(
  c: Ctx,
  fromMs: number,
  toMs: number,
  raw: number | null,
  sample: number | null,
  vanished: boolean,
): Part & { readonly pattern: Pattern } {
  if (vanished) {
    const text = t('state.vanished');
    return {
      fromMs,
      toMs,
      value: null,
      sample,
      mapping: null,
      text,
      state: 'unknown',
      displayText: text,
      displayColour: UNKNOWN_COLOUR,
      inOther: false,
      pattern: NO_DATA_PATTERN,
    };
  }
  const value = raw !== null && Number.isFinite(raw) ? raw : null;
  const mapping = matchMapping(c.m, value);
  const mapped = mapping === null ? undefined : c.m[mapping];
  if (value === null) {
    const text = mapped?.text ?? t('state.noData');
    return {
      fromMs,
      toMs,
      value,
      sample,
      mapping,
      text,
      state: 'unknown',
      displayText: text,
      displayColour: UNKNOWN_COLOUR,
      inOther: false,
      pattern: NO_DATA_PATTERN,
    };
  }
  if (mapped !== undefined && mapped.colour.role === 'state') {
    const s = mapped.colour.state;
    return {
      fromMs,
      toMs,
      value,
      sample,
      mapping,
      text: mapped.text,
      state: s,
      displayText: mapped.text,
      displayColour: mapped.colour,
      inOther: false,
      pattern: s === 'unknown' ? NO_DATA_PATTERN : HEALTH_PATTERN,
    };
  }
  const j =
    mapping !== null ? (c.cats.byMapping.get(mapping) ?? 0) : (c.cats.byValue.get(value) ?? 0);
  const text = mapped?.text ?? formatValue(value, c.unit);
  return {
    fromMs,
    toMs,
    value,
    sample,
    mapping,
    text,
    state: null,
    ...categoryDisplay(c, j, text, mapping),
  };
}

function ctxOf(m: readonly ValueMapping[], unit: Unit, cats: Categories): Ctx {
  return { m, unit, cats, otherText: t('state.other', { n: otherCount(cats) }) };
}

/** The parts with their patterns (coverage's work). */
function partsOf(
  c: Ctx,
  s: SeriesFrame,
  stepMs: number,
  w: TimeWindow,
): (Part & { readonly pattern: Pattern })[] {
  const out: (Part & { readonly pattern: Pattern })[] = [];
  if (!(w.toMs > w.fromMs)) return out;
  const ts = s.timestamps;
  const n = ts.length;
  if (n === 0) {
    // A series with no samples is Unknown over the whole window, however short (F4).
    out.push(partOf(c, w.fromMs, w.toMs, null, null, s.vanished === true));
    return out;
  }
  let cursor = w.fromMs;
  let covered = false;
  for (let i = 0; i < n; i++) {
    const ti = ts[i] ?? NaN;
    const next = i + 1 < n ? (ts[i + 1] ?? Infinity) : Infinity;
    const from = Math.max(ti, w.fromMs);
    const to = Math.min(ti + stepMs, next, w.toMs);
    if (!(from < to)) continue;
    if (from > cursor) out.push(partOf(c, cursor, from, null, null, false));
    out.push(partOf(c, from, to, s.values[i] ?? NaN, i, false));
    covered = true;
    cursor = to;
  }
  // A trailing uncovered part shorter than a step after a cover is not yet due: blank (F3).
  if (cursor < w.toMs && !(covered && w.toMs - cursor < stepMs)) {
    out.push(partOf(c, cursor, w.toMs, null, null, false));
  }
  // The newest sample, at the window's end or within a step after it: what holds now (T21-004, #857).
  const k = newestIndex(ts, stepMs, w);
  const at = ts[k] ?? NaN;
  if (Number.isFinite(s.values[k])) out.push(partOf(c, at, at, s.values[k] ?? NaN, k, false));
  return out;
}

/** The first sample at or less than a step after the window's end, or −1. */
function newestIndex(ts: Float64Array, stepMs: number, w: TimeWindow): number {
  const k = ts.findIndex((x) => x >= w.toMs);
  return (ts[k] ?? Infinity) < w.toMs + stepMs ? k : -1;
}

/** Whether sample `i` has a part in the window: it covers some of it, or is the newest. */
export function shownIn(ts: Float64Array, i: number, stepMs: number, w: TimeWindow): boolean {
  const from = ts[i] ?? NaN;
  if (from >= w.toMs) return i === newestIndex(ts, stepMs, w);
  return Math.min(from + stepMs, ts[i + 1] ?? Infinity) > w.fromMs;
}

const strip = (p: Part & { readonly pattern: Pattern }): Part => ({
  fromMs: p.fromMs,
  toMs: p.toMs,
  value: p.value,
  displayText: p.displayText,
  displayColour: p.displayColour,
  inOther: p.inOther,
  mapping: p.mapping,
  text: p.text,
  state: p.state,
  sample: p.sample,
});

/** The parts of `s` over `w` (T21-004), mapping resolved per part. */
export function coverage(
  s: SeriesFrame,
  m: readonly ValueMapping[],
  stepMs: number,
  w: TimeWindow,
  unit: Unit = { kind: 'none' },
): Part[] {
  return partsOf(ctxOf(m, unit, categoriesOf([s], m, unit)), s, stepMs, w).map(strip);
}

const colourKey = (c: DisplayColour): string =>
  c.role === 'state' ? `s:${c.state}` : c.role === 'series' ? `c:${String(c.index)}` : 'o';

/** Distinct values ascending, the first `LISTED`. */
function distinctOf(values: Iterable<number>): { list: number[]; count: number } {
  const all = [...new Set(values)].sort((a, b) => a - b);
  return { list: all.slice(0, LISTED), count: all.length };
}

/** Distinct texts in order: the first `LISTED` and the count. */
function textsOf(texts: Iterable<string>): { list: string[]; count: number } {
  const all = [...new Set(texts)];
  return { list: all.slice(0, LISTED), count: all.length };
}

function runOf(
  panelId: string,
  key: string,
  series: number,
  parts: (Part & { readonly pattern: Pattern })[],
): Run {
  const first = parts[0];
  const last = parts[parts.length - 1];
  if (first === undefined || last === undefined) throw new RangeError('a run has parts');
  const finite: number[] = [];
  for (const p of parts) if (p.value !== null) finite.push(p.value);
  const d = distinctOf(finite);
  const tx = textsOf(parts.map((p) => p.text));
  return {
    fromMs: first.fromMs,
    toMs: last.toMs,
    text: first.displayText,
    state: first.state,
    mixed: d.count > 1,
    distinct: d.list,
    texts: tx.list,
    textCount: tx.count,
    runId: `${panelId}:${key}:${String(first.fromMs)}`,
    members: [],
    memberCount: 0,
    samples: finite.length,
    series,
    key,
    parts: parts.map(strip),
    colour: first.displayColour,
    pattern: first.pattern,
    other: first.inOther,
    noData: parts.every((p) => p.value === null),
  };
}

/** The runs of one series (T21-004): adjacent parts with an equal display triple merge. */
export function rowRuns(
  panelId: string,
  s: SeriesFrame,
  series: number,
  m: readonly ValueMapping[],
  stepMs: number,
  w: TimeWindow,
  unit: Unit,
  cats: Categories,
): Run[] {
  const c = ctxOf(m, unit, cats);
  const out: Run[] = [];
  let group: (Part & { readonly pattern: Pattern })[] = [];
  let groupKey = '';
  for (const p of partsOf(c, s, stepMs, w)) {
    const k = `${p.displayText}\u0000${colourKey(p.displayColour)}\u0000${p.pattern}`;
    if (group.length > 0 && k === groupKey) {
      // The newest sample has no length: in the same state it changes nothing.
      if (p.fromMs < p.toMs) group.push(p);
      continue;
    }
    if (group.length > 0) out.push(runOf(panelId, s.key, series, group));
    group = [p];
    groupKey = k;
  }
  if (group.length > 0) out.push(runOf(panelId, s.key, series, group));
  return out;
}

/** The runs of every series, in series then time order (T21 §5). */
export function stateRuns(
  panelId: string,
  s: readonly SeriesFrame[],
  m: readonly ValueMapping[],
  stepMs: number,
  w: TimeWindow,
  unit: Unit = { kind: 'none' },
): Run[] {
  const cats = categoriesOf(s, m, unit);
  return s.flatMap((x, i) => rowRuns(panelId, x, i, m, stepMs, w, unit, cats));
}

/** The gap threshold (T21-004): the query step, else the smallest step between samples, else 1 ms. */
export function gapStep(stepMs: number | undefined, series: readonly SeriesFrame[]): number {
  if (stepMs !== undefined) return stepMs;
  let step = Infinity;
  for (const s of series) {
    for (let k = 1; k < s.timestamps.length; k++) {
      const d = (s.timestamps[k] ?? 0) - (s.timestamps[k - 1] ?? 0);
      if (d > 0 && d < step) step = d;
    }
  }
  return Number.isFinite(step) ? step : 1;
}

/** A run's facts alone (what events and the Inspector carry). */
export function factsOf(r: RunFacts): RunFacts {
  return {
    fromMs: r.fromMs,
    toMs: r.toMs,
    text: r.text,
    state: r.state,
    mixed: r.mixed,
    distinct: r.distinct,
    texts: r.texts,
    textCount: r.textCount,
    runId: r.runId,
    members: r.members,
    memberCount: r.memberCount,
    samples: r.samples,
  };
}

const memberOf = (r: Run): RunMember => ({
  fromMs: r.fromMs,
  toMs: r.toMs,
  text: r.text,
  state: r.state,
});

/** The worst member by `healthRank`, earliest on a tie. */
function worst<T extends { readonly state: HealthState | null }>(xs: readonly T[]): T | undefined {
  let best: T | undefined;
  for (const x of xs)
    if (best === undefined || healthRank(x.state) > healthRank(best.state)) best = x;
  return best;
}

/** The alert cues of a reduction's members (T21-003), x in CSS px from the plot's left edge. */
function cuesOf(runs: readonly Run[], x: (ms: number) => number): { ticks: Cue[]; glyphs: Cue[] } {
  const alerts: Cue[] = [];
  for (const r of runs) {
    if (healthRank(r.state) >= 2 && r.state !== null) {
      alerts.push({ x: x((r.fromMs + r.toMs) / 2), state: r.state });
    }
  }
  const ticks: Cue[] = [];
  const glyphs: Cue[] = [];
  let i = 0;
  while (i < alerts.length) {
    let j = i + 1;
    while (j < alerts.length && (alerts[j]?.x ?? 0) - (alerts[j - 1]?.x ?? 0) < CLUSTER_PX) j++;
    const cluster = alerts.slice(i, j);
    const head = cluster[0];
    const tail = cluster[cluster.length - 1];
    const w = worst(cluster);
    if (head !== undefined && tail !== undefined && w !== undefined) {
      if (cluster.length === 1) {
        glyphs.push(head);
      } else {
        // One tick per device px (the transform's px), the worst state there.
        for (const c of cluster) {
          const prev = ticks[ticks.length - 1];
          if (prev !== undefined && Math.floor(prev.x) === Math.floor(c.x)) {
            if (healthRank(c.state) > healthRank(prev.state))
              ticks[ticks.length - 1] = { x: prev.x, state: c.state };
          } else {
            ticks.push(c);
          }
        }
        glyphs.push({ x: (head.x + tail.x) / 2, state: w.state });
      }
    }
    i = j;
  }
  return { ticks, glyphs };
}

function reductionOf(
  panelId: string,
  runs: readonly Run[],
  x: (ms: number) => number,
): Extract<Mark, { kind: 'reduction' }> {
  const first = runs[0];
  const last = runs[runs.length - 1];
  if (first === undefined || last === undefined) throw new RangeError('a reduction has runs');
  const values: number[] = [];
  let samples = 0;
  for (const r of runs) {
    samples += r.samples;
    for (const p of r.parts) if (p.value !== null) values.push(p.value);
  }
  const d = distinctOf(values);
  const tx = textsOf(runs.map((r) => r.text));
  const n = runs.length;
  const facts: RunFacts = {
    fromMs: first.fromMs,
    toMs: last.toMs,
    text: n === 1 ? t('state.reduced.one') : t('state.reduced.many', { n }),
    state: worst(runs)?.state ?? null,
    mixed: d.count > 1,
    distinct: d.list,
    texts: tx.list,
    textCount: tx.count,
    runId: `${panelId}:${first.key}:r${String(first.fromMs)}`,
    members: runs.slice(0, LISTED).map(memberOf),
    memberCount: n,
    samples,
  };
  return { kind: 'reduction', facts, runs, ...cuesOf(runs, x) };
}

/**
 * A row's marks at `plotPx` CSS px over `w` (T21-003, T21-005): runs of 6 px or more stay `run`
 * marks; every maximal sequence of shorter runs becomes one `reduction`. The newest run that reaches the
 * window's end is always its own mark, at least 2 px and, as far as it covers no more than half of the mark
 * before it, 6 px at the right edge (#857).
 */
export function reduceRow(
  panelId: string,
  row: readonly Run[],
  w: TimeWindow,
  plotPx: number,
): Mark[] {
  const span = w.toMs - w.fromMs;
  const scale = span > 0 ? plotPx / span : 0;
  const x = (ms: number): number => (ms - w.fromMs) * scale;
  const out: Mark[] = [];
  let short: Run[] = [];
  const flush = (): void => {
    if (short.length > 0) out.push(reductionOf(panelId, short, x));
    short = [];
  };
  const tail = row[row.length - 1];
  for (const r of row) {
    const px = (Math.min(r.toMs, w.toMs) - Math.max(r.fromMs, w.fromMs)) * scale;
    if (px < SHORT_PX) {
      if (r === tail && row.length > 1 && r.samples > 0 && r.toMs >= w.toMs && scale > 0) break;
      short.push(r);
      continue;
    }
    flush();
    out.push({ kind: 'run', run: r });
    if (r === tail) return out;
  }
  flush();
  const before = out[out.length - 1];
  if (tail === undefined || before === undefined) return out;
  if (before.kind === 'reduction' && before.runs[before.runs.length - 1] === tail) return out;
  const room = (plotPx - Math.max(0, x(markFrom(before)))) / 2;
  const from = w.toMs - Math.max(2, Math.min(SHORT_PX, room)) / scale;
  out[out.length - 1] = { ...before, to: from };
  out.push({ kind: 'run', run: tail, from });
  return out;
}

/** A mark's extent as drawn, ms. */
export const markFrom = (k: Mark): number =>
  k.from ?? (k.kind === 'run' ? k.run.fromMs : k.facts.fromMs);
export const markTo = (k: Mark): number => k.to ?? (k.kind === 'run' ? k.run.toMs : k.facts.toMs);

/** The index of the interval covering `at` in sorted, disjoint `xs`, or −1. */
function covering<T>(
  xs: readonly T[],
  at: number,
  from: (x: T) => number,
  to: (x: T) => number,
): number {
  let lo = 0;
  let hi = xs.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const x = xs[mid];
    if (x === undefined) return -1;
    if (at < from(x)) hi = mid - 1;
    else if (at >= to(x)) lo = mid + 1;
    else return mid;
  }
  return -1;
}

/** The mark covering `atMs` in a row's marks, or −1. */
export function markAt(marks: readonly Mark[], atMs: number): number {
  return covering(marks, atMs, markFrom, markTo);
}

/**
 * The part covering `atMs`, its run and what is drawn there (T21-005); null outside coverage. The
 * run is found in the mark's complete `runs`, the part in the run's complete `parts`.
 */
export function hitTest(marks: readonly Mark[], atMs: number): Hit | null {
  const mark = marks[markAt(marks, atMs)];
  if (mark === undefined) return null;
  const run =
    mark.kind === 'run'
      ? mark.run
      : mark.runs[
          covering(
            mark.runs,
            atMs,
            (r) => r.fromMs,
            (r) => r.toMs,
          )
        ];
  if (run === undefined) return null;
  const part =
    run.parts[
      covering(
        run.parts,
        atMs,
        (p) => p.fromMs,
        (p) => p.toMs,
      )
      // The newest run is drawn wider than it is: its first part.
    ] ?? (mark.from === undefined ? undefined : run.parts[0]);
  if (part === undefined) return null;
  return mark.kind === 'run'
    ? { selected: part, selectedRun: run, displayed: factsOf(run), reason: 'covers' }
    : { selected: part, selectedRun: run, displayed: mark.facts, reason: 'reduced' };
}

/** The complete lists of what a mark draws (T25-011): its texts and, for a reduction, its runs. */
export function listsOf(mark: Mark): RunMemberList {
  if (mark.kind === 'reduction') {
    return { texts: [...new Set(mark.runs.map((r) => r.text))], members: mark.runs.map(memberOf) };
  }
  return { texts: [...new Set(mark.run.parts.map((p) => p.text))], members: [] };
}

const partFacts = (p: Part): PartFacts => ({
  fromMs: p.fromMs,
  toMs: p.toMs,
  value: p.value,
  displayText: p.displayText,
  displayColour: p.displayColour,
  inOther: p.inOther,
  mapping: p.mapping,
  text: p.text,
  state: p.state,
});

/** The seam's `segment` item of a hit at `atMs` in a row of `marks` (T21 §5 `HoverItem`). */
export function segmentOf(
  key: string,
  atMs: number,
  h: Hit,
  marks: readonly Mark[],
): Extract<HoverItem, { kind: 'segment' }> {
  const mark = marks[markAt(marks, atMs)];
  return {
    kind: 'segment',
    key,
    // Within the part: the newest run is drawn from before its time.
    atMs: Math.max(atMs, h.selected.fromMs),
    part: partFacts(h.selected),
    run: factsOf(h.selectedRun),
    displayed: h.displayed,
    reason: h.reason,
    lists: mark === undefined ? { texts: [], members: [] } : listsOf(mark),
    parts:
      mark === undefined
        ? 0
        : mark.kind === 'run'
          ? mark.run.parts.length
          : mark.runs.reduce((n, r) => n + r.parts.length, 0),
  };
}

/** The reductions drawn in `rows` (T21-005): k marks holding n parts. */
export function reductionCount(rows: readonly (readonly Mark[])[]): { k: number; n: number } {
  let k = 0;
  let n = 0;
  for (const marks of rows) {
    for (const m of marks) {
      if (m.kind !== 'reduction') continue;
      k += 1;
      for (const r of m.runs) n += r.parts.length;
    }
  }
  return { k, n };
}

/** The coverage meter's reduction line (VIZ-005), or null when nothing is reduced. */
export function reductionText(rows: readonly (readonly Mark[])[]): string | null {
  const { k, n } = reductionCount(rows);
  return k === 0 ? null : t('state.reducedMeter', { k, n });
}
