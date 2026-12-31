/** `unit:findings` (T23-045): each finding just in and just out, and the sentence made of them. */
import { describe, expect, it } from 'vitest';
import typical from '../../../../wire/fixtures/trace-lines/typical.ndjson?raw';
import type { MadeStep } from '../../api/stub/traces/build';
import { readSteps, readText, step, type ReadTrace } from '../../test/traceKit';

const FAILED = { status: 2 };
const root = step(null, 'root', 0, 1000);
const read = (steps: readonly MadeStep[]) => readSteps([root, ...steps]);
const kinds = (r: ReadTrace) => r.facts.findings.map((f) => f.t);
const nameOf = (r: ReadTrace, i: number) => r.cols.names[r.cols.name[i] ?? 0];
/** `n` steps of one name, each `each` ms, from `at` on with a gap of `gap` between. */
const row = (n: number, each: number, gap = 1, at = 10) =>
  Array.from({ length: n }, (_, k) =>
    step(root, 'again', at + k * (each + gap), at + k * (each + gap) + each),
  );

describe('unit:findings', () => {
  it('typical: three attempts, 18 in a row, and errors that stopped on the way', () => {
    const r = readText(typical);
    const told = r.facts.findings.map((f) => [f.t, nameOf(r, f.i), 'n' in f ? f.n : 1]);
    expect(told).toEqual([
      ['attempts', 'call fraud /score', 3],
      ['row', 'SELECT stock', 18],
      ['errors', 'wait for connection', 3],
    ]);
    const [attempts, , errors] = r.facts.findings;
    expect(attempts).toMatchObject({
      failed: 3,
      alike: true,
      from: 444e6,
      to: 2496e6,
      ns: 3 * 604e6,
    });
    expect(errors?.t === 'errors' && nameOf(r, errors.stopped ?? -1)).toBe('risk check');
    const { sentence } = r.facts;
    expect(sentence).toMatchObject({ t: 'held', by: { ns: 3 * 589e6, lane: 6 }, also: 0 });
    expect(sentence.t === 'held' && nameOf(r, sentence.by.i)).toBe('wait for connection');
  });

  it.each([
    [2, 0, true],
    [2, 1, true],
    [1, 1, false],
    [2, 2, false],
    [3, 1, true],
  ])('attempts: %i failed, %i did not → %s', (bad, good, is) => {
    const steps = row(bad + good, 5).map((s, k) => (k < bad ? { ...s, ...FAILED } : s));
    expect(kinds(read(steps)).includes('attempts')).toBe(is);
  });

  it('attempts have one name', () => {
    const [a, b] = row(2, 5).map((s) => ({ ...s, ...FAILED }));
    if (a === undefined || b === undefined) throw new Error();
    expect(kinds(read([a, { ...b, name: 'other' }]))).not.toContain('attempts');
  });

  it.each([
    ['8 of them, 5 % in all', row(8, 6.25), true],
    ['7 of them', row(7, 20), false],
    ['8 of them, a little less than 5 %', row(8, 6.2), false],
    ['one end at the next beginning', row(8, 10, 0), true],
    ['two at once', row(8, 10, -1), false],
  ])('in a row: %s', (_, steps, is) => {
    expect(kinds(read(steps)).includes('row')).toBe(is);
  });

  it.each([
    ['six, each over 10 %, that end within 0.4 %', 6, 500, 500.8, true],
    ['five', 5, 500, 500.8, false],
    ['spread over more', 6, 500, 501.1, false],
    ['each 10 %', 6, 899, 899, false],
  ])('waited together: %s', (_, n, from, apart, is) => {
    // They begin one after the other and end `apart - from` ms from each other.
    const steps = Array.from({ length: n }, (__, k) =>
      step(root, 'lock', from + (from > 800 ? 0 : k), 999 - k * (apart - from)),
    );
    expect(kinds(read(steps)).includes('together')).toBe(is);
  });

  it('those who wait for them are not told again', () => {
    const outer = Array.from({ length: 6 }, (_, k) => step(root, 'outer', 100 + k, 900));
    const r = read([...outer, ...outer.map((o, k) => step(o, 'lock', 110 + k, 899))]);
    const together = r.facts.findings.filter((f) => f.t === 'together');
    expect(together.map((f) => [nameOf(r, f.i), f.n])).toEqual([['lock', 6]]);
  });

  it('a chain of steps, each inside the one before, is no waiting together', () => {
    const chain = [root];
    for (let k = 1; k < 12; k++)
      chain.push(step(chain.at(-1) ?? null, 'visit', k / 10, 1000 - k / 10));
    expect(kinds(readSteps(chain))).not.toContain('together');
  });

  it('errors began where no child failed; they stopped at the first that didn’t, or reached the caller', () => {
    const ok = step(root, 'ok', 100, 900);
    const mid = step(ok, 'mid', 110, 890, FAILED);
    const r = read([ok, mid, step(mid, 'deep', 120, 200, FAILED)]);
    const [f] = r.facts.findings;
    if (f?.t !== 'errors') throw new Error(JSON.stringify(f));
    expect([nameOf(r, f.i), f.n, nameOf(r, f.stopped ?? -1)]).toEqual(['deep', 1, 'ok']);
    const top = { ...root, ...FAILED };
    const all = readSteps([top, step(top, 'deep', 1, 2, FAILED)]);
    expect(all.facts.findings[0]).toMatchObject({ t: 'errors', stopped: -1 });
    const lost = readSteps([
      root,
      step(null, 'lost', 1, 2, { ...FAILED, parent: 'ffffffffffffffff' }),
    ]);
    expect(lost.facts.findings).toMatchObject([{ t: 'errors', stopped: null }, { t: 'silent' }]);
  });

  it.each([
    [800, false],
    [799, true],
  ])(
    'nothing recorded: over 20 %% of the request beside the children (they take %i ms)',
    (ms, is) => {
      expect(kinds(read([step(root, 'child', 1, 1 + ms)])).includes('silent')).toBe(is);
    },
  );

  it('a step without children is its own work, not a gap', () => {
    expect(kinds(readSteps([root]))).toEqual([]);
  });

  it('of many alike the longest stands for all', () => {
    const parents = [1, 2, 3].map((k) => step(root, 'batch', k * 100, k * 100 + 99));
    const steps = parents.flatMap((p, j) =>
      Array.from({ length: 8 }, (_, k) =>
        step(p, 'x', (j + 1) * 100 + k * 12, (j + 1) * 100 + k * 12 + 7 + j),
      ),
    );
    const rows = read([...parents, ...steps]).facts.findings.filter((f) => f.t === 'row');
    expect(rows).toMatchObject([{ n: 8, ns: 72e6 }]);
  });
});

describe('the sentence', () => {
  it('names who held 25 % or more', () => {
    const at = (ms: number) => {
      const steps = [
        step(root, 'a', 0, ms),
        ...Array.from({ length: 10 }, (_, k) => {
          const wide = (1000 - ms) / 10;
          return step(root, `b${String(k)}`, ms + k * wide, ms + (k + 1) * wide);
        }),
      ];
      const r = read(steps);
      const { sentence } = r.facts;
      if (sentence.t === 'held') return nameOf(r, sentence.by.i);
      return sentence.t === 'nobody' ? sentence.first.map((h) => nameOf(r, h.i)) : null;
    };
    expect(at(250)).toBe('a');
    expect(at(240)).toEqual(['a', 'b0', 'b1']);
  });

  it('adds nothing that is of another lane', () => {
    const steps = [step(root, 'a', 0, 600), ...row(8, 20, 1, 650)];
    expect(read(steps).facts.sentence).toMatchObject({ t: 'held', also: null });
  });
});
