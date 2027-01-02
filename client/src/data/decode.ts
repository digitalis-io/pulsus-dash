/**
 * The single decoder of query responses (ADR-0014 §5, T04-010): the BFF's JSON frames (plan #62
 * §3.4, T04 §0) into `SeriesFrame`s with `Float64Array` columns, NaN for an absent point. Every
 * field is validated; anything else is a `DecodeError` naming the JSON pointer of the first bad
 * element. Log lines and volumes are decoded by `api/http/logs.ts`, a chunk of its own; their types
 * are here. Arrow arrives behind the same functions with the engine (#68).
 */
import type { ValueType } from '../editor/lang/types';
import { KEY_PATTERN, type ScalarFrame, type SeriesFrame } from './frames';
import type { LogFrame } from './logFrame';

export interface Completeness {
  readonly truncated: boolean;
  readonly warnings: readonly string[];
  readonly infos: readonly string[];
  readonly queryId: string | null;
  readonly dataAgeMs: number | null;
  readonly readCache: 'hit' | 'miss' | 'bypass' | 'other' | null;
  readonly readCacheThroughMs: number | null;
}

/** The statistic a stable top-k ranks by (SRF-079, T07-032). */
export type RankStat = 'mean' | 'max' | 'p95' | 'last';

/**
 * A plan's stable top-k (plan #543 §3.3, OpenAPI `PlannedQuery.rank`): applied, one set over the
 * range; or declined, the text ran per step for `reason` (`series`: read before the cap).
 */
export type PlannedRank =
  | {
      readonly applied: true;
      readonly op: 'topk' | 'bottomk';
      readonly k: number;
      readonly grouped: boolean;
      readonly by: RankStat;
    }
  | {
      readonly applied: false;
      readonly by: RankStat;
      readonly reason: 'k' | 'shape' | 'too_many';
      readonly series?: number;
    };

/**
 * How an answer was cut to its highest series (T07-043, OpenAPI `PlannedTop`): the `k` highest by `by` of `series`.
 * `partial`: there are more than `series`, since the source doesn't give all. It chose the highest itself, over the range
 * before `asOfMs`, or without one those of each moment.
 */
export interface PlannedTop {
  readonly k: number;
  readonly by: RankStat;
  readonly series: number;
  readonly partial: boolean;
  readonly asOfMs?: number;
  /** A top for each moment took so many series in all: these were in it the most often. */
  readonly chosen?: number;
  /**
   * `sum`: the last series is what those left out add up to. `range`: the answer is the highest, the average and the lowest of
   * all series at each time (T07-044).
   */
  readonly rest?: 'sum' | 'range';
}

/** What the server planned and sent (plan #112 §3.8, OpenAPI `PlannedQuery`). */
export interface PlannedQuery {
  /** The text sent to PulsusDB. */
  readonly query: string;
  /** The substituted text before the rate rewrite. */
  readonly expanded: string;
  readonly bytes: number;
  readonly valueType: ValueType;
  readonly rateCandidate: boolean;
  readonly rateApplied: boolean;
  readonly histogram: boolean;
  /** The values are the parts of a whole (T22 §4.5, #175); absent (an older server) = false. */
  readonly partition?: true;
  readonly stepMs?: number;
  readonly rateWindowMs?: number;
  /** The stable top-k (#543); absent: the request did not rank, or the text has no top-k. */
  readonly rank?: PlannedRank;
  /** The cut to the highest series (T07-043); absent: it wasn't asked for, or the answer is whole. */
  readonly top?: PlannedTop;
}

/** What the server planned and sent for a LogQL query (plan #116 §3.8, OpenAPI `LogqlPlannedQuery`). */
export interface LogqlPlannedQuery {
  /** The text sent to PulsusDB (volume: the template around `expanded`). */
  readonly query: string;
  /** The substituted text. */
  readonly expanded: string;
  readonly bytes: number;
  readonly stepMs: number;
}

