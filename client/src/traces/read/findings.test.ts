/** `unit:findings` (T23-045): each finding just in and just out, and the sentence made of them. */
import { describe, expect, it } from 'vitest';
import typical from '../../../../wire/fixtures/trace-lines/typical.ndjson?raw';
import type { MadeStep } from '../../api/stub/traces/build';
import type { Stopped } from './protocol';
import { readSteps, readText, step, type ReadTrace } from '../../test/traceKit';

const FAILED = { status: 2 };
const root = step(null, 'root', 0, 1000);
const read = (steps: readonly MadeStep[]) => readSteps([root, ...steps]);
const kinds = (r: ReadTrace) => r.facts.findings.map((f) => f.t);
/** Where errors stopped, by the step's name, or the word for it. */
const stop = (r: ReadTrace, s: Stopped) => (typeof s === 'string' ? s : nameOf(r, s.at));
const nameOf = (r: ReadTrace, i: number) => r.cols.names[r.cols.name[i] ?? 0];
/** `n` steps of one name, each `each` ms, from `at` on with a gap of `gap` between. */
const row = (n: number, each: number, gap = 1, at = 10) =>
  Array.from({ length: n }, (_, k) =>
    step(root, 'again', at + k * (each + gap), at + k * (each + gap) + each),
  );

