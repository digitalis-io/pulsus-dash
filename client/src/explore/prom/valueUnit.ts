/**
 * The unit of what a query gives (T09 §4.9): of its metrics by what the source says, else by the base unit that their names
 * end in, followed through the functions and signs that keep it. What isn't sure has none.
 */
import {
  isNumber,
  type Binary,
  type PromNode,
  type PromReading,
  type Selector,
} from '../../editor/lang/promql/read';
import { unitLabel, type Unit } from '../../i18n/format';
import type { VisKind } from '../../vis/autovis';
import { rated, unitOf, type PanelUnits, type UnitId } from '../../vis/units';

/** Units as sources write them. */
const NAMED: Readonly<Record<string, UnitId>> = {
  bytes: 'bytes',
  bits: 'bits',
  seconds: 'seconds',
  milliseconds: 'milliseconds',
  microseconds: 'microseconds',
  nanoseconds: 'nanoseconds',
  ratio: 'percentUnit',
  percent: 'percent',
};
const BASE = /_(bytes|seconds|ratio)$/;
/** When something was, in seconds since 1970: no length of time. */
const MOMENT = /_time(?:stamp)?_seconds$/;

/** What a piece gives: `count` is a number of things, `moment` a point in time, null a value that nobody knows the unit of. */
interface Measure {
  readonly of: Unit | 'count' | 'moment' | null;
  /** Of each second, or of some other share of a time. */
  readonly isRate: boolean;
}
const NONE: Unit = { kind: 'none' };
const UNKNOWN: Measure = { of: null, isRate: false };
const COUNT: Measure = { of: 'count', isRate: false };
const MOMENTS: Measure = { of: 'moment', isRate: false };
const SECONDS: Measure = { of: unitOf({ id: 'seconds' }), isRate: false };
/** What spreads or adds up points in time. */
const BETWEEN = /^(?:increase|delta|idelta|stddev|stddev_over_time|mad_over_time)$/;
const ADDS = /^(?:sum|sum_over_time)$/;

/** What a function that keeps the unit makes of it. */
const kept = (fn: string, m: Measure): Measure =>
  m.of !== 'moment' ? m : BETWEEN.test(fn) ? SECONDS : ADDS.test(fn) ? UNKNOWN : m;

const KEEP_RANGE =
  /^(?:increase|delta|idelta|predict_linear|(?:avg|min|max|sum|last|first|stddev|quantile|mad)_over_time)$/;
const KEEP_AGGREGATE = /^(?:sum|avg|min|max|stddev|quantile|topk|bottomk|limitk|limit_ratio)$/;
const KEEP_CALL =
  /^(?:abs|ceil|floor|round|clamp|clamp_min|clamp_max|sort|sort_desc|label_replace|label_join|scalar|histogram_quantile)$/;

const same = (a: Measure['of'], b: Measure['of']) => JSON.stringify(a) === JSON.stringify(b);

class Units {
  readonly #said: (metric: string) => string;
  constructor(said: (metric: string) => string) {
    this.#said = said;
  }

  #selector(s: Selector, isQuantile: boolean): Measure {
    if (s.metric === null) return UNKNOWN;
    if (MOMENT.test(s.metric)) return MOMENTS;
    const [part = ''] = /_(?:bucket|count)$/.exec(s.metric) ?? [];
    // A bucket holds how many there were; only their percentile is in the unit of the histogram.
    if (part === '_count' || (part !== '' && !isQuantile)) return COUNT;
    const said =
      NAMED[this.#said(s.metric)] ?? NAMED[this.#said(s.metric.replace(/_(?:bucket|sum)$/, ''))];
    const name = s.metric.replace(/_(?:bucket|sum|total)$/, '');
    const id = said ?? NAMED[BASE.exec(name)?.[1] ?? ''];
    if (id !== undefined) return { of: unitOf({ id }), isRate: false };
    return s.metric.endsWith('_total') ? COUNT : UNKNOWN;
  }