/** Frames on a range grid. */
export interface RangeFrame {
  readonly startMs: number;
  readonly endMs: number;
  readonly stepMs: number;
  readonly series: readonly SeriesFrame[];
  readonly completeness: Completeness;
}

/** The scope epoch and sequence the BFF used for a request (ADR-0038, #304 §A.2). */
export interface ScopeStamp {
  readonly epoch: string;
  readonly seq: number;
}

/** A PromQL range result: the frames and what the server planned and sent. */
export type RangeResult = RangeFrame & {
  readonly planned: PlannedQuery;
  /**
   * Per series, aligned with `series`: 1 where the point was absent upstream (`null` / a null
   * slot); null when no point of that series is absent. Absent member: none is absent.
   */
  readonly absent?: readonly (Uint8Array | null)[];
  /** The response's `X-Pulsus-Scope-Epoch` / `-Seq`; null or absent when it carried none. */
  readonly scope?: ScopeStamp | null;
};

export type InstantResult = {
  readonly planned: PlannedQuery;
  readonly atMs: number;
  readonly completeness: Completeness;
} & (
  | {
      readonly kind: 'series';
      readonly resultType: 'vector' | 'matrix';
      readonly series: readonly SeriesFrame[];
    }
  | { readonly kind: 'scalar'; readonly scalar: ScalarFrame }
  | { readonly kind: 'string'; readonly value: string; readonly timestampMs: number }
);

export class DecodeError extends Error {
  /** JSON pointer of the first bad element, e.g. `/frames/0/values/3`. */
  readonly path: string;

  constructor(path: string, message: string) {
    super(message);
    this.name = 'DecodeError';
    this.path = path;
  }
}

export type Obj = Readonly<Record<string, unknown>>;

function isObject(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** A JSON pointer reference token (RFC 6901). */
export function token(s: string): string {
  return s.replace(/~/g, '~0').replace(/\//g, '~1');
}

export function object(v: unknown, path: string): Obj {
  if (!isObject(v)) throw new DecodeError(path, 'expected an object');
  return v;
}

export function array(v: unknown, path: string): readonly unknown[] {
  if (!Array.isArray(v)) throw new DecodeError(path, 'expected an array');
  return v;
}

export function integer(v: unknown, path: string): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v)) {
    throw new DecodeError(path, 'expected an integer');
  }
  return v;
}

export function string(v: unknown, path: string): string {
  if (typeof v !== 'string') throw new DecodeError(path, 'expected a string');
  return v;
}

function strings(v: unknown, path: string): string[] {
  return array(v, path).map((x, i) => string(x, `${path}/${String(i)}`));
}

/** A frame value: a finite number is itself; `"NaN"`, `"+Inf"`, `"-Inf"`; `null` (absent) is NaN. */
export function decodeValue(v: unknown, path: string): number {
  if (v === null) return NaN;
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (v === 'NaN') return NaN;
  if (v === '+Inf') return Infinity;
  if (v === '-Inf') return -Infinity;
  throw new DecodeError(path, 'expected a number, "NaN", "+Inf", "-Inf" or null');
}

/** A frame and its absent mask (1 where the point was `null`); null when none is. */
function decodeFrameAbsent(v: unknown, path: string): [SeriesFrame, Uint8Array | null] {
  const f = decodeFrame(v, path);
  const vs = (v as Obj)['values'] as readonly unknown[];
  let mask: Uint8Array | null = null;
  for (let i = 0; i < vs.length; i++) {
    if (vs[i] !== null) continue;
    mask ??= new Uint8Array(vs.length);
    mask[i] = 1;
  }
  return [f, mask];
}

