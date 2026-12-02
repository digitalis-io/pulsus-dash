/**
 * Categorical data builders (T22 §10.2; plan #173 Part 1 §5, Part 2 §4.5): `byVersion`, `many`,
 * `threeKeys` and the `barchart-dupes` series, as explore results or marks, for the gallery and
 * the tests (`test/categoryFixtures.ts` re-exports them). Keys are `000000000000<n>` in hex.
 */
import type { Completeness } from '../data/decode';
import type { CategoryRow, Labels, SeriesFrame } from '../data/frames';
import type { ExploreResult } from '../vis/autovis';
import type { Thresholds } from '../vis/thresholds';

/** The key of row `n`: 16 hex digits. */
export function fkey(n: number): string {
  return n.toString(16).padStart(16, '0');
}

/** A complete run: not truncated, no warnings. */
export const COMPLETE: Completeness = Object.freeze({
  truncated: false,
  warnings: [],
  infos: [],
  queryId: null,
  dataAgeMs: null,
  readCache: null,
  readCacheThroughMs: null,
});

/** The instant of the instant fixtures, and the range grid t0…t3. */
export const AT_MS = 1_000_000;
export const T = [0, 60_000, 120_000, 180_000] as const;

export interface InstantSpec {
  readonly key?: string;
  readonly labels: Labels;
  readonly value: number;
  readonly atMs?: number;
}

export interface RangeSpec {
  readonly key?: string;
  readonly labels: Labels;
  readonly values: readonly number[];
  readonly timestamps?: readonly number[];
}

/** An instant vector: one sample per series, keyed by index (1-based) unless given. */
export function instant(specs: readonly InstantSpec[], q: Completeness = COMPLETE): ExploreResult {
  const series: SeriesFrame[] = specs.map((s, i) => ({
    key: s.key ?? fkey(i + 1),
    labels: s.labels,
    timestamps: new Float64Array([s.atMs ?? AT_MS]),
    values: new Float64Array([s.value]),
  }));
  return { kind: 'series', source: 'instant', series, stepMs: null, completeness: q };
}

/** A range result: on `T` unless given, keyed by index (1-based) unless given. */
export function range(specs: readonly RangeSpec[], q: Completeness = COMPLETE): ExploreResult {
  const series: SeriesFrame[] = specs.map((s, i) => ({
    key: s.key ?? fkey(i + 1),
    labels: s.labels,
    timestamps: new Float64Array(s.timestamps ?? T.slice(0, s.values.length)),
    values: new Float64Array(s.values),
  }));
  return { kind: 'series', source: 'range', series, stepMs: 60_000, completeness: q };
}

/** `byVersion`: `{version=2.29…2.33}` = 40, 7, 120, 3, 15 (T22 §10.2). */
export const BY_VERSION: readonly InstantSpec[] = [
  { labels: { version: '2.29' }, value: 40 },
  { labels: { version: '2.30' }, value: 7 },
  { labels: { version: '2.31' }, value: 120 },
  { labels: { version: '2.32' }, value: 3 },
  { labels: { version: '2.33' }, value: 15 },
];

export const byVersion = (): ExploreResult => instant(BY_VERSION);

/** `threeKeys`: `{a, b, c}` = {1,x,p}, {2,y,p}, {3,x,q}, {4,y,q} = 4, 3, 2, 1 (three keys vary). */
export const threeKeys = (): ExploreResult =>
  instant([
    { labels: { a: '1', b: 'x', c: 'p' }, value: 4 },
    { labels: { a: '2', b: 'y', c: 'p' }, value: 3 },
    { labels: { a: '3', b: 'x', c: 'q' }, value: 2 },
    { labels: { a: '4', b: 'y', c: 'q' }, value: 1 },
  ]);

/** `barchart-dupes`: {2.31, eu} 50, {2.31, us} 70, {2.30, eu} 20. */
export const dupes = (): ExploreResult =>
  instant([
    { labels: { version: '2.31', region: 'eu' }, value: 50 },
    { labels: { version: '2.31', region: 'us' }, value: 70 },
    { labels: { version: '2.30', region: 'eu' }, value: 20 },
  ]);

/**
 * `many`: 250 rows with values 250…1, in valueDesc order, labels `{n: String(v)}` and named so;
 * states set directly: only the value-10 row is `failing`, every other row `ok`.
 */
export function many(): CategoryRow[] {
  const rows: CategoryRow[] = [];
  for (let v = 250; v >= 1; v--) {
    rows.push({
      key: fkey(v),
      labels: { n: String(v) },
      name: String(v),
      value: v,
      state: v === 10 ? 'failing' : 'ok',
      baseline: null,
      anomaly: null,
      members: null,
    });
  }
  return rows;
}

/** A plain row (no state, baseline or members). */
export function row(key: string, name: string, value: number, labels: Labels = {}): CategoryRow {
  return { key, labels, name, value, state: null, baseline: null, anomaly: null, members: null };
}

/** `pie-six` (T22 §10.5): six large parts `{version=2.30…2.35}` = 30, 24, 18, 12, 9, 7. */
export const PIE_SIX: readonly InstantSpec[] = [
  { labels: { version: '2.30' }, value: 30 },
  { labels: { version: '2.31' }, value: 24 },
  { labels: { version: '2.32' }, value: 18 },
  { labels: { version: '2.33' }, value: 12 },
  { labels: { version: '2.34' }, value: 9 },
  { labels: { version: '2.35' }, value: 7 },
];

