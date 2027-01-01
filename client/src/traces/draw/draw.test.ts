/** `unit:trace-lanes` (T23-042, T23-043): where lanes and steps stand, what is under the pointer, and what is drawn. */
import { beforeAll, describe, expect, it } from 'vitest';
import typical from '../../../../wire/fixtures/trace-lines/typical.ndjson?raw';
import { broken, wide } from '../../api/stub/traces/large';
import { recordingContext } from '../../test/recordingContext';
import { readSteps, readText, step, type ReadTrace } from '../../test/traceKit';
import { atWork, callersOf, eachInSight, stepAt, stretchAt } from './find';
import { MOST_SHAPES, paint, type Marks } from './paint';
import { closest, leastHeight, NAMES_W, pxOf, rowsOf, sceneOf, TOP, trackBox } from './scene';
import { moment, ticks, took } from './took';

const W = 1192 + NAMES_W;
const H = 560;
const at = (r: ReadTrace) => ({ from: 0, to: r.cols.length });
const marks = (r: ReadTrace): Marks => ({
  selected: -1,
  cursor: null,
  silhouettes: [r.silhouette],
  words: [],
  tookWords: () => '',
  answered: '',
});

let small: ReadTrace;
let large: ReadTrace;
beforeAll(() => {
  small = readText(typical);
  large = readSteps(wide());
});

/** The recording context has no rounded boxes: plain ones say the same. */
function canvas() {
  const recorded = recordingContext();
  const roundRect = (x: number, y: number, w: number, h: number): void => {
    recorded.rect(x, y, w, h);
  };
  return {
    recorded,
    ctx: Object.assign(recorded, { roundRect }) as unknown as CanvasRenderingContext2D,
  };
}

const draw = (r: ReadTrace, v = at(r)) => {
  const { ctx } = canvas();
  return paint(ctx, { w: W, h: H }, sceneOf(r.cols, r.facts, 'dark'), v, marks(r));
};

describe('unit:trace-lanes', () => {
  it('gives each lane its least, and more to who held longer', () => {
    const s = sceneOf(small.cols, small.facts, 'dark');
    const { y, h } = rowsOf(s, H);
    expect(y[0]).toBe(TOP);
    expect(Math.min(...h)).toBeGreaterThanOrEqual(30);
    expect(h.indexOf(Math.max(...h))).toBe(s.top);
    expect((y.at(-1) ?? 0) + (h.at(-1) ?? 0)).toBeCloseTo(H - 12);
    expect(rowsOf(s, 10).h.every((x) => x === 30)).toBe(true);
    expect(leastHeight(13)).toBe(TOP + 12 + 13 * 22);
  });

  it('finds the steps in sight as a look at each would', () => {
    const s = sceneOf(large.cols, large.facts, 'dark');
    const v = { from: 50_000e6, to: 50_090e6 };
    s.facts.lanes.forEach((_, l) => {
      const seen: number[] = [];
      eachInSight(s, l, v, (i) => seen.push(i) > 0);
      const { start, end } = large.cols;
      const all = [...large.facts.laneOf.keys()].filter(
        (i) => large.facts.laneOf[i] === l && (start[i] ?? 0) <= v.to && (end[i] ?? 0) >= v.from,
      );
      expect(seen.sort((a, b) => a - b)).toEqual(all);
    });
  });

  it('knows who held at a moment, the chain above it and what else works', () => {
    const s = sceneOf(small.cols, small.facts, 'dark');
    const { path } = small.facts;
    const holder = path?.span[stretchAt(small.facts, 750e6)] ?? -1;
    const names = [...callersOf(s, holder).callers, holder].map(
      (i) => small.cols.names[small.cols.name[i] ?? 0],
    );
    expect(names).toEqual([
      'POST /checkout',
      'POST /checkout',
      'POST /authorize',
      'risk check',
      'call fraud /score',
      'POST /score',
      'load features',
      'wait for connection',
    ]);
    expect(atWork(s, 750e6, holder).n).toBe(0);
    // Prices are looked up beside the stock.
    expect(atWork(s, 115e6, path?.span[stretchAt(small.facts, 115e6)] ?? -1).n).toBe(1);
    // A stretch ends where the next begins; the last one has its end, and outside there is nobody.
    const last = (path?.span.length ?? 0) - 1;
    expect(stretchAt(small.facts, path?.to[3] ?? 0)).toBe(4);
    expect(stretchAt(small.facts, 0)).toBe(0);
    expect(stretchAt(small.facts, 2840e6)).toBe(last);
    expect(stretchAt(small.facts, -1)).toBe(-1);
    expect(stretchAt(small.facts, 2840e6 + 1)).toBe(-1);
  });

  it('says what is under the pointer: the holder in the path, else the step of the track', () => {
    const s = sceneOf(small.cols, small.facts, 'dark');
    const rows = rowsOf(s, H);
    const v = at(small);
    const name = (ns: number, lane: number, dy: number) => {
      const i = stepAt(s, rows, v, W, pxOf(ns, v, W), (rows.y[lane] ?? 0) + dy);
      return i < 0 ? null : small.cols.names[small.cols.name[i] ?? 0];
    };
    expect(name(750e6, 6, 20)).toBe('wait for connection');
    const track = trackBox(s, rows, 6, 0);
    expect(name(750e6, 6, track.y - (rows.y[6] ?? 0) + 2)).toBe('POST /score');
    expect(name(750e6, 0, (rows.h[0] ?? 0) - 6)).toBe('POST /checkout');
    expect(name(750e6, 7, 20)).toBeNull();
    expect(stepAt(s, rows, v, W, 500, H + 50)).toBe(-1);
  });

  it('after the answer finds only steps that are there', () => {
    const root = step(null, 'root', 0, 200, { kind: 2 });
    const r = readSteps([
      root,
      step(root, 'on', 12, 1000, { kind: 1 }),
      step(root, 'mid', 20, 40, { kind: 1, resource: { n: 'x' } }),
    ]);
    const s = sceneOf(r.cols, r.facts, 'dark');
    const rows = rowsOf(s, H);
    const v = at(r);
    const hit = (ns: number, lane: number) =>
      stepAt(s, rows, v, W, pxOf(ns, v, W), (rows.y[lane] ?? 0) + 14);
    const laneOf = (name: string) =>
      r.facts.laneOf[r.cols.name.findIndex((x) => r.cols.names[x] === name)] ?? -1;
    expect(hit(100e6, laneOf('root'))).toBe(0);
    expect(hit(600e6, laneOf('root'))).toBe(-1);
    expect(hit(600e6, laneOf('on'))).toBe(1);
  });

  it('says how long a stretch was, and what is usual only of a whole step', () => {
    const told: (readonly [number, number, number])[] = [];
    const { ctx } = canvas();
    const s = sceneOf(small.cols, small.facts, 'dark');
    const tookWords = (i: number, from: number, to: number) => {
      told.push([i, from, to]);
      return '';
    };
    paint(ctx, { w: 4000, h: 900 }, s, at(small), { ...marks(small), tookWords });
    expect(told).toContainEqual([49, 1139e6, 1728e6]);
  });

  it('draws a small trace step by step, and joins nothing', () => {
    const p = draw(small);
    expect(p).toMatchObject({ drawn: 66, joined: 0, heaped: [] });
    expect(p.shapes).toBeLessThan(200);
  });

  it('draws 100,000 with at most 4,000 shapes, and every step is counted', () => {
    const p = draw(large);
    expect(p.shapes).toBeLessThanOrEqual(MOST_SHAPES);
    const heaped = p.heaped.reduce((n, l) => n + (large.facts.lanes[l]?.steps ?? 0), 0);
    expect(p.drawn + heaped).toBe(100_000);
    for (const part of [0.3, 0.01, 0.001, 1e-5]) {
      const to = large.cols.length * (0.4 + part);
      expect(draw(large, { from: large.cols.length * 0.4, to }).shapes).toBeLessThanOrEqual(
        MOST_SHAPES,
      );
    }
  });

  it('draws every fault, and a trace of one step without a length', () => {
    expect(draw(readSteps(broken())).drawn).toBe(14);
    const { ctx, recorded } = canvas();
    const r = readSteps([{ id: '1'.padStart(16, '0'), parent: '', name: 'x', start: 0, end: 0 }]);
    paint(ctx, { w: W, h: H }, sceneOf(r.cols, r.facts, 'light'), at(r), marks(r));
    expect(recorded.ops.length).toBeGreaterThan(5);
    for (const { op, args } of recorded.ops)
      for (const a of args) if (typeof a === 'number') expect(a, op).toSatisfy(Number.isFinite);
  });

  it('takes the closest silhouette that holds all in sight', () => {
    const of = (from: number, to: number) => ({ ...large.silhouette, from, to });
    const list = [of(0, 100), of(20, 60), of(30, 40)];
    expect(closest(list, { from: 32, to: 38 }, 100)).toBe(list[2]);
    expect(closest(list, { from: 25, to: 38 }, 100)).toBe(list[1]);
    expect(closest(list, { from: -5, to: 50 }, 100)).toBe(list[0]);
    expect(closest([], { from: 0, to: 1 }, 100)).toBeNull();
    // A view may end a rounding past the trace.
    const end = [of(0, 100), of(80, 100)];
    expect(closest(end, { from: 90, to: 100.000001 }, 100)).toBe(end[1]);
  });
});