function decodeFrame(v: unknown, path: string): SeriesFrame {
  const f = object(v, path);
  const key = string(f['key'], `${path}/key`);
  if (!KEY_PATTERN.test(key)) throw new DecodeError(`${path}/key`, 'expected 16 hex digits');
  const rawLabels = object(f['labels'], `${path}/labels`);
  const labels: Record<string, string> = {};
  for (const [k, x] of Object.entries(rawLabels)) {
    labels[k] = string(x, `${path}/labels/${token(k)}`);
  }
  const ts = array(f['timestamps'], `${path}/timestamps`);
  const timestamps = new Float64Array(ts.length);
  ts.forEach((t, i) => {
    const n = integer(t, `${path}/timestamps/${String(i)}`);
    if (i > 0 && !(n > (timestamps[i - 1] ?? NaN))) {
      throw new DecodeError(`${path}/timestamps/${String(i)}`, 'timestamps must increase');
    }
    timestamps[i] = n;
  });
  const vs = array(f['values'], `${path}/values`);
  if (vs.length !== ts.length) {
    throw new DecodeError(`${path}/values`, 'values and timestamps differ in length');
  }
  const values = new Float64Array(vs.length);
  vs.forEach((x, i) => {
    values[i] = decodeValue(x, `${path}/values/${String(i)}`);
  });
  return { key, labels, timestamps, values };
}

function frames(v: unknown, path: string): SeriesFrame[] {
  return array(v, path).map((f, i) => decodeFrame(f, `${path}/${String(i)}`));
}

const READ_CACHE = ['hit', 'miss', 'bypass', 'other'] as const;

function optional<T>(
  c: Obj,
  name: string,
  path: string,
  f: (v: unknown, p: string) => T,
): T | null {
  return c[name] === undefined ? null : f(c[name], `${path}/${name}`);
}

function nonNegative(v: unknown, path: string): number {
  const n = integer(v, path);
  if (n < 0) throw new DecodeError(path, 'expected a non-negative integer');
  return n;
}

export function decodeCompleteness(v: unknown, path: string): Completeness {
  const c = object(v, path);
  if (typeof c['truncated'] !== 'boolean') {
    throw new DecodeError(`${path}/truncated`, 'expected a boolean');
  }
  return {
    truncated: c['truncated'],
    warnings: strings(c['warnings'], `${path}/warnings`),
    infos: strings(c['infos'], `${path}/infos`),
    queryId: optional(c, 'query_id', path, string),
    dataAgeMs: optional(c, 'data_age_ms', path, nonNegative),
    readCache: optional(c, 'read_cache', path, (x, p) => {
      const s = READ_CACHE.find((r) => r === x);
      if (s === undefined) throw new DecodeError(p, 'expected hit, miss, bypass or other');
      return s;
    }),
    readCacheThroughMs: optional(c, 'read_cache_through_ms', path, nonNegative),
  };
}

const VALUE_TYPES = ['scalar', 'string', 'vector', 'matrix', 'unknown'] as const;

function boolean(v: unknown, path: string): boolean {
  if (typeof v !== 'boolean') throw new DecodeError(path, 'expected a boolean');
  return v;
}

const RANK_STATS = ['mean', 'max', 'p95', 'last'] as const;
const RANK_REASONS = ['k', 'shape', 'too_many'] as const;

/** One of `values` at `path`. */
function oneOf<T extends string>(v: unknown, path: string, values: readonly T[]): T {
  const x = values.find((s) => s === v);
  if (x === undefined) throw new DecodeError(path, `expected one of ${values.join(', ')}`);
  return x;
}

/** Decodes a `PlannedRank` at `path` (#543, T07-032): applied, or declined with its reason. */
function decodeRank(v: unknown, path: string): PlannedRank {
  const r = object(v, path);
  const by = oneOf(r['by'], `${path}/by`, RANK_STATS);
  if (boolean(r['applied'], `${path}/applied`)) {
    return {
      applied: true,
      op: oneOf(r['op'], `${path}/op`, ['topk', 'bottomk'] as const),
      k: nonNegative(r['k'], `${path}/k`),
      grouped: optional(r, 'grouped', path, boolean) === true,
      by,
    };
  }
  const series = optional(r, 'series', path, nonNegative);
  return {
    applied: false,
    by,
    reason: oneOf(r['reason'], `${path}/reason`, RANK_REASONS),
    ...(series === null ? {} : { series }),
  };
}

