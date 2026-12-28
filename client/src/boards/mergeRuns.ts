/**
 * A multi-query panel's one outcome from every ref's run (#204; SRF-030): one result set per ref
 * (each its own planned request), shown overlaid. Series keep 16-hex keys (`KEY_PATTERN`, the
 * engines' rule): ref A keeps its keys, B–D get theirs XOR a constant per ref, so the same series
 * from two refs stays two series with their own colours. Each series is named by its ref's legend
 * name, else the panel's, else its label set; a name two refs both give gets ` · R`. An Auto
 * panel of LogQL refs runs each on the stream path: their metric answers are merged the same way
 * (drawn as a line), and a log-lines answer is the state `logLines` (lines are not overlaid). Scalars and
 * strings are left out of the overlay. Store fields (`held`, `fit`, `rank`) are not merged: the
 * merged result draws as it is.
 */
import type { Completeness } from '../data/decode';
import type { SeriesFrame } from '../data/frames';
import { fromRange, type ExploreResult } from '../vis/autovis';
import { seriesDisplayName } from '../vis/legendFormat';
import type { PanelOutcome } from './panelRun';
import type { QueryRef } from './panelQueries';
import type { FieldSource } from '../vis/fields';
import type { PanelRun } from './usePanelRun';

export interface MergePart {
  readonly ref: QueryRef;
  /** The ref's own legend name; null: the panel's, else the label set. */
  readonly legendFormat: string | null;
  readonly outcome: PanelOutcome;
}

export interface RunPart {
  readonly ref: QueryRef;
  readonly legendFormat: string | null;
  readonly run: PanelRun;
  /** The ref runs no text (blank): skipped, unless every ref is blank. */
  readonly blank: boolean;
}

/** The XOR of each ref's keys, as two 32-bit halves (A: none). */
const MASKS: Readonly<Record<QueryRef, readonly [number, number] | null>> = {
  A: null,
  B: [0x9e3779b9, 0x7f4a7c15],
  C: [0xbf58476d, 0x1ce4e5b9],
  D: [0x94d049bb, 0x133111eb],
};

const hex8 = (n: number): string => (n >>> 0).toString(16).padStart(8, '0');

/** The key of `ref`'s series `key` in the merged result: still 16 lower-case hex digits. */
export function refKey(ref: QueryRef, key: string): string {
  const m = MASKS[ref];
  if (m === null || !/^[0-9a-f]{16}$/.test(key)) return key;
  const hi = parseInt(key.slice(0, 8), 16) ^ m[0];
  const lo = parseInt(key.slice(8), 16) ^ m[1];
  return hex8(hi) + hex8(lo);
}

/**
 * A displayed series' source ref and raw key (#526 §4.3): a merged outcome's from its per-key
 * sources, the key turned back by `refKey` (an XOR, its own inverse); a single run's ref is
 * `sources.all` (ref A without sources) and its keys are raw.
 */
export function displayedSource(
  o: PanelOutcome,
  key: string,
): { readonly ref: QueryRef; readonly raw: string } {
  const merged = o.sources?.byKey?.get(key);
  if (merged !== undefined) return { ref: merged.ref, raw: refKey(merged.ref, key) };
  return { ref: o.sources?.all.ref ?? 'A', raw: key };
}

const seriesOf = (r: ExploreResult): readonly SeriesFrame[] =>
  r.kind === 'series' ? r.series : [];

function completenessOf(rs: readonly ExploreResult[]): Completeness {
  const first = rs[0]?.completeness;
  if (first === undefined) throw new Error('mergeRuns: no result');
  return {
    ...first,
    truncated: rs.some((r) => r.completeness.truncated),
    warnings: rs.flatMap((r) => r.completeness.warnings),
    infos: rs.flatMap((r) => r.completeness.infos),
  };
}