/** `pie-small` (T22 §10.5): `{version=2.36…2.41}` = 90, 6, 1.5, 1, 1, 0.5 (a total of 100). */
export const PIE_SMALL: readonly InstantSpec[] = [
  { labels: { version: '2.36' }, value: 90 },
  { labels: { version: '2.37' }, value: 6 },
  { labels: { version: '2.38' }, value: 1.5 },
  { labels: { version: '2.39' }, value: 1 },
  { labels: { version: '2.40' }, value: 1 },
  { labels: { version: '2.41' }, value: 0.5 },
];

/** Nine parts `{version=2.21…2.29}` = 9…1 (the guard's `9 parts: shown as bars`). */
export const PIE_NINE: readonly InstantSpec[] = Array.from({ length: 9 }, (_, i) => ({
  labels: { version: `2.${String(21 + i)}` },
  value: 9 - i,
}));
/** `stat3`'s thresholds (T22 §10.2): above, watch 5 and failing 8. */
export const STAT3_THRESHOLDS: Thresholds = {
  direction: 'above',
  steps: [
    { value: 5, state: 'watch', label: '' },
    { value: 8, state: 'failing', label: '' },
  ],
};

/** `stat3` (T22 §10.2): instant `{series=s1…s3}` = 9, 5, 1, keyed 1…3. */
export const stat3 = (q: Completeness = COMPLETE): ExploreResult =>
  instant(
    [
      { labels: { series: 's1' }, value: 9 },
      { labels: { series: 's2' }, value: 5 },
      { labels: { series: 's3' }, value: 1 },
    ],
    q,
  );

/** The regions of `grouped` and their scales (T22 §4.9.5). */
const REGIONS: readonly (readonly [string, number])[] = [
  ['eu', 1],
  ['us', 0.5],
  ['ap', 0.25],
];

/**
 * `grouped` (T22 §4.9.5, #434): versions 2.29…2.33 × regions eu, us, ap (15 series, version-major,
 * keyed 1…15), `BY_VERSION`'s values × 1, 0.5 and 0.25.
 */
export const GROUPED: readonly InstantSpec[] = BY_VERSION.flatMap((v) =>
  REGIONS.map(([region, scale]) => ({
    labels: { version: v.labels['version'] ?? '', region },
    value: v.value * scale,
  })),
);

export const grouped = (): ExploreResult => instant(GROUPED);

/** `grouped` as a range result: each series [v / 2, v, v / 4], so its `max` is `grouped`'s value. */
export const groupedRange = (): ExploreResult =>
  range(GROUPED.map((s) => ({ labels: s.labels, values: [s.value / 2, s.value, s.value / 4] })));

/** `grouped` with the slot (2.31, eu) held by two series, `pod="a"` 70 and `pod="b"` 50. */
export const GROUPED_PODS: readonly InstantSpec[] = GROUPED.flatMap((s) =>
  s.labels['version'] === '2.31' && s.labels['region'] === 'eu'
    ? [
        { labels: { ...s.labels, pod: 'a' }, value: 70 },
        { labels: { ...s.labels, pod: 'b' }, value: 50 },
      ]
    : [s],
);

/** The value of `grouped10` at version index `vi` (0…4) and region `rj` (0…9). */
function grouped10Value(vi: number, j: number): number {
  if (j === 0) return vi === 0 ? -5 : 60 + vi;
  if (j === 8) return vi === 0 ? 250 : 20 + vi;
  if (j === 9) return vi === 2 ? 500 : 15 + vi;
  return 60 - 5 * j + vi;
}

const VERSIONS5 = ['2.29', '2.30', '2.31', '2.32', '2.33'] as const;

/**
 * `grouped10` (T22 §4.9.5, #434): versions 2.29…2.33 (vi = 0…4) × regions r0…r9: rj (j = 1…7) =
 * 60 − 5j + vi; r0 = 60 + vi but −5 at 2.29 (the minimum); r8 = 20 + vi but 250 at 2.29; r9 =
 * 15 + vi but 500 at 2.31 (the maximum). Group order r9, r8, r1, r2, r0, r3…r7.
 */
export const GROUPED10: readonly InstantSpec[] = VERSIONS5.flatMap((version, vi) =>
  Array.from({ length: 10 }, (_, j) => ({
    labels: { version, region: `r${String(j)}` },
    value: grouped10Value(vi, j),
  })),
);

/** `specs` as marks keyed 1…n, named `<version> <region>`, with `state` per spec. */
function groupedRows(
  specs: readonly InstantSpec[],
  state: (s: InstantSpec) => CategoryRow['state'],
): CategoryRow[] {
  return specs.map((s, i) => ({
    key: fkey(i + 1),
    labels: s.labels,
    name: `${s.labels['version'] ?? ''} ${s.labels['region'] ?? ''}`,
    value: s.value,
    state: state(s),
    baseline: null,
    anomaly: null,
    members: null,
  }));
}

/** `GROUPED10` as marks, states set by hand: only (2.29, r8) = 250 is `failing`, every other `ok`. */
export function grouped10Marks(): CategoryRow[] {
  return groupedRows(GROUPED10, (s) =>
    s.labels['version'] === '2.29' && s.labels['region'] === 'r8' ? 'failing' : 'ok',
  );
}

/**
 * Ten groups r0…r9 over versions 2.29…2.33 as marks: r0 = 1, rj = 200 + j `failing` (j = 1…8),
 * r9 = 1000; eight groups hold failing values, r9 the maximum and r0 the minimum.
 */
export function grouped10FailingMarks(): CategoryRow[] {
  const specs: InstantSpec[] = VERSIONS5.flatMap((version) =>
    Array.from({ length: 10 }, (_, j) => ({
      labels: { version, region: `r${String(j)}` },
      value: j === 0 ? 1 : j === 9 ? 1000 : 200 + j,
    })),
  );
  return groupedRows(specs, (s) => {
    const r = s.labels['region'];
    return r === 'r0' || r === 'r9' ? 'ok' : 'failing';
  });
}