const RESTS = ['sum', 'range'] as const;

function decodeTop(v: unknown, path: string): PlannedTop {
  const r = object(v, path);
  const asOf = optional(r, 'as_of', path, nonNegative);
  const chosen = optional(r, 'chosen', path, nonNegative);
  const rest = optional(r, 'rest', path, (v, at) => oneOf(v, at, RESTS));
  return {
    k: nonNegative(r['k'], `${path}/k`),
    by: oneOf(r['by'], `${path}/by`, RANK_STATS),
    series: nonNegative(r['series'], `${path}/series`),
    partial: optional(r, 'partial', path, boolean) === true,
    ...(asOf === null ? {} : { asOfMs: asOf }),
    ...(chosen === null ? {} : { chosen }),
    ...(rest === null ? {} : { rest }),
  };
}

/** Decodes a `PlannedQuery` at `path` (plan #112 §3.8). */
export function decodePlanned(v: unknown, path: string): PlannedQuery {
  const p = object(v, path);
  const valueType = VALUE_TYPES.find((t) => t === p['value_type']);
  if (valueType === undefined) {
    throw new DecodeError(
      `${path}/value_type`,
      'expected scalar, string, vector, matrix or unknown',
    );
  }
  const stepMs = optional(p, 'step_ms', path, nonNegative);
  const rateWindowMs = optional(p, 'rate_window_ms', path, nonNegative);
  const partition = optional(p, 'partition', path, boolean);
  const rank = optional(p, 'rank', path, decodeRank);
  const top = optional(p, 'top', path, decodeTop);
  return {
    query: string(p['query'], `${path}/query`),
    expanded: string(p['expanded'], `${path}/expanded`),
    bytes: nonNegative(p['bytes'], `${path}/bytes`),
    valueType,
    rateCandidate: boolean(p['rate_candidate'], `${path}/rate_candidate`),
    rateApplied: boolean(p['rate_applied'], `${path}/rate_applied`),
    histogram: boolean(p['histogram'], `${path}/histogram`),
    ...(partition === true ? { partition } : {}),
    ...(stepMs === null ? {} : { stepMs }),
    ...(rateWindowMs === null ? {} : { rateWindowMs }),
    ...(rank === null ? {} : { rank }),
    ...(top === null ? {} : { top }),
  };
}

/** Decodes a `LogqlPlannedQuery` at `path` (plan #116 §3.8). */
export function decodeLogqlPlanned(v: unknown, path: string): LogqlPlannedQuery {
  const p = object(v, path);
  return {
    query: string(p['query'], `${path}/query`),
    expanded: string(p['expanded'], `${path}/expanded`),
    bytes: nonNegative(p['bytes'], `${path}/bytes`),
    stepMs: nonNegative(p['step_ms'], `${path}/step_ms`),
  };
}

/** Decodes the grid, frames and completeness of a range body; a `planned` member is not read. */
export function decodeRangeFrame(body: unknown): RangeFrame {
  const b = object(body, '');
  return {
    startMs: integer(b['start'], '/start'),
    endMs: integer(b['end'], '/end'),
    stepMs: integer(b['step'], '/step'),
    series: frames(b['frames'], '/frames'),
    completeness: decodeCompleteness(b['completeness'], '/completeness'),
  };
}

/** What the rule preview route planned (#528 §3.6, OpenAPI `PromPreviewPlanned` / `LogPreviewPlanned`). */
export type RulePreviewPlanned =
  | {
      readonly language: 'promql';
      readonly query: string;
      readonly expanded: string;
      readonly stepMs: number;
      readonly rateApplied: boolean;
      readonly bytes: number;
    }
  | {
      readonly language: 'logql';
      readonly query: string;
      readonly expanded: string;
      readonly stepMs: number;
      readonly bytes: number;
    };

