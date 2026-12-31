/** The words that the TraceQL editor marks. What a query may say is PulsusDB's to decide (T09-002). */

/** Highlighted as functions. */
export const FUNCTIONS: ReadonlySet<string> = new Set([
  'count',
  'avg',
  'max',
  'min',
  'sum',
  'rate',
  'count_over_time',
  'quantile_over_time',
  'histogram_over_time',
  'sum_over_time',
  'min_over_time',
  'max_over_time',
  'avg_over_time',
  'compare',
  'topk',
  'bottomk',
]);

/** Highlighted as keywords. */
export const KEYWORDS: ReadonlySet<string> = new Set([
  'select',
  'by',
  'coalesce',
  'true',
  'false',
  'nil',
  'ok',
  'error',
  'unset',
  'unspecified',
  'internal',
  'server',
  'client',
  'producer',
  'consumer',
]);