const errorsOf = (r: ReadTrace) =>
  r.facts.findings.flatMap((f) =>
    f.t === 'errors' ? [[nameOf(r, f.i), f.n, stop(r, f.stopped)]] : [],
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
    expect(errors?.t === 'errors' && stop(r, errors.stopped)).toBe('risk check');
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

  it('calls at the same time are no attempts, nor calls to several places', () => {
    const calls = (from: number) => [
      step(root, 'POST', 5, 495, FAILED),
      step(root, 'POST', from, from + 490, FAILED),
    ];
    expect(kinds(read(calls(6)))).not.toContain('attempts');
    expect(kinds(read(calls(495)))).toContain('attempts');
    const far = (names: readonly string[]) => {
      const each = calls(495);
      const below = each.map((c, k) =>
        step(c, names[k] ?? '', c.start / 1e6 + 1, (c.end ?? 0) / 1e6 - 1, { kind: 2 }),
      );
      return kinds(read([...each, ...below])).includes('attempts');
    };
    expect(far(['pay', 'pay'])).toBe(true);
    expect(far(['pay', 'ship'])).toBe(false);
  });

  it('70,000 failed calls of one step are read', () => {
    const steps = row(70_000, 0.01, 0);
    const r = read(steps.map((s) => ({ ...s, ...FAILED })));
    expect(r.facts.findings[0]).toMatchObject({ t: 'attempts', n: 70_000 });
  });

  it('steps that still run didn’t end together', () => {
    const steps = Array.from({ length: 6 }, (_, k) => step(root, 'lock', 300 + k, null));
    expect(kinds(read(steps))).not.toContain('together');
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
    expect(errorsOf(r)).toEqual([['deep', 1, 'ok']]);
    const top = { ...root, ...FAILED };
    expect(errorsOf(readSteps([top, step(top, 'deep', 1, 2, FAILED)]))).toEqual([
      ['deep', 1, 'caller'],
    ]);
  });

  it('errors of one lane are told apart by where they stopped, the caller’s first', () => {
    const top = { ...root, ...FAILED };
    const ok = step(top, 'ok', 100, 300);
    const steps = [
      step(ok, 'first', 110, 200, FAILED),
      step(ok, 'first', 210, 290, FAILED),
      step(top, 'needed', 400, 410, FAILED),
    ];
    expect(errorsOf(readSteps([top, ok, ...steps]))).toEqual([
      ['needed', 1, 'caller'],
      ['first', 2, 'ok'],
    ]);
  });

  it('where the parent wasn’t received or a ring was cut nobody knows where an error stopped', () => {
    const lost = step(null, 'lost', 1, 300, { ...FAILED, parent: 'f'.repeat(16) });
    const below = step(lost, 'below', 2, 200, FAILED);
    const other = step(null, 'other', 500, 1000);
    // With one beginning and with two.
    expect(errorsOf(read([lost, below]))).toEqual([['below', 1, 'unknown']]);
    expect(errorsOf(read([lost, below, other]))).toEqual([['below', 1, 'unknown']]);
    const one = step(null, 'one', 10, 40, FAILED);
    const two = step(one, 'two', 15, 35, FAILED);
    const ring = [{ ...one, parent: two.id }, two];
    expect(errorsOf(read(ring))).toEqual([['two', 1, 'unknown']]);
    expect(errorsOf(read([...ring, other]))).toEqual([['two', 1, 'unknown']]);
  });

  it('an error under work that nobody waited for ends there, and its caller has one of its own', () => {
    const call = step(root, 'call', 10, 100, { ...FAILED, kind: 3 });
    const far = step(call, 'far', 20, 900, { ...FAILED, kind: 2 });
    expect(errorsOf(read([call, far]))).toEqual([
      ['call', 1, 'root'],
      ['far', 1, 'unheard'],
    ]);
  });

  it('where steps are left out below a failure it isn’t said to have begun there', () => {
    const walk = step(root, 'walk', 10, 900, { ...FAILED, hidden: 3 });
    const path = { span: [0, 1, 0], from: [0, 10e6, 900e6], to: [10e6, 900e6, 1000e6] };
    const r = readSteps([root, walk], { path });
    expect(kinds(r)).toEqual([]);
    expect(r.facts.own[1]).toBeNaN();
    expect(r.facts.path?.unsure).toEqual(new Float64Array(3));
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

  it('between the two sides of a call nothing is missing', () => {
    const call = step(root, 'call', 0, 1000, { kind: 3 });
    const far = step(call, 'far', 300, 600, { kind: 2 });
    expect(kinds(read([call, far]))).not.toContain('silent');
  });

  it('what went on below a step is recorded, whoever waited for it', () => {
    const quick = step(root, 'quick', 10, 20);
    const long = step(quick, 'long', 15, 990);
    expect(kinds(read([quick, long]))).not.toContain('silent');
  });

  it('a step whose caller wasn’t received may have been called in the gap', () => {
    const call = step(root, 'call', 0, 500);
    const lost = step(null, 'lost', 600, 950, { parent: 'f'.repeat(16) });
    const steps = [call, step(call, 'part', 0, 100)];
    expect(kinds(read([...steps, step(root, 'rest', 500, 1000)]))).toContain('silent');
    const early = { ...lost, start: 150e6, end: 450e6 };
    expect(kinds(read([...steps, step(root, 'rest', 500, 1000), lost]))).toContain('silent');
    expect(kinds(read([...steps, step(root, 'rest', 500, 1000), early]))).not.toContain('silent');
  });

  it('the same between several beginnings', () => {
    const a = step(null, 'job a', 0, 1000);
    const steps = [a, step(a, 'read', 0, 100), step(null, 'job b', 1010, 1020)];
    expect(kinds(readSteps(steps))).toContain('silent');
    const lost = step(null, 'lost', 100, 990, { parent: 'f'.repeat(16) });
    expect(kinds(readSteps([...steps, lost]))).not.toContain('silent');
  });

  it('where steps were left out nothing is said of gaps, and no number of siblings', () => {
    const bad = row(3, 50).map((s) => ({ ...s, ...FAILED }));
    const many = row(8, 50, 1, 400).map((s) => ({ ...s, name: 'more' }));
    expect(kinds(read([...bad, ...many]))).toEqual(['attempts', 'row', 'errors', 'silent']);
    const path = { span: [0], from: [0], to: [1000e6] };
    const some = readSteps([{ ...root, hidden: 2 }, ...bad, ...many], { path });
    expect(kinds(some)).toEqual(['errors']);
    const call = step(root, 'call', 990, 999, { hidden: 1 });
    expect(kinds(readSteps([root, ...bad, ...many, call], { path }))).toEqual([
      'attempts',
      'row',
      'errors',
    ]);
  });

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

  /** The kind of the finding that the sentence goes on with. */
  const also = (r: ReadTrace) => {
    const { sentence, findings } = r.facts;
    if (sentence.t !== 'held') throw new Error(sentence.t);
    return sentence.also === null ? null : findings[sentence.also]?.t;
  };
  const here = { resource: { place: 'here' }, kind: 3 };
  const there = { resource: { place: 'there' }, kind: 2 };
  const two = { ...root, ...here };
  const inTwo = (steps: readonly MadeStep[]) => {
    const r = readSteps([two, ...steps]);
    expect(r.facts.by).toEqual({ scope: 'resource', key: 'place' });
    return r;
  };

  it('a row is told of the one that holds, not of another step in its lane or of one above', () => {
    const call = step(two, 'call', 0, 990, here);
    const big = step(call, 'big', 300, 900, there);
    const small = Array.from({ length: 8 }, (_, k) =>
      step(call, 'small', k * 30, k * 30 + 25, there),
    );
    const r = inTwo([call, ...small, big]);
    expect(kinds(r)).toContain('row');
    expect(also(r)).toBeNull();
    const own = Array.from({ length: 8 }, (_, k) =>
      step(call, 'big', 1 + k * 110, 1 + k * 110 + 105, there),
    );
    expect(also(inTwo([call, ...own]))).toBe('row');
  });

  it('nothing recorded is told only of time that the one named held', () => {
    // `compute` holds 500 ms at the end; `audit` of its lane is beside the path and has a gap.
    const audit = step(two, 'audit', 0, 990, here);
    const inner = step(audit, 'inner', 0, 100, here);
    const compute = step(two, 'compute', 1, 995, here);
    const r = inTwo([audit, inner, compute, step(compute, 'x', 1, 2, there)]);
    const gap = r.facts.findings.find((f) => f.t === 'silent');
    expect(gap === undefined ? null : nameOf(r, gap.i)).toBe('audit');
    expect(also(r)).toBeNull();
    // Two of one name at once: the gap is in the one that didn't hold.
    const steps = [
      step(root, 'work', 0, 700),
      step(root, 'work', 1, 1000),
      step(root, 'other', 0, 1),
    ];
    const [first] = steps;
    const gone = read([...steps, step(first ?? null, 'part', 0, 100)]);
    expect(kinds(gone)).toContain('silent');
    expect(also(gone)).toBeNull();
  });

  it('errors are told of the lane they began in', () => {
    const call = step(two, 'call', 0, 990, { ...here, ...FAILED });
    const big = step(call, 'big', 10, 900, there);
    expect(also(inTwo([call, big]))).toBeNull();
    expect(
      also(
        inTwo([
          { ...call, status: 0 },
          { ...big, ...FAILED },
        ]),
      ),
    ).toBe('errors');
  });

  it('names nobody where over half of the longest’s time is unsure, and counts the time once', () => {
    const at = (ms: number) =>
      read([
        step(root, 'a', 100, 100 + ms, { parent: 'f'.repeat(16) }),
        step(root, 'b', 100, 100 + ms, { parent: 'f'.repeat(16) }),
      ]).facts;
    expect(at(500).sentence).toMatchObject({ t: 'held', by: { ns: 1000e6 } });
    const { sentence, path } = at(501);
    expect(sentence).toMatchObject({ t: 'unsure', ns: 501e6 });
    expect(path?.unsure).toEqual(Float64Array.of(501e6));
  });

  it('names the doubtful step only if it alone covers all of that time', () => {
    const lost = { parent: 'f'.repeat(16) };
    const of = (steps: readonly MadeStep[], more = {}) => {
      const r = readSteps([root, ...steps], more);
      const { sentence } = r.facts;
      if (sentence.t !== 'unsure') throw new Error(sentence.t);
      return [sentence.i === null ? null : nameOf(r, sentence.i), sentence.ns / 1e6];
    };
    const short = Array.from({ length: 90 }, (_, k) =>
      step(null, `q${String(k)}`, 11 * k, 11 * k + 10, lost),
    );
    expect(of(short)).toEqual([null, 900]);
    const long = step(null, 'long', 100, 900, lost);
    expect(of([long])).toEqual(['long', 800]);
    expect(of([long, step(null, 'inside', 200, 300, lost)])).toEqual(['long', 800]);
    expect(of([long, step(null, 'beyond', 850, 950, lost)])).toEqual([null, 850]);
    // Over several stretches of the one that held, with a call between them.
    const call = step(root, 'call', 400, 420);
    expect(of([long, call])).toEqual(['long', 780]);
    // A long one wasn't sent: the server knows of its time, and a short one here isn't it.
    const path = { span: [0], from: [0], to: [1000e6], unsure: [900e6] };
    const tiny = step(null, 'tiny', 10, 20, lost);
    const some = readSteps([{ ...root, hidden: 5 }, tiny], { path });
    expect(some.facts.sentence).toEqual({ t: 'unsure', i: null, ns: 900e6 });
  });

  it('in the lane that many values share errors are told only of the step that is named', () => {
    const at = (k: number) => ({ resource: { pod: `p${String(k)}` }, kind: 2 });
    const top = step(null, 'top', 0, 1000, { kind: 3, resource: { pod: 'top' } });
    const pods = Array.from({ length: 40 }, (_, k) =>
      step(top, 'work', 2 * k, 2 * k + 2, { ...at(k) }),
    );
    // Many pods that hold little share a lane, and together they hold longest.
    const shared = Array.from({ length: 60 }, (_, k) =>
      step(top, 'small', 100 + 15 * k, 115 + 15 * k, at(100 + k)),
    );
    const bad = step(null, 'bad', 701, 702, { ...at(500), ...FAILED });
    const inOne = (name: string) => {
      const steps = [top, ...pods, ...shared, { ...bad, name, parent: top.id }];
      const r = readSteps(steps);
      r.ask({ t: 'split', asked: { scope: 'resource', key: 'pod' }, liked: null });
      const facts = r.said.findLast((m) => m.t === 'facts')?.facts;
      if (facts?.sentence.t !== 'held') throw new Error(facts?.sentence.t);
      expect(facts.lanes[facts.sentence.by.lane]?.more).toBeGreaterThan(1);
      expect(facts.findings.map((f) => f.t)).toContain('errors');
      const { also } = facts.sentence;
      return also === null ? null : facts.findings[also]?.t;
    };
    // The row begins in a pod that has a lane of its own.
    expect(inOne('bad')).toBeNull();
    // It is one of those now, and as it overlaps one they are no row.
    expect(inOne('small')).toBe('errors');
  });
});