/** A rule preview body (OpenAPI `RulePreview`): the range frame, the window and the plan. */
export type RulePreviewResult = RangeFrame & {
  readonly window: { readonly from: number; readonly to: number };
  readonly planned: RulePreviewPlanned;
};

/**
 * Decodes a `RulePreview` body (#528 §3.6): `decodeRangeFrame` plus the language-tagged `planned`
 * (PromQL with `rateApplied`, LogQL without) and the window asked for.
 */
export function decodeRulePreview(body: unknown): RulePreviewResult {
  const b = object(body, '');
  const p = object(b['planned'], '/planned');
  const language = oneOf(p['language'], '/planned/language', ['promql', 'logql'] as const);
  const common = {
    query: string(p['query'], '/planned/query'),
    expanded: string(p['expanded'], '/planned/expanded'),
    stepMs: nonNegative(p['stepMs'], '/planned/stepMs'),
    bytes: nonNegative(p['bytes'], '/planned/bytes'),
  };
  const planned: RulePreviewPlanned =
    language === 'promql'
      ? { language, ...common, rateApplied: boolean(p['rateApplied'], '/planned/rateApplied') }
      : { language, ...common };
  const w = object(b['window'], '/window');
  return {
    ...decodeRangeFrame(body),
    window: { from: integer(w['from'], '/window/from'), to: integer(w['to'], '/window/to') },
    planned,
  };
}

/**
 * Decodes a `PromRangeResponse` body; `planned` is required. `absent` (#304 §A.3) marks the
 * `null` points; a `"NaN"` point is present.
 */
export function decodeRange(body: unknown): RangeResult {
  const b = object(body, '');
  const planned = decodePlanned(b['planned'], '/planned');
  // The members in decodeRangeFrame's order, so the first bad one is reported as before.
  const startMs = integer(b['start'], '/start');
  const endMs = integer(b['end'], '/end');
  const stepMs = integer(b['step'], '/step');
  const fs = array(b['frames'], '/frames').map((f, i) =>
    decodeFrameAbsent(f, `/frames/${String(i)}`),
  );
  const absent = fs.map(([, m]) => m);
  return {
    planned,
    startMs,
    endMs,
    stepMs,
    series: fs.map(([f]) => f),
    completeness: decodeCompleteness(b['completeness'], '/completeness'),
    ...(absent.some((m) => m !== null) ? { absent } : {}),
  };
}

const RESULT_TYPES = ['vector', 'matrix', 'scalar', 'string'] as const;

/** Decodes a `PromInstantResponse` body. */
export function decodeInstant(body: unknown): InstantResult {
  const b = object(body, '');
  const resultType = RESULT_TYPES.find((r) => r === b['result_type']);
  if (resultType === undefined) {
    throw new DecodeError('/result_type', 'expected vector, matrix, scalar or string');
  }
  const planned = decodePlanned(b['planned'], '/planned');
  const atMs = integer(b['at'], '/at');
  const series = frames(b['frames'], '/frames');
  const completeness = decodeCompleteness(b['completeness'], '/completeness');
  switch (resultType) {
    case 'vector':
    case 'matrix':
      return { kind: 'series', resultType, series, atMs, completeness, planned };
    case 'scalar': {
      const s = object(b['scalar'], '/scalar');
      const scalar = {
        value: decodeValue(s['value'], '/scalar/value'),
        timestampMs: integer(s['timestamp'], '/scalar/timestamp'),
      };
      return { kind: 'scalar', scalar, atMs, completeness, planned };
    }
    case 'string': {
      const s = object(b['string'], '/string');
      return {
        kind: 'string',
        value: string(s['value'], '/string/value'),
        timestampMs: integer(s['timestamp'], '/string/timestamp'),
        atMs,
        completeness,
        planned,
      };
    }
  }
}

