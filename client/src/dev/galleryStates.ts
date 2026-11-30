/**
 * The state timeline gallery (T21 §10, VIZ-069; #170): seeded entries for `golden:interim-gallery`,
 * `golden:greyscale` and `bench:frame-interim-time-kinds`. Times are fractions of the window, so
 * the entries are pure functions of the window and the seed; the page draws them 720 CSS px wide,
 * so "40 px" and "4 px" segments are what the T21 §10 rows name.
 */
import type {
  FrameData,
  SeriesFrame,
  StateTimelineSpec,
  TimeWindow,
  ValueMapping,
} from '../engine/api';
import { t } from '../i18n/t';
import { STATE_DEFAULTS } from '../vis/valueMappings';
import { GALLERY_SEED } from './gallery';
import { keyHash } from './keyHash';
import { hash01 } from './synth';

export type StateGalleryId =
  | 'state-timeline-states'
  | 'state-timeline-categories'
  | 'state-timeline-narrow'
  | 'state-timeline-wide'
  | 'state-timeline-zoomed'
  | 'state-timeline-cap';

export interface StateGalleryEntry {
  readonly id: StateGalleryId;
  readonly spec: StateTimelineSpec;
  readonly data: FrameData;
}

/** The plot width the page gives the entries (720 px frames, short row names). */
export const STATE_GALLERY_W = 720;

const health: readonly ValueMapping[] = [
  { match: { kind: 'value', value: 0 }, text: 'ok', colour: { role: 'state', state: 'ok' } },
  { match: { kind: 'value', value: 1 }, text: 'watch', colour: { role: 'state', state: 'watch' } },
  {
    match: { kind: 'value', value: 2 },
    text: 'failing',
    colour: { role: 'state', state: 'failing' },
  },
];

const UP: ValueMapping = {
  match: { kind: 'value', value: 3 },
  text: 'up',
  colour: { role: 'state', state: 'ok' },
};

/** Nine categories v1…v9: v1 and v4 share colour 2, v2 and v5 colour 5 (T21 §10 F10). */
const categories: readonly ValueMapping[] = [2, 5, 0, 2, 5, 1, 3, 4, 6].map((index, i) => ({
  match: { kind: 'value', value: 10 + i + 1 },
  text: `v${String(i + 1)}`,
  colour: { role: 'series', index },
}));

const spec = (title: string, mappings: readonly ValueMapping[]): StateTimelineSpec => ({
  kind: 'stateTimeline',
  title,
  unit: { kind: 'none' },
  ...STATE_DEFAULTS,
  mappings,
});

function series(name: string, ts: readonly number[], vs: readonly number[]): SeriesFrame {
  const labels = { __name__: 'state', target: name };
  return {
    key: keyHash(labels),
    labels,
    timestamps: Float64Array.from(ts),
    values: Float64Array.from(vs),
  };
}

/** A row of `[value, px]` segments laid end to end from the window start, at `pxMs` per px. */
function segments(
  name: string,
  w: TimeWindow,
  pxMs: number,
  segs: readonly (readonly [number, number])[],
): SeriesFrame {
  const ts: number[] = [];
  const vs: number[] = [];
  let at = w.fromMs;
  for (const [v, px] of segs) {
    ts.push(at);
    vs.push(v);
    at += px * pxMs;
  }
  return series(name, ts, vs);
}

/** `n` steps of the window from seed `s`: each step keeps the state with probability 1 − p. */
function walk(
  s: number,
  j: number,
  n: number,
  p: number,
  w: TimeWindow,
  states: number,
): { ts: number[]; vs: number[] } {
  const step = (w.toMs - w.fromMs) / n;
  const ts: number[] = [];
  const vs: number[] = [];
  let v = 0;
  for (let k = 0; k < n; k++) {
    if (hash01(s, j, k, 1) < p) v = Math.floor(hash01(s, j, k, 2) * states);
    ts.push(Math.round(w.fromMs + k * step));
    vs.push(v);
  }
  return { ts, vs };
}