describe('unit:trace-took', () => {
  it.each([
    [0, '0'],
    [999, '999 ns'],
    [1_000, '1.0 µs'],
    [42_000, '42 µs'],
    [999_600, '1.0 ms'],
    [9_960_000, '10 ms'],
    [589e6, '589 ms'],
    [999.6e6, '1.00 s'],
    [2840e6, '2.84 s'],
    [43.3e9, '43.3 s'],
    [101e9, '1 min 41 s'],
    [119.7e9, '2 min'],
    [7260e9, '2 h 1 min'],
    [90 * 3600e9, '3 d 18 h'],
  ])('%d ns is %s', (ns, text) => {
    expect(took(ns)).toBe(text);
  });

  it('tells two moments of an axis apart, however close', () => {
    for (const [from, to] of [
      [0, 2840e6],
      [749e6, 749.5e6],
      [1000e9, 1000.0001e9],
      [0, 400],
      [0, 90 * 86_400e9],
      [3600e9, 9000e9],
    ] as const) {
      const { at: list, step } = ticks(from, to, 9);
      expect(list.length).toBeGreaterThan(2);
      expect(list.length).toBeLessThanOrEqual(11);
      const texts = list.map((ns) => moment(ns, step));
      expect(new Set(texts).size, texts.join(', ')).toBe(texts.length);
    }
    for (const by of [10e9, 60e9, 600e9]) {
      const texts = Array.from({ length: 9 }, (_, k) => moment(3900e9 + k * by, by));
      expect(new Set(texts).size, texts.join(', ')).toBe(9);
    }
    expect(moment(3910e9, 10e9)).toBe('1 h 5 min 10 s');
    expect(moment(3900e9, 60e9)).toBe('1 h 5 min');
    expect(moment(26 * 3600e9, 3600e9)).toBe('1 d 2 h');
    expect(moment(500e6, 500e6)).toBe('500 ms');
    expect(moment(1500e6, 500e6)).toBe('1.50 s');
  });
});