/** One series result of every part's `pick` result, keyed and named per ref (§ module doc). */
function mergeResults(
  parts: readonly { ref: QueryRef; legendFormat: string | null; result: ExploreResult }[],
  panelLegend: string | null,
): ExploreResult {
  const first = parts[0];
  if (first === undefined) throw new Error('mergeRuns: no parts');
  const rows = parts.flatMap((p) =>
    seriesOf(p.result).map((s) => ({
      ref: p.ref,
      s,
      base: seriesDisplayName(s, p.legendFormat ?? panelLegend),
    })),
  );
  // A base name that more than one ref gives, a ref's own legend name included.
  const refsOf = new Map<string, Set<QueryRef>>();
  for (const r of rows) refsOf.set(r.base, (refsOf.get(r.base) ?? new Set()).add(r.ref));
  const series = rows.map((r): SeriesFrame => {
    const shared = (refsOf.get(r.base)?.size ?? 0) > 1;
    return { ...r.s, key: refKey(r.ref, r.s.key), name: shared ? `${r.base} · ${r.ref}` : r.base };
  });
  const results = parts.map((p) => p.result);
  const ranged = results.find((r) => r.kind === 'series' && r.source === 'range');
  const read = results.find((r) => r.kind === 'series' && r.asOfMs !== undefined);
  return {
    kind: 'series',
    source: ranged === undefined ? 'instant' : 'range',
    series,
    stepMs: ranged?.kind === 'series' ? ranged.stepMs : null,
    ...(read?.kind === 'series' && read.asOfMs !== undefined ? { asOfMs: read.asOfMs } : {}),
    completeness: completenessOf(results),
    // Every ref a LogQL count of log lines: a step with no sample is 0 by default (T27-002).
    ...(results.every((r) => r.kind === 'series' && r.countLike === true)
      ? { countLike: true as const }
      : {}),
  };
}

/** One outcome of every part's outcome, in part order (the display order of the refs). */
export function mergeOutcomes(
  parts: readonly MergePart[],
  panelLegend: string | null,
): PanelOutcome {
  const first = parts[0];
  if (first === undefined) throw new Error('mergeOutcomes: no parts');
  const result = mergeResults(
    parts.map((p) => ({ ref: p.ref, legendFormat: p.legendFormat, result: p.outcome.result })),
    panelLegend,
  );
  const baselines = parts.map((p) => p.outcome.baseline);
  const baseline = baselines.every((b) => b === undefined)
    ? undefined
    : baselines.some((b) => b === undefined || b === 'failed')
      ? ('failed' as const)
      : baselines.includes('pending')
        ? ('pending' as const)
        : mergeResults(
            parts.map((p) => ({
              ref: p.ref,
              legendFormat: p.legendFormat,
              result: p.outcome.baseline as ExploreResult,
            })),
            panelLegend,
          );
  // Each merged series' producing ref and rate (#421; T28-002, T22-017): its own part's.
  const byKey = new Map<string, FieldSource>();
  for (const p of parts) {
    const source = { ref: p.ref, rateApplied: p.outcome.planned.rateApplied };
    for (const s of seriesOf(p.outcome.result)) byKey.set(refKey(p.ref, s.key), source);
  }
  return {
    key: ['multi', ...parts.map((p) => p.outcome.key)],
    planned: first.outcome.planned,
    result,
    ...(first.outcome.logKind === undefined ? {} : { logKind: first.outcome.logKind }),
    ...(baseline === undefined ? {} : { baseline }),
    ...(parts.some((p) => p.outcome.partial === true) ? { partial: true as const } : {}),
    ...(parts.some((p) => p.outcome.result.kind !== 'series') ? { leftOut: true as const } : {}),
    sources: {
      all: { ref: first.ref, rateApplied: first.outcome.planned.rateApplied },
      byKey,
    },
  };
}