  of(n: PromNode, isQuantile = false): Measure {
    switch (n.kind) {
      case 'selector':
        return this.#selector(n, isQuantile);
      case 'range': {
        const inner = this.of(n.of, isQuantile);
        if (/^(?:rate|irate|deriv)$/.test(n.fn))
          return inner.of === 'moment' ? UNKNOWN : { ...inner, isRate: true };
        return KEEP_RANGE.test(n.fn) ? kept(n.fn, inner) : UNKNOWN;
      }
      case 'aggregate':
        if (n.fn === 'count') return COUNT;
        return KEEP_AGGREGATE.test(n.fn) ? kept(n.fn, this.of(n.of, isQuantile)) : UNKNOWN;
      case 'call': {
        if (n.fn === 'time') return MOMENTS;
        const inner = n.args.find((a) => !isNumber(a));
        if (inner === undefined || !KEEP_CALL.test(n.fn)) return UNKNOWN;
        if (n.fn !== 'histogram_quantile') return this.of(inner, isQuantile);
        // How fast its buckets fill doesn't matter to where the percentile is.
        return { of: this.of(inner, true).of, isRate: false };
      }
      case 'binary':
        return this.#binary(n);
      case 'hand': {
        const [inner] = n.inner;
        return n.why === 'minus' && inner !== undefined ? this.of(inner) : UNKNOWN;
      }
      case 'number':
        return UNKNOWN;
    }
  }

  #binary(n: Binary): Measure {
    if (n.bool !== null) return UNKNOWN;
    const isScale = !/^(?:[=!]=|[<>]=?|and|or|unless|\+|-)$/.test(n.fn);
    const left = isNumber(n.left) && !(n.left.kind === 'call') ? null : this.of(n.left);
    const right = isNumber(n.right) ? null : this.of(n.right);
    if (left === null || right === null) return isScale ? UNKNOWN : (left ?? right ?? UNKNOWN);
    if (left.of === 'moment' && n.fn === '-') {
      // How long ago, or how long between. Whatever is taken from now is a moment too, if it is in seconds.
      const isNow = n.left.kind === 'call';
      return right.of === 'moment' || (isNow && same(right.of, SECONDS.of))
        ? SECONDS
        : same(right.of, SECONDS.of)
          ? left
          : UNKNOWN;
    }
    if (n.fn === '+' || n.fn === '-')
      return same(left.of, right.of) && left.isRate === right.isRate ? left : UNKNOWN;
    if (!isScale) return left;
    // So much for each of them: the average of a histogram, or the bytes of a request.
    if (
      n.fn === '/' &&
      right.of === 'count' &&
      left.of !== 'count' &&
      (left.isRate || !right.isRate)
    )
      return { of: left.of, isRate: left.isRate && !right.isRate };
    // Metrics that only lend their labels are 1.
    if (n.fn === '*' && n.group !== null) {
      const [many, one] = n.group.many === 'left' ? [left, n.right] : [right, n.left];
      if (lends(one)) return many;
    }
    return UNKNOWN;
  }
}

/** Whether a side is always 1: a `group`, or a metric by the naming convention, alone or added up to one a pair. */
const lends = (n: PromNode): boolean =>
  n.kind === 'selector'
    ? n.metric?.endsWith('_info') === true
    : n.kind === 'aggregate' &&
      (n.fn === 'group' || (/^(?:max|min|avg)$/.test(n.fn) && lends(n.of)));

/** A unit for each second. Seconds of work for each second are a plain number: how many were at work, such as processors. */
const eachSecond = (u: Unit): Unit => {
  if (u.kind !== 'time') return rated(u);
  const label = unitLabel(u) ?? 's';
  return label === 's' ? NONE : { kind: 'suffix', suffix: `${label}/s` };
};

/** The unit of the values that a query gives; null: none, or nobody knows. `said`: what the source says of a metric, or ''. */
export function valueUnit(r: PromReading, said: (metric: string) => string): Unit | null {
  if (r.root === null) return null;
  const { of, isRate } = new Units(said).of(r.root);
  const unit = of === 'count' || of === 'moment' ? null : of;
  return isRate ? eachSecond(unit ?? NONE) : unit;
}

/**
 * The units that a query's result is drawn in. `rateApplied`: the server drew the rate of what the text names. A heatmap's
 * values are the bounds of its buckets, and its cells how much is in them.
 */
export function drawnUnits(
  r: PromReading,
  said: (metric: string) => string,
  kind: VisKind,
  rateApplied: boolean,
): PanelUnits {
  const own = valueUnit(r, said) ?? NONE;
  const value = rateApplied ? eachSecond(own) : own;
  if (kind !== 'heatmap') return { value, count: rateApplied ? eachSecond(NONE) : NONE };
  const bounds = r.root === null ? null : new Units(said).of(r.root, true).of;
  return { value: bounds === null || typeof bounds === 'string' ? NONE : bounds, count: value };
}
