/** `unit:trace-calls-rows` (T23-042, T23-043): the steps as rows: their order, runs of like ones, callers, and what the colour tells. */
import { describe, expect, it } from 'vitest';
import { broken, deep, job, single, wide } from '../../api/stub/traces/large';
import { readSteps, step, type ReadTrace } from '../../test/traceKit';
import { rowOfStep, shownRows } from '../draw/rows';
import type { MadeStep } from '../../api/stub/traces/build';
import type { TraceRows } from './protocol';

const rowsOf = (r: ReadTrace): TraceRows => {
  if (r.facts.rows === null) throw new Error('no rows');
  return r.facts.rows;
};

/** The same trace with its steps as rows, whatever the rule says. */
function asRows(steps: readonly MadeStep[]): ReadTrace {
  const r = readSteps(steps);
  const m = r.ask({ t: 'split', asked: 'rows', liked: null }).find((x) => x.t === 'facts');
  return m === undefined ? r : { ...r, facts: m.facts };
}

/** The rows in words: two blanks for each level. */
function words(r: ReadTrace, open: readonly number[] = []): string[] {
  const rows = rowsOf(r);
  const name = (i: number): string => r.cols.names[r.cols.name[i] ?? 0] ?? '';
  return [...shownRows(rows, new Set(open)).lines].map((l) => {
    const x = rows.line[l] ?? 0;
    const k = -1 - x;
    const [a = 0, b = 0] = rows.runsAt.subarray(k, k + 2);
    const text = x >= 0 ? name(x) : `${String(b - a)} × ${name(rows.of[a] ?? 0)}`;
    return '  '.repeat(rows.depth[l] ?? 0) + text;
  });
}

describe('the order', () => {
  it('begins with the first step; each stands under its caller, by start', () => {
    const root = step(null, 'root', 0, 100);
    const late = step(root, 'late', 50, 90);
    const early = step(root, 'early', 10, 40);
    const r = readSteps([
      root,
      late,
      step(late, 'in late', 55, 60),
      early,
      step(early, 'in', 11, 30),
    ]);
    expect(words(r)).toEqual(['root', '  early', '    in', '  late', '    in late']);
  });

  it('a page of one process reads from the top down, with runs of like steps folded', () => {
    const r = readSteps(single());
    expect(r.cols.n).toBe(59);
    const all = words(r);
    expect(all.slice(0, 11)).toEqual([
      'GET /basket',
      '  read session',
      '    redis GET session',
      '    check signature',
      '  load basket',
      '    SELECT basket',
      '    SELECT customer',
      '    load lines',
      '      SELECT basket_lines',
      '      18 × SELECT stock',
      '    sign pictures',
    ]);
    // Four are fewer than a run has.
    expect(all.filter((w) => w.trim() === 'sign picture')).toHaveLength(4);
    expect(all).toContain('      12 × render line');
    expect(rowsOf(r).closed).toBe(all.length);
  });

  it('a step whose caller isn’t there stands under nobody', () => {
    const r = asRows(broken());
    const all = words(r);
    expect(all[0]).toBe('GET /cart');
    expect(all).toContain('POST /quote');
    expect(all).toContain('  SELECT prices');
    expect(all).toContain('ring one');
    expect(all).toHaveLength(14);
    // Two beginnings, and no row for what was made up to hold them together.
    const two = asRows([step(null, 'one', 0, 10), step(null, 'two', 20, 30)]);
    expect(two.cols.madeUp).toBe(true);
    expect(words(two)).toEqual(['one', 'two']);
    expect(rowsOf(two).at[0]).toBe(-1);
  });
});