/** Planned facts of a LogQL probe answer (no PromQL rate or histogram facts). */
function probePlanned(text: string, expanded: string | null): PanelOutcome['planned'] {
  return {
    query: text,
    expanded: expanded ?? text,
    bytes: 0,
    valueType: 'unknown',
    rateCandidate: false,
    rateApplied: false,
    histogram: false,
  };
}

const streamOutcomes = new WeakMap<object, PanelOutcome>();

/** A LogQL Auto ref's metric answer as an outcome (cached per answer); null until it has one. */
function streamOutcome(p: RunPart): PanelOutcome | null {
  const st = p.run.stream?.state ?? null;
  if (st?.phase !== 'series' || st.series === null) return null;
  let o = streamOutcomes.get(st.series);
  if (o === undefined) {
    o = {
      key: ['stream', p.ref, p.run.text],
      planned: probePlanned(p.run.text, p.run.expanded),
      result: fromRange(st.series),
      logKind: 'series',
    };
    streamOutcomes.set(st.series, o);
  }
  return o;
}

/** `r` with each series named by `format` (`seriesDisplayName`); any other result is `r`. */
function relabel(r: ExploreResult, format: string): ExploreResult {
  if (r.kind !== 'series') return r;
  return { ...r, series: r.series.map((x) => ({ ...x, name: seriesDisplayName(x, format) })) };
}

const relabelled = new WeakMap<object, Map<string, PanelOutcome>>();

/** `o` with its series results (the result, the held span, the baseline) named by `format`. */
function relabelOutcome(o: PanelOutcome, format: string): PanelOutcome {
  let byFormat = relabelled.get(o);
  if (byFormat === undefined) {
    byFormat = new Map();
    relabelled.set(o, byFormat);
  }
  let n = byFormat.get(format);
  if (n === undefined) {
    const b = o.baseline;
    n = {
      ...o,
      result: relabel(o.result, format),
      ...(o.held === undefined ? {} : { held: relabel(o.held, format) }),
      ...(b === undefined || typeof b === 'string' ? {} : { baseline: relabel(b, format) }),
    };
    byFormat.set(format, n);
  }
  return n;
}

const sourced = new WeakMap<PanelOutcome, Map<QueryRef, PanelOutcome>>();

/** `o` with every field's source `ref` and `o`'s rate (#421, T28-002), per outcome and ref. */
function withSource(o: PanelOutcome, ref: QueryRef): PanelOutcome {
  let byRef = sourced.get(o);
  if (byRef === undefined) {
    byRef = new Map();
    sourced.set(o, byRef);
  }
  let n = byRef.get(ref);
  if (n === undefined) {
    n = { ...o, sources: { all: { ref, rateApplied: o.planned.rateApplied } } };
    byRef.set(ref, n);
  }
  return n;
}

/**
 * The run of the one live ref of a multi-query panel (path b): unchanged, except that a series
 * answer takes the ref's own legend name and every answer its ref as its fields' source (#421; ref
 * A, the default source, leaves the run as it is). A LogQL Auto probe's metric answer becomes the
 * run's outcome (drawn as a line, as the stream path does); log lines and a pending probe stay the
 * run.
 */
function named(p: RunPart): PanelRun {
  const format = p.legendFormat;
  const ref = p.ref;
  if (format === null && ref === 'A') return p.run;
  const shaped = (o: PanelOutcome): PanelOutcome => {
    const named = format !== null && o.result.kind === 'series' ? relabelOutcome(o, format) : o;
    return ref === 'A' ? named : withSource(named, ref);
  };
  const o = p.run.outcome;
  if (o !== null) {
    const n = shaped(o);
    return n === o ? p.run : { ...p.run, outcome: n };
  }
  const so = p.run.stream === null ? null : streamOutcome(p);
  return so === null ? p.run : { ...p.run, stream: null, outcome: shaped(so) };
}

/** Whether the ref's query is answered: its log stream's too, which is no answer when it failed. */
const hasAnswer = (p: RunPart): boolean =>
  p.run.outcome !== null || ['streams', 'series'].includes(p.run.stream?.state?.phase ?? '');

