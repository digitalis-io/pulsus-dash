/** `unit:trace-rows` (T23-042, T23-043): what is under the pointer among the rows, and that only rows in sight are drawn. */
import { beforeAll, describe, expect, it } from 'vitest';
import { broken, deep, job, parallel, single, wide } from '../../api/stub/traces/large';
import { recordingContext } from '../../test/recordingContext';
import { readSteps, step, type ReadTrace } from '../../test/traceKit';
import { MOST_SHAPES } from './paint';
import { paintRows, type RowMarks } from './paintRows';
import { allRows, barBox, rowAt, rowHeight, rowOfStep, shownRows, type ShownRows } from './rows';
import { NAMES_W, namesOf, pxOf, sceneOf, TOP, type Scene } from './scene';

const [W, H] = [1200, 600];
const number = (n: number): string => n.toLocaleString('en-GB');

function asRows(r: ReadTrace): ReadTrace {
  const m = r.ask({ t: 'split', asked: 'rows', liked: null }).find((x) => x.t === 'facts');
  return m === undefined ? r : { ...r, facts: m.facts };
}

function of(r: ReadTrace, open: readonly number[] = []) {
  const { rows } = r.facts;
  if (rows === null) throw new Error('no rows');
  const s = sceneOf(r.cols, r.facts, 'dark');
  return { s, rows, shown: shownRows(rows, new Set(open)), h: rowHeight(rows, H) };
}

function draw(s: Scene, shown: ShownRows, more: Partial<RowMarks> = {}, part = 1) {
  const recorded = recordingContext();
  const texts: string[] = [];
  const g = Object.assign(recorded, {
    roundRect: (x: number, y: number, w: number, h: number) => {
      recorded.rect(x, y, w, h);
    },
    fillText: (text: string) => texts.push(text),
  });
  const rows = s.facts.rows;
  const h = rows === null ? 0 : rowHeight(rows, H);
  const v = {
    from: 0.4 * (1 - part) * s.cols.length,
    to: (0.4 * (1 - part) + part) * s.cols.length,
  };
  const marks = {
    shown,
    at: { top: 0, h },
    over: -1,
    selected: -1,
    cursor: null,
    answered: '',
    count: number,
  };
  const { shapes } = paintRows(g as unknown as CanvasRenderingContext2D, { w: W, h: H }, s, v, {
    ...marks,
    ...more,
  });
  return { shapes, texts, ops: recorded.ops };
}

/** The same scene, whose path can be walked so many times in one drawing: a loop that doesn't end is a failure here. */
function walked(s: Scene, most = 50): Scene {
  let n = 0;
  const { path } = s.facts;
  const facts = Object.defineProperty({ ...s.facts }, 'path', {
    get: () => {
      if (++n > most) throw new Error('the drawing doesn’t end');
      return path;
    },
  });
  return { ...s, facts };
}

let large: ReadTrace;
beforeAll(() => {
  large = readSteps(job());
});