describe('runs', () => {
  it('opened it has its steps below it, each with its own', () => {
    const root = step(null, 'root', 0, 1000);
    const calls = Array.from({ length: 8 }, (_, k) => step(root, 'call', k * 100, k * 100 + 50));
    const inner = step(calls[2] ?? null, 'inner', 210, 220, { status: 2 });
    const r = readSteps([root, ...calls, inner, step(root, 'end', 900, 950)]);
    expect(words(r)).toEqual(['root', '  8 × call', '  end']);
    const open = words(r, [0]);
    expect(open.slice(0, 7)).toEqual([
      'root',
      '  8 × call',
      '    call',
      '    call',
      '    call',
      '      inner',
      '    call',
    ]);
    expect(open.at(-1)).toBe('  end');
    const rows = rowsOf(r);
    const shut = shownRows(rows, new Set());
    const at = r.cols.name.findIndex((x) => r.cols.names[x] === 'inner');
    expect(rowOfStep(rows, shut, at)).toBe(1);
    expect(rowOfStep(rows, shownRows(rows, new Set([0])), at)).toBe(5);
    expect(shut).toMatchObject({ folded: 9, folds: 1 });
    expect(rows.runTook[0]).toBe(400e6);
    expect(rows.runHeld[0]).toBe(400e6);
    // None of the calls failed, only what one of them called.
    expect(rows.runFailed[0]).toBe(0);
  });

  it('seven, or eight with another between, are no run', () => {
    const root = step(null, 'root', 0, 1000);
    const like = (n: number) =>
      Array.from({ length: n }, (_, k) => step(root, 'call', k * 10, k * 10 + 5));
    expect(words(readSteps([root, ...like(7)]))).toHaveLength(8);
    expect(words(readSteps([root, ...like(8), step(root, 'other', 35, 38)]))).toHaveLength(10);
  });

  it('where over 100 would be left below a step like ones are folded wherever they stand', () => {
    const r = readSteps(job());
    expect(r.cols.n).toBeGreaterThan(9_000);
    expect(words(r)).toEqual(
      [
        'import orders',
        '  read file',
        '  420 × write order',
        '  check sums',
        '    840 × SELECT sum',
        '    840 × SELECT entry',
        '  send report',
      ].flatMap((w) => (w === '  420 × write order' ? ['  write orders', `  ${w}`] : [w])),
    );
  });

  it('5,000 steps one inside the other, and 100,000: each has one row', () => {
    const chain = rowsOf(readSteps(deep()));
    expect(chain.closed).toBe(5_000);
    expect(chain.depth.at(-1)).toBe(4_999);
    const r = asRows(wide());
    const rows = rowsOf(r);
    expect(words(r)).toEqual(['reprice catalogue', '  4,000 × reprice batch'.replace(',', '')]);
    const open = shownRows(rows, new Set([0]));
    expect(open.lines).toHaveLength(100_001);
    expect(open.folded).toBe(0);
  });
});

describe('when there are rows, and what their colour tells', () => {
  const services = () => {
    const at = (name: string) => ({ resource: { 'service.name': name } });
    const root = step(null, 'root', 0, 10, { kind: 3, ...at('a') });
    return [root, step(root, 'x', 1, 9, { kind: 2, ...at('b') })];
  };

  it('if nothing splits the trace, or if it was chosen; a lane for each name only if it was', () => {
    expect(readSteps(single()).facts.rows).not.toBeNull();
    const r = readSteps(services());
    expect(r.facts.rows).toBeNull();
    const ask = (asked: 'rows' | null, liked: 'rows' | 'name' | null) => {
      const of = liked === 'name' ? ({ intrinsic: 'name' } as const) : liked;
      const [m] = r.ask({ t: 'split', asked, liked: of });
      return m?.t === 'facts' ? [m.facts.rows !== null, m.facts.by] : null;
    };
    const service = { scope: 'resource', key: 'service.name' };
    expect(ask('rows', null)).toEqual([true, service]);
    expect(ask(null, 'rows')).toEqual([true, service]);
    expect(ask(null, 'name')).toEqual([false, { intrinsic: 'name' }]);
    expect(ask(null, null)).toEqual([false, service]);
  });

  it('the kind of step; where nearly all are of one kind their names; what splits it, if something does', () => {
    const kinds = readSteps(single());
    expect(rowsOf(kinds).tells).toBe('kind');
    const hueOf = (r: ReadTrace, name: string) =>
      rowsOf(r).hueOf[r.cols.name.findIndex((x) => r.cols.names[x] === name)];
    expect(hueOf(kinds, 'SELECT stock')).toBe(hueOf(kinds, 'GET /rates'));
    expect(hueOf(kinds, 'SELECT stock')).not.toBe(hueOf(kinds, 'load lines'));

    const root = step(null, 'root', 0, 1000, { kind: 2 });
    const names = Array.from({ length: 12 }, (_, k) =>
      step(root, `part ${String(k)}`, k * 20, k * 20 + k + 1, { kind: 1 }),
    );
    const own = readSteps([root, ...names]);
    expect(rowsOf(own).tells).toBe('name');
    // Who held longest has a colour of its own, the rest shares one.
    expect(hueOf(own, 'root')).toBe(0);
    expect(hueOf(own, 'part 11')).toBe(1);
    expect(hueOf(own, 'part 0')).toBe(7);
    expect(hueOf(own, 'part 1')).toBe(7);

    expect(rowsOf(asRows(services())).tells).toBe('split');
  });
});