/** Cached merges: the same outcomes give the same object (stable props for the frame). */
const cache = new WeakMap<
  PanelOutcome,
  { parts: readonly MergePart[]; legend: string | null; merged: PanelOutcome }[]
>();

function cachedMerge(parts: readonly MergePart[], panelLegend: string | null): PanelOutcome {
  const head = parts[0]?.outcome;
  if (head === undefined) throw new Error('mergeRuns: no parts');
  const list = cache.get(head) ?? [];
  const hit = list.find(
    (e) =>
      e.legend === panelLegend &&
      e.parts.length === parts.length &&
      e.parts.every((p, i) => {
        const q = parts[i];
        return (
          q !== undefined &&
          p.ref === q.ref &&
          p.legendFormat === q.legendFormat &&
          p.outcome === q.outcome
        );
      }),
  );
  if (hit !== undefined) return hit.merged;
  const merged = mergeOutcomes(parts, panelLegend);
  // A few entries per head outcome: older ones are dropped.
  cache.set(head, [{ parts, legend: panelLegend, merged }, ...list.slice(0, 3)]);
  return merged;
}

/**
 * The panel's run from its refs' runs; blank refs are skipped. (a) No live ref: the first ref's run.
 * (b) One live ref: its run unchanged, a series answer named by the ref's own legend name
 * (`named`). (c) Two or more: the first ref that is blocked or failed is the run shown; otherwise
 * one merged outcome once every ref has one (until then none, fetching while any fetches).
 */
export function mergeRuns(parts: readonly RunPart[], panelLegend: string | null): PanelRun {
  const live = parts.filter((p) => !p.blank);
  const first = live[0] ?? parts[0];
  if (first === undefined) throw new Error('mergeRuns: no parts');
  // (a) No live ref: the first ref's run (its empty-query state), unchanged.
  if (live.length === 0) return first.run;
  // (b) One live ref: its run, unchanged in type and behaviour; only a series answer takes the
  // ref's own legend name.
  if (live.length === 1) return parts.length === 1 ? first.run : named(first);
  // (c) Two or more live refs: the merge.
  const stopped = live.filter((p) => p.run.blocked !== null || p.run.error !== null);
  // A variable without a value (#888 A3f) empties the panel only once no other query has a fault to show.
  const fault = stopped.find((p) => p.run.blocked !== 'variableEmpty');
  if (fault !== undefined) return fault.run;
  if (stopped[0] !== undefined) {
    const open = live.find((p) => p.run.blocked === null && !hasAnswer(p));
    return (open ?? stopped[0]).run;
  }
  const fetching = live.some((p) => p.run.fetching);
  // LogQL Auto refs (the stream path): each probe's metric answer is the ref's outcome.
  if (live.some((p) => p.run.stream !== null)) {
    const states = live.map((p) => p.run.stream?.state ?? null);
    if (states.some((s) => s?.phase === 'streams')) {
      return { ...first.run, blocked: 'logLines', ready: false, outcome: null, stream: null };
    }
  }
  const outcomes = live.map((p) => p.run.outcome ?? streamOutcome(p));
  const outcome = outcomes.every((o): o is PanelOutcome => o !== null)
    ? cachedMerge(
        live.map((p, i) => ({
          ref: p.ref,
          legendFormat: p.legendFormat,
          outcome: outcomes[i] as PanelOutcome,
        })),
        panelLegend,
      )
    : null;
  const moved = live.some((p) => p.run.moved === true);
  return {
    ...first.run,
    stream: null,
    moved,
    ready: live.every((p) => p.run.ready),
    outcome,
    fetching,
    placeholder: live.some((p) => p.run.placeholder),
    retry: () => {
      for (const p of live) p.run.retry();
    },
    rank: null,
    stale: first.run.stale,
  };
}
