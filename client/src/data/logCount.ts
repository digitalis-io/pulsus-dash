/**
 * LogQL counts on the full step grid (T27-002, owner decision 2026-12-01). A LogQL metric query
 * that counts log lines (`count_over_time`, `rate`, `bytes_over_time`, `bytes_rate`, and the
 * vector aggregations over them) returns no sample for a step whose window holds no line; for
 * such a query a missing sample means 0. `isLogCountQuery` tells such a query from the others by
 * its tokens (the editor's LogQL scanner): an `unwrap` range aggregation, any other range function,
 * a comparison or a set filter (`and`, `unless`) at the metric level, arithmetic between two
 * vectors, or an unknown function make it not a count, since there absence is missing data.
 * `onGrid` puts every series on the answer's full grid, NaN at each step with no sample, so a line
 * with `nulls` `zero` (the default for a count) draws every such step as 0 and `gap` keeps a gap.
 * Nothing here is planned: the query text only picks the default (ADR-0021).
 */
import { lexLogQL, type Token } from '../editor/lang/logql/lexer';
import type { SeriesFrame } from './frames';

/** The range functions that count log lines (or their bytes). */
const COUNT_RANGE = new Set(['count_over_time', 'rate', 'bytes_over_time', 'bytes_rate']);

/** The vector functions a count passes through unchanged in meaning. */
const PASS_THROUGH = new Set([
  'sum',
  'avg',
  'min',
  'max',
  'count',
  'stddev',
  'stdvar',
  'topk',
  'bottomk',
  'sort',
  'sort_desc',
  'label_replace',
  'vector',
]);

/** Keywords that open a label list, not a call. */
const GROUPING = new Set(['by', 'without', 'on', 'ignoring', 'group_left', 'group_right']);

/** Set operators that filter the samples: absence there is not 0. */
const FILTERS = new Set(['and', 'unless']);

/** At most this many grid points are filled per series (a longer grid is left as it is). */
export const MAX_GRID_POINTS = 100_000;

const significant = (t: Token): boolean => t.kind !== 'space';

/** Whether the LogQL text `text` is a metric query whose values count log lines (see above). */
export function isLogCountQuery(text: string): boolean {
  const toks = lexLogQL(text).filter(significant);
  const word = (t: Token | undefined): string | null =>
    t?.kind === 'ident' ? text.slice(t.from, t.to) : null;
  let counted = false;
  // Paren depth, and the depth at which the current count's body closes (-1: outside one).
  let depth = 0;
  let bodyAt = -1;
  for (let i = 0; i < toks.length; i++) {
    const tok = toks[i] as Token;
    const w = word(tok);
    if (w === 'unwrap') return false;
    if (tok.kind === 'lparen') depth += 1;
    if (tok.kind === 'rparen') {
      depth -= 1;
      if (depth === bodyAt) bodyAt = -1;
    }
    // Inside a count's body: the selector and pipeline filter lines, which is still a count.
    if (bodyAt >= 0) continue;
    if (tok.kind === 'cmpOp') return false;
    if (tok.kind === 'arith') {
      const prev = toks[i - 1];
      const next = toks[i + 1];
      if (prev?.kind !== 'number' && next?.kind !== 'number') return false;
      continue;
    }
    if (w === null) continue;
    if (FILTERS.has(w)) return false;
    if (toks[i + 1]?.kind !== 'lparen' || GROUPING.has(w)) continue;
    if (COUNT_RANGE.has(w)) {
      counted = true;
      bodyAt = depth;
      continue;
    }
    if (!PASS_THROUGH.has(w)) return false;
  }
  return counted;
}

/** Vector functions whose series can go though their lines go on: one may just have left the first few. */
const RANKING = new Set(['topk', 'bottomk']);

/**
 * Whether a series of the count `text` that has no sample is certainly 0 (T16-003): what an alert
 * that fired is judged by, where a wrong 0 would close its incident. Stricter than
 * `isLogCountQuery`, which only picks how a chart draws: no `topk` or `bottomk`, no arithmetic but
 * `* number`, `number *` and `/ number` (without lines `100 - count` is 100), and nothing that the
 * scanner can't read. The server's twin is `ZeroWithoutLines`; both read `wire/fixtures/logql/line-counts.json`.
 */
export function zeroWithoutLines(text: string): boolean {
  if (!isLogCountQuery(text)) return false;
  const toks = lexLogQL(text).filter(significant);
  let depth = 0;
  let bodyAt = -1;
  for (let i = 0; i < toks.length; i++) {
    const tok = toks[i] as Token;
    if (tok.kind === 'error' || !tok.closed) return false;
    if (tok.kind === 'lparen') depth += 1;
    if (tok.kind === 'rparen') {
      depth -= 1;
      if (depth === bodyAt) bodyAt = -1;
    }
    if (bodyAt >= 0) continue;
    const s = text.slice(tok.from, tok.to);
    if (tok.kind === 'ident' && toks[i + 1]?.kind === 'lparen') {
      if (RANKING.has(s)) return false;
      if (COUNT_RANGE.has(s)) bodyAt = depth;
    }
    if (tok.kind !== 'arith') continue;
    const by = toks[i + 1]?.kind === 'number';
    if (!(s === '*' ? by || toks[i - 1]?.kind === 'number' : s === '/' && by)) return false;
  }
  return depth === 0;
}

/**
 * Each series on the grid `startMs + k·stepMs ≤ endMs`: its own samples where it has them, NaN at
 * every other grid point (a sample off the grid is kept in time order). A series already holding
 * every grid point is returned as it is; so is every series of a grid longer than `MAX_GRID_POINTS`
 * or with a step that is not positive.
 */
export function onGrid(
  series: readonly SeriesFrame[],
  startMs: number,
  endMs: number,
  stepMs: number,
): readonly SeriesFrame[] {
  if (!(stepMs > 0) || !(endMs >= startMs)) return series;
  const n = Math.floor((endMs - startMs) / stepMs) + 1;
  if (n > MAX_GRID_POINTS) return series;
  const out = series.map((s) => seriesOnGrid(s, startMs, stepMs, n));
  return out.some((g, i) => g !== series[i]) ? out : series;
}

function seriesOnGrid(s: SeriesFrame, startMs: number, stepMs: number, n: number): SeriesFrame {
  const ts = s.timestamps;
  const vs = s.values;
  // Merge the sorted grid with the sorted samples; a sample on a grid point takes it.
  const ots: number[] = [];
  const ovs: number[] = [];
  let i = 0;
  for (let k = 0; k < n; k++) {
    const g = startMs + k * stepMs;
    while (i < ts.length && (ts[i] ?? NaN) < g) {
      ots.push(ts[i] ?? NaN);
      ovs.push(vs[i] ?? NaN);
      i += 1;
    }
    if (i < ts.length && ts[i] === g) {
      ots.push(g);
      ovs.push(vs[i] ?? NaN);
      i += 1;
    } else {
      ots.push(g);
      ovs.push(NaN);
    }
  }
  for (; i < ts.length; i++) {
    ots.push(ts[i] ?? NaN);
    ovs.push(vs[i] ?? NaN);
  }
  if (ots.length === ts.length) return s;
  return { ...s, timestamps: Float64Array.from(ots), values: Float64Array.from(ovs) };
}