/** The gallery's step: 1/60 of the window for the walks, one window for the laid-out rows. */
export function stateGalleryEntries(w: TimeWindow, seed = GALLERY_SEED): StateGalleryEntry[] {
  const span = w.toMs - w.fromMs;
  // The plot is about 640 px of the 720 px frame (the label column and gaps): ms per CSS px.
  const pxMs = span / 640;
  const rows = ['api', 'db', 'cache'].map((name, j) => {
    const { ts, vs } = walk(seed, j, 60, 0.12, w, 3);
    // One no-data run on the second row: steps 30 to 37 (T21 §10).
    if (j === 1) for (let k = 30; k < 38; k++) vs[k] = NaN;
    return series(name, ts, vs);
  });
  // A wide range (owner decision 2026-11-30): 480 steps of a fast walk, runs of 1 to a few px, so
  // no glyph fits: clean colour bars, no squashed glyphs.
  const wide = ['api', 'db'].map((name, j) => {
    const { ts, vs } = walk(seed + 7, j, 480, 0.45, w, 3);
    return series(name, ts, vs);
  });
  const cap = Array.from({ length: 500 }, (_, j) => {
    const { ts, vs } = walk(seed + 3, j, 1_440, 0.05, w, 3);
    return series(`target-${String(j).padStart(3, '0')}`, ts, vs);
  });
  const v = (i: number): number => 10 + i;
  return [
    {
      id: 'state-timeline-states',
      spec: spec(t('gallery.states'), health),
      data: { kind: 'series', series: rows, stepMs: span / 60 },
    },
    {
      id: 'state-timeline-categories',
      spec: spec(t('gallery.stateCategories'), categories),
      data: {
        kind: 'series',
        stepMs: span,
        series: [
          segments(
            'all',
            w,
            pxMs,
            [1, 2, 3, 4, 5, 6, 7, 8, 9].map((i) => [v(i), 40] as const),
          ),
          segments('pair', w, pxMs, [
            [v(1), 10],
            [v(4), 10],
            [v(1), 10],
            [v(4), 10],
            [v(7), 40],
          ]),
          segments('narrow', w, pxMs, [
            [v(7), 40],
            [v(1), 4],
            [v(4), 4],
            [v(7), 40],
          ]),
        ],
      },
    },
    {
      id: 'state-timeline-narrow',
      // Wide 'up' runs (ok) between isolated 3 px parts: failing, watch, ok, v1 and v4.
      spec: spec(t('gallery.stateNarrow'), [...health, UP, ...categories]),
      data: {
        kind: 'series',
        stepMs: span,
        series: [
          segments('narrow', w, pxMs, [
            [3, 40],
            [2, 3],
            [3, 40],
            [1, 3],
            [3, 40],
            [0, 3],
            [3, 40],
            [v(1), 3],
            [3, 40],
            [v(4), 3],
            [3, 40],
          ]),
        ],
      },
    },
    {
      id: 'state-timeline-wide',
      spec: spec(t('gallery.stateWide'), health),
      data: { kind: 'series', series: wide, stepMs: span / 480 },
    },
    {
      // Zoomed in: runs that hold their glyph (30 px and more); 8 px runs of changing states that
      // get none; adjacent 8 px `ok` and `up` runs (one state, two texts) that share one centred
      // glyph.
      id: 'state-timeline-zoomed',
      spec: spec(t('gallery.stateZoomed'), [...health, UP]),
      data: {
        kind: 'series',
        stepMs: span,
        series: [
          segments('zoomed', w, pxMs, [
            [0, 60],
            [2, 8],
            [1, 8],
            [2, 8],
            [0, 60],
            [2, 30],
            [3, 8],
            [0, 8],
            [3, 8],
            [1, 60],
            [0, 40],
          ]),
          segments('merged', w, pxMs, [
            [3, 60],
            [0, 8],
            [3, 8],
            [0, 8],
            [3, 8],
            [2, 8],
            [2, 1],
            [1, 60],
          ]),
        ],
      },
    },
    {
      id: 'state-timeline-cap',
      spec: spec(t('gallery.stateCap'), health),
      data: { kind: 'series', series: cap, stepMs: span / 1_440 },
    },
  ];
}