describe('unit:trace-rows', () => {
  it('a row is as high as there is room, and doesn’t change as a run opens', () => {
    const { rows, shown } = of(readSteps(single()));
    expect(rowHeight(rows, 2000)).toBe(30);
    expect(rowHeight(rows, 300)).toBe(24);
    expect(allRows(shown, 24)).toBe(TOP + 14 + rows.closed * 24);
    // The names have more room than those of lanes, but for a phone.
    expect(namesOf({ rows }, W)).toBe(360);
    expect(namesOf({ rows }, 360)).toBe(NAMES_W);
    expect(namesOf({ rows: null }, W)).toBe(NAMES_W);
  });

  it('finds a step by its bar or its name, a run by its name, and in a run its steps', () => {
    const r = readSteps(single());
    const { s, shown, h } = of(r);
    const v = { from: 0, to: r.cols.length };
    const named = (i: number) => r.cols.names[r.cols.name[i] ?? 0];
    const hit = (ms: number | null, row: number, top = 0) => {
      const x = ms === null ? 100 : pxOf(ms * 1e6, v, W, namesOf(r.facts, W));
      return rowAt(s, shown, { top, h }, v, W, x, TOP + row * h - top + h / 2);
    };
    expect(hit(300, 0)).toMatchObject({ i: 0, run: -1, onName: false });
    expect(named(hit(15, 1)?.i ?? -1)).toBe('read session');
    expect(hit(300, 1)?.i).toBe(-1);
    expect(named(hit(null, 1)?.i ?? -1)).toBe('read session');
    // Thin bars have a little around them that is theirs.
    expect(named(hit(26.5, 1)?.i ?? -1)).toBe('read session');
    expect(hit(null, 9)).toMatchObject({ i: -1, run: 0, onName: true });
    const one = hit(75, 9)?.i ?? -1;
    const next = hit(88, 9)?.i ?? -1;
    expect([named(one), named(next)]).toEqual(['SELECT stock', 'SELECT stock']);
    expect(one).not.toBe(next);
    expect(hit(600, 9)?.i).toBe(-1);
    // Scrolled by two rows, and beside all of them.
    expect(hit(null, 9, 2 * h)).toMatchObject({ row: 9 });
    expect(hit(null, 500)).toBeNull();
    expect(rowAt(s, shown, { top: 0, h }, v, W, 10, TOP - 2)).toBeNull();
  });

  it('in a folded run a step below one of its own is found where it held', () => {
    const { s, shown, h } = of(large);
    const { rows } = large.facts;
    const lock = large.cols.name.findIndex((x) => large.cols.names[x] === 'wait for lock');
    const row = rows === null ? -1 : rowOfStep(rows, shown, lock);
    const v = { from: 0, to: large.cols.length };
    const mid = ((large.cols.start[lock] ?? 0) + (large.cols.end[lock] ?? 0)) / 2;
    const x = pxOf(mid, v, W, namesOf(large.facts, W));
    expect(rowAt(s, shown, { top: 0, h }, v, W, x, TOP + row * h + h / 2)?.i).toBe(lock);
  });

  it('draws the rows in sight alone, with at most 4,000 shapes, however many steps there are', () => {
    for (const r of [
      large,
      asRows(readSteps(wide())),
      readSteps(deep()),
      asRows(readSteps(broken())),
    ])
      for (const open of [[], [0], [0, 1]])
        for (const part of [1, 0.3, 0.001]) {
          const { s, shown, h } = of(r, open);
          const most = Math.max(0, allRows(shown, h) - H);
          for (const top of [0, most / 2, most]) {
            const { shapes, texts, ops } = draw(s, shown, { at: { top, h }, selected: 1 }, part);
            expect(shapes).toBeLessThanOrEqual(MOST_SHAPES);
            expect(texts.length).toBeLessThan(4 * Math.ceil(H / h) + 20);
            for (const { op, args } of ops)
              for (const a of args)
                if (typeof a === 'number') expect(a, op).toSatisfy(Number.isFinite);
          }
        }
  });

  it.each([
    [4, 1_000, 40],
    [6, 1_000, 1],
    [6, 1_000, 1e9],
    [25, 800, 2],
  ])('ends with %i full runs of %i in sight, each %i. failed, within 4,000 shapes', (...args) => {
    const r = readSteps(parallel(...args));
    const { s, shown, h } = of(r);
    for (const part of [1, 0.3, 0.01])
      for (const top of [0, 2 * h]) {
        const { shapes, ops } = draw(walked(s), shown, { at: { top, h } }, part);
        expect(shapes).toBeLessThanOrEqual(MOST_SHAPES);
        // As counted by who draws them: with the names, the grounds and the time axis besides.
        const drawn = ops.filter((o) => ['fillRect', 'fill', 'stroke'].includes(o.op)).length;
        expect(drawn).toBeLessThanOrEqual(shapes + 400);
      }
  });

  it('names each row, a run with its number, its failures counted, a deep one with its depth', () => {
    const r = readSteps(single());
    const { s, shown } = of(r);
    const { texts } = draw(s, shown);
    expect(texts).toEqual(expect.arrayContaining(['GET /basket', '640 ms', '18 × SELECT stock']));
    const root = step(null, 'root', 0, 1000);
    const calls = Array.from({ length: 9 }, (_, k) =>
      step(root, 'call', k * 10, k * 10 + 5, k < 3 ? { status: 2 } : {}),
    );
    const failing = of(readSteps([root, ...calls]));
    expect(draw(failing.s, failing.shown).texts).toEqual(
      expect.arrayContaining(['9 × call', '45 ms', '3']),
    );
    const chain = of(readSteps(deep()));
    const at = { top: 1000 * chain.h, h: chain.h };
    expect(draw(chain.s, chain.shown, { at }).texts).toContain('1,000');
  });

  it('what held stands in full colour in its row, and a bar is never too thin to see', () => {
    const root = step(null, 'root', 0, 1000);
    const r = readSteps([root, step(root, 'blink', 500, 500.0001), step(root, 'work', 600, 900)]);
    const { s, shown, h } = of(r);
    const { ops } = draw(s, shown);
    const box = barBox(h);
    const widths = ops
      .filter((o) => o.op === 'fillRect' && o.args[1] === TOP + h + box.y && o.args[3] === box.h)
      .map((o) => o.args[2] as number);
    expect(widths.length).toBeGreaterThan(0);
    for (const w of widths) expect(w).toBeGreaterThanOrEqual(2);
  });

  it('no line between two rows out of sight, and the word at the foot only where no row stands', () => {
    const { s, shown, h } = of(large, [0]);
    const lines = (top: number) =>
      draw(s, shown, { at: { top, h }, answered: 'answered here' }).ops.filter(
        (o) => o.op === 'lineTo',
      ).length;
    // Five orders in, of 420: only theirs, and the marks of the names.
    expect(lines(100 * h)).toBeLessThan(80);
    const r = of(asRows(readSteps(broken())));
    const word = (height: number) =>
      draw(r.s, r.shown, { at: { top: 0, h: height }, answered: 'answered here' }).texts;
    expect(word(24)).toContain('answered here');
    expect(word(60)).not.toContain('answered here');
  });

  it('marks what failed below the steps of a folded run, and one that an earlier step covers', () => {
    const root = step(null, 'root', 0, 1000);
    const calls = Array.from({ length: 12 }, (_, k) => step(root, 'call', k * 50, k * 50 + 40));
    const inside = step(calls[3] ?? null, 'query', 160, 180, { status: 2 });
    const marks = (r: ReadTrace, open: readonly number[] = []) => {
      const { s, shown, h } = of(r, open);
      const box = barBox(h);
      const { ops, texts } = draw(s, shown);
      const at = ops.filter(
        (o) =>
          o.op === 'fillRect' &&
          o.args[1] === TOP + h + box.y &&
          o.args[2] === 2 &&
          o.args[3] === box.h,
      );
      return { at: at.map((o) => o.args[0] as number), texts };
    };
    const r = readSteps([root, ...calls, inside]);
    const folded = marks(r);
    expect(folded.at).toHaveLength(1);
    const names = namesOf(r.facts, W);
    expect(folded.at[0]).toBeCloseTo(pxOf(180e6, { from: 0, to: r.cols.length }, W, names) - 2, -1);
    // No number: none of the twelve failed. Open, it is marked in its own row.
    expect(folded.texts).not.toContain('1');
    expect(marks(r, [0]).at).toHaveLength(0);

    const beside = [
      step(root, 'call', 0, 900),
      step(root, 'call', 10, 300, { status: 2 }),
      ...Array.from({ length: 7 }, (_, k) => step(root, 'call', 20 + k, 500)),
    ];
    const hidden = marks(readSteps([root, ...beside]));
    expect(hidden.at).toHaveLength(1);
    expect(hidden.texts).toContain('1');
  });
});