/** A LogQL range result: a log page, or the frames of a LogQL metric query on the grid. */
export type LogsResult =
  | {
      readonly kind: 'streams';
      /** The request's window `(fromMs, toMs]`. */
      readonly fromMs: number;
      readonly toMs: number;
      /** The grid step. */
      readonly stepMs: number;
      readonly frame: LogFrame;
      /** The next page's cursor; null when no entry of the window is left. */
      readonly cursor: string | null;
      readonly completeness: Completeness;
      /** What the server planned and sent. */
      readonly planned: LogqlPlannedQuery;
    }
  | ({
      readonly kind: 'series';
      readonly planned: LogqlPlannedQuery;
      /**
       * The query counts log lines (`isLogCountQuery`): its series are on the full step grid, a
       * step without a sample NaN, and a line draws it as 0 unless the panel sets `nulls`
       * (T27-002, owner decision 2026-12-01). Absent: not a count.
       */
      readonly countLike?: true;
    } & RangeFrame);

/** A log volume result: the level frames and what the server planned and sent. */
export type VolumeResult = RangeFrame & { readonly planned: LogqlPlannedQuery };

export interface PromValues {
  readonly values: readonly string[];
  readonly completeness: Completeness;
}

export interface PromSeriesSet {
  readonly series: readonly {
    readonly key: string;
    readonly labels: Readonly<Record<string, string>>;
  }[];
  readonly completeness: Completeness;
}

export interface PromMetricMetadata {
  readonly type: string;
  readonly help: string;
  readonly unit: string;
}

export interface PromMetadata {
  readonly metrics: Readonly<Record<string, readonly PromMetricMetadata[]>>;
  readonly completeness: Completeness;
}

/** Decodes a `PromValuesResponse` body (label names or values). */
export function decodeValues(body: unknown): PromValues {
  const b = object(body, '');
  return {
    values: strings(b['values'], '/values'),
    completeness: decodeCompleteness(b['completeness'], '/completeness'),
  };
}

/** A JSON object of strings; `Object.fromEntries` keeps every name an own property. */
function labelSet(v: unknown, path: string): Record<string, string> {
  return Object.fromEntries(
    Object.entries(object(v, path)).map(([k, x]) => [k, string(x, `${path}/${token(k)}`)]),
  );
}

/** Decodes a `PromSeriesResponse` body; every key matches `KEY_PATTERN`. */
export function decodeSeriesSet(body: unknown): PromSeriesSet {
  const b = object(body, '');
  const series = array(b['series'], '/series').map((v, i) => {
    const path = `/series/${String(i)}`;
    const s = object(v, path);
    const key = string(s['key'], `${path}/key`);
    if (!KEY_PATTERN.test(key)) throw new DecodeError(`${path}/key`, 'expected 16 hex digits');
    return { key, labels: labelSet(s['labels'], `${path}/labels`) };
  });
  return { series, completeness: decodeCompleteness(b['completeness'], '/completeness') };
}

/** Decodes a `PromMetadataResponse` body. */
export function decodeMetadata(body: unknown): PromMetadata {
  const b = object(body, '');
  const metrics = Object.fromEntries(
    Object.entries(object(b['metrics'], '/metrics')).map(([name, entries]) => {
      const path = `/metrics/${token(name)}`;
      const list = array(entries, path).map((e, i): PromMetricMetadata => {
        const p = `${path}/${String(i)}`;
        const m = object(e, p);
        return {
          type: string(m['type'], `${p}/type`),
          help: string(m['help'], `${p}/help`),
          unit: string(m['unit'], `${p}/unit`),
        };
      });
      return [name, list];
    }),
  );
  return { metrics, completeness: decodeCompleteness(b['completeness'], '/completeness') };
}
