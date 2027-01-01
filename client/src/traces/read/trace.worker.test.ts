/**
 * `unit:trace-read` (T04-020, T23-040 to T23-043, SRF-086): the lines of a trace into columns, whatever way they are cut;
 * what is missing, broken or cut off; lanes and levels; what the worker answers.
 */
import { describe, expect, it } from 'vitest';
import other from '../../../../wire/fixtures/trace-lines/other.ndjson?raw';
import plain from '../../../../wire/fixtures/trace-lines/plain.ndjson?raw';
import typical from '../../../../wire/fixtures/trace-lines/typical.ndjson?raw';
import { textOf, type MadeStep } from '../../api/stub/traces/build';
import { broken, deep, wide } from '../../api/stub/traces/large';
import {
  chunksOf,
  linesOfSteps,
  pathWords,
  reading,
  readSteps,
  readText,
  step,
} from '../../test/traceKit';
import type { TraceLine } from '../../api/traces';
import { APP_WORKERS } from '../../workers/urls';
import { idOf, stepOf } from './columns';
import { OwnValues, type Attr } from './values';
import { FLAG, LANES, LEVELS, SLICES } from './protocol';

const kinds = (said: readonly { t: string }[]) => said.map((m) => m.t);
const sum = (of: Iterable<number>) => [...of].reduce((a, b) => a + b, 0);

describe('unit:trace-read', () => {
  it('is on the list of the application workers', () => {
    expect(APP_WORKERS.trace).toContain('trace.worker');
  });

  it('reads the same in one piece and cut anywhere', () => {
    const whole = readText(typical);
    const cut = readText(typical, 97);
    expect(cut.cols).toEqual(whole.cols);
    expect(cut.facts).toEqual(whole.facts);
    expect(whole.cols).toMatchObject({
      n: 66,
      total: 66,
      madeUp: false,
      cut: null,
      length: 2840e6,
    });
    expect(idOf(whole.cols, 1)).toBe('841aad943484148f');
    expect(stepOf(whole.cols, '841aad943484148f')).toBe(1);
    expect(stepOf(whole.cols, '0000000000000000')).toBe(-1);
  });

  it('can be drawn from the last line of the tree on, before the attributes come', () => {
    const lines = typical.trim().split('\n');
    const { said, take } = reading();
    for (const bytes of chunksOf(`${lines.slice(0, 4).join('\n')}\n`)) take({ t: 'chunk', bytes });
    expect(kinds(said)).toEqual(['trace', 'facts', 'silhouette']);
    take({ t: 'span', i: 5 });
    expect(said.at(-1)).toEqual({ t: 'span', i: 5, detail: 'loading' });
    for (const bytes of chunksOf(lines.slice(4).join('\n'))) take({ t: 'chunk', bytes });
    take({ t: 'done' });
    expect(kinds(said).at(-1)).toBe('end');
    take({ t: 'span', i: 44 });
    expect(said.at(-1)).toMatchObject({
      t: 'span',
      detail: {
        attrs: [
          ['pool', 'features'],
          ['pool.size', '40'],
          ['pool.waiting', '212'],
        ],
        message: 'connection pool exhausted, 40 of 40 in use',
        events: [
          { at: 456e6, name: 'pool is full', attrs: [['waiting', '212']] },
          { at: 1044e6, name: 'exception' },
        ],
      },
    });
  });

  it('a body without its end is no whole trace, and what came is drawn', () => {
    const lines = typical.trim().split('\n');
    const { said, take } = reading();
    for (const bytes of chunksOf(`${lines.slice(0, -1).join('\n')}\n`)) take({ t: 'chunk', bytes });
    take({ t: 'done' });
    expect(kinds(said)).toEqual(['trace', 'facts', 'silhouette', 'error']);
    expect(said.at(-1)).toMatchObject({ why: 'short' });
  });

  it('when no more comes a step that isn’t here won’t be, and one that is can be had', () => {
    const lines = linesOfSteps(wide(3000));
    const { said, take } = reading();
    const upTo = lines.findIndex((l) => l.t === 'detail') + 1;
    for (const bytes of chunksOf(textOf(lines.slice(0, upTo)))) take({ t: 'chunk', bytes });
    const ask = (i: number) => {
      take({ t: 'span', i });
      const m = said.at(-1);
      return m?.t === 'span' ? m.detail : null;
    };
    expect(ask(2500)).toBe('loading');
    take({ t: 'over' });
    expect(ask(2500)).toBe('dropped');
    expect(ask(3)).toMatchObject({ message: '' });
  });

  it('hands on what the server says after it had begun, once', () => {
    const { said, take } = reading();
    const error = { t: 'error', error: { code: 'timeout', message: 'the source took too long' } };
    for (const bytes of chunksOf(`${typical.split('\n')[0] ?? ''}\n${JSON.stringify(error)}\n`))
      take({ t: 'chunk', bytes });
    take({ t: 'done' });
    expect(said).toEqual([{ t: 'error', why: 'server', message: 'the source took too long' }]);
  });

  it('a line that was broken off before the server’s word isn’t what is wrong', () => {
    const lines = typical.trim().split('\n');
    const error = JSON.stringify({
      t: 'error',
      error: { code: 'timeout', message: 'out of time' },
    });
    const upTo = (n: number) =>
      `${lines.slice(0, n).join('\n')}\n${(lines[n] ?? '').slice(0, 40)}\n`;
    const read = (text: string, size?: number) => {
      const { said, take } = reading();
      for (const bytes of chunksOf(text, size)) take({ t: 'chunk', bytes });
      take({ t: 'done' });
      return said.filter((m) => m.t === 'error');
    };
    const refused = [{ t: 'error', why: 'server', message: 'out of time' }];
    expect(read(`${upTo(4)}${error}\n`)).toEqual(refused);
    expect(read(`${upTo(1)}${error}`, 7)).toEqual(refused);
    expect(read(`${upTo(4)}${lines[5] ?? ''}\n`)).toMatchObject([{ why: 'broken' }]);
    expect(read(upTo(4))).toMatchObject([{ why: 'broken' }]);
  });

  it.each([
    ['no JSON', '{"t":"head"\n'],
    ['no head first', typical.split('\n').slice(1).join('\n')],
    ['a child before its parent', typical.replace('"parent":[-1,0,', '"parent":[-1,7,')],
    [
      'a missing line of steps',
      typical.replace('"spans":66', '"spans":67').replace('"total":66', '"total":67'),
    ],
  ])('says that it is broken: %s', (_, text) => {
    const { said, take } = reading();
    for (const bytes of chunksOf(text)) take({ t: 'chunk', bytes });
    take({ t: 'done' });
    expect(said.at(-1)).toMatchObject({ t: 'error', why: 'broken' });
    expect(kinds(said).filter((t) => t === 'error')).toHaveLength(1);
  });

  it('a trace that was cut off names nobody', () => {
    const { cols, facts } = readSteps(wide(2000), { cut: { why: 'bytes', total: 187_000 } });
    expect(cols).toMatchObject({ cut: 'bytes', total: 187_000 });
    expect(facts.path).toBeNull();
    expect(facts.sentence).toEqual({ t: 'cut' });
    expect(facts.findings).toEqual([]);
    expect(sum(facts.held)).toBe(0);
  });

  it('with steps left out the path is the server’s', () => {
    const root = step(null, 'root', 0, 100);
    const lines = linesOfSteps([root, step(root, 'child', 10, 90)]);
    const text = textOf(
      lines.flatMap((l): TraceLine[] =>
        l.t === 'head'
          ? [{ ...l, total: 143_210 }]
          : l.t === 'tree'
            ? [
                l,
                {
                  t: 'path' as const,
                  span: [0, 1],
                  from: [0, 40e6],
                  to: [40e6, 100e6],
                  unsure: [0, 0],
                },
              ]
            : [l],
      ),
    );
    const r = readText(text);
    expect(pathWords(r)).toEqual(['root 0-40', 'child 40-100']);
    expect(r.facts.held[1]).toBe(60e6);
    expect(r.cols.total).toBe(143_210);
  });

  it('with steps left out, between several beginnings nobody holds', () => {
    const steps = [step(null, 'a', 0, 40), step(null, 'b', 60, 100, { hidden: 9 })];
    const path = {
      span: [0, -1, 1],
      from: [0, 40e6, 60e6],
      to: [40e6, 60e6, 100e6],
      unsure: [0, 15e6, 0],
    };
    const r = readSteps(steps, { path });
    expect(pathWords(r)).toEqual(['a 0-40', ' 40-60', 'b 60-100']);
    expect(r.facts.path?.unsure).toEqual(Float64Array.of(0, 15e6, 0));
    // One of the two beginnings was left out: the path tells that there are several.
    const one = readSteps([{ ...(steps[0] as MadeStep), hidden: 10 }], {
      path: { ...path, span: [0, -1, -1] },
    });
    expect(one.cols.madeUp).toBe(true);
    expect(one.cols.length).toBe(100e6);
  });

  it('reads one of a single step, of none, and of no length', () => {
    const one = readSteps([step(null, 'only', 0, 3)]);
    expect(pathWords(one)).toEqual(['only 0-3']);
    const flat = readSteps([step(null, 'flat', 0, 0)]);
    expect(flat.cols.length).toBe(1);
    expect(flat.facts.lanes).toHaveLength(1);
    expect(readSteps([]).cols.n).toBe(0);
  });

  it('broken: each fault as T23-040 says', () => {
    const r = readSteps(broken());
    const { cols, facts } = r;
    const at = (name: string) => cols.name.findIndex((x) => cols.names[x] === name);
    const flag = (name: string) => cols.flags[at(name)] ?? 0;
    expect(cols.madeUp).toBe(false);
    expect(flag('POST /quote') & FLAG.orphan).toBeTruthy();
    expect(cols.parent[at('POST /quote')]).toBe(0);
    expect(flag('ring one') & FLAG.ring).toBeTruthy();
    expect(flag('hydrate items again') & FLAG.twice).toBeTruthy();
    expect(flag('GET /stock') & FLAG.clock).toBeTruthy();
    expect(flag('warm cache') & FLAG.running).toBeTruthy();
    // It went on after the answer.
    expect(facts.answeredAt).toBe(500e6);
    expect(cols.length).toBe(760e6);
    const words = pathWords(r).join('\n');
    // What runs on after the answer was waited for by nobody.
    for (const name of ['POST /quote', 'SELECT prices', 'ring one', 'ring two', 'warm cache'])
      expect(words).not.toContain(name);
    expect(sum(facts.held)).toBeCloseTo(500e6);
  });

  it('what stands before the first step is put behind it, with its attributes', () => {
    const lost = step(null, 'lost', 20, 30, { parent: 'ffffffffffffffff', attrs: { n: 'lost' } });
    const inner = step(lost, 'inner', 22, 28, { attrs: { n: 'inner' } });
    const root = step(null, 'root', 0, 100, { attrs: { n: 'root' } });
    const child = step(root, 'child', 40, 60, { attrs: { n: 'child' } });
    const late = step(null, 'late', 70, 80, { parent: 'ffffffffffffffff', attrs: { n: 'late' } });
    const r = readSteps([lost, inner, root, child, late]);
    const name = (i: number) => r.cols.names[r.cols.name[i] ?? 0];
    expect([0, 1, 2, 3, 4].map(name)).toEqual(['root', 'child', 'lost', 'inner', 'late']);
    expect([...r.cols.parent]).toEqual([-1, 0, 0, 2, 0]);
    expect(pathWords(r)).toEqual(['root 0-40', 'child 40-60', 'root 60-100']);
    for (let i = 0; i < 5; i++) {
      expect(r.ask({ t: 'span', i })).toMatchObject([{ detail: { attrs: [['n', name(i)]] } }]);
      expect(r.cols.names[r.cols.name[stepOf(r.cols, idOf(r.cols, i))] ?? 0]).toBe(name(i));
    }
    r.ask({ t: 'split', asked: { scope: 'span', key: 'n' }, liked: null });
    const facts = r.said.findLast((m) => m.t === 'facts')?.facts;
    expect(facts?.lanes.map((l) => l.value)).toEqual(['root', 'lost', 'inner', 'child', 'late']);
  });

  it('several beginnings get one first step, and what lies between is nobody’s', () => {
    const [a, b] = [step(null, 'a', 0, 40), step(null, 'b', 60, 100)];
    const r = readSteps([a, b, step(b, 'c', 70, 80)]);
    expect(r.cols).toMatchObject({ madeUp: true, n: 4, total: 3, length: 100e6 });
    expect(pathWords(r)).toEqual(['a 0-40', ' 40-60', 'b 60-70', 'c 70-80', 'b 80-100']);
    expect(r.facts.sentence).toMatchObject({ t: 'held', by: { ns: 40e6 } });
    expect(r.ask({ t: 'span', i: 0 })).toMatchObject([{ detail: { attrs: [] } }]);
    expect(stepOf(r.cols, a.id)).toBe(1);
  });

  it('only steps whose parent is missing: one is the path, of several nobody knows who called them', () => {
    const lost = { parent: 'ffffffffffffffff' };
    const one = readSteps([step(null, 'a', 0, 40, lost)]);
    expect(one.cols.madeUp).toBe(false);
    expect(pathWords(one)).toEqual(['a 0-40']);
    const two = readSteps([step(null, 'a', 0, 40, lost), step(null, 'b', 30, 100, lost)]);
    expect(two.cols.madeUp).toBe(true);
    expect(pathWords(two)).toEqual([' 0-100']);
    expect(two.facts.path?.unsure).toEqual(Float64Array.of(100e6));
  });

  it('a chain of 5,000 has a path', () => {
    const { facts } = readSteps(deep());
    expect(facts.path?.span).toHaveLength(9_999);
    expect(facts.lanes).toMatchObject([{ levels: LEVELS + 1, beyond: 5_000 - LEVELS }]);
  });
});

describe('lanes', () => {
  it('stand in the order in which they first work, with what each held', () => {
    const { facts } = readText(typical);
    expect(facts.by).toEqual({ scope: 'resource', key: 'service.name' });
    expect(facts.lanes.map((l) => [l.value, Math.round(l.held / 1e6), l.steps])).toEqual([
      ['made-up-edge', 42, 3],
      ['made-up-checkout', 66, 3],
      ['made-up-cart', 52, 5],
      ['made-up-pricing', 0, 6],
      ['made-up-inventory', 302, 21],
      ['made-up-payments', 465, 10],
      ['made-up-fraud', 1797, 12],
      ['made-up-orders', 116, 6],
    ]);
  });

  it('no two steps of a level at once, but on the last', () => {
    const { cols, facts } = readText(typical);
    const ends = new Map<string, number>();
    facts.lanes.forEach((_, l) => {
      for (const i of facts.order.subarray(facts.lanesAt[l], facts.lanesAt[l + 1])) {
        expect(facts.laneOf[i]).toBe(l);
        const key = `${String(l)} ${String(facts.levelOf[i])}`;
        expect(cols.start[i]).toBeGreaterThanOrEqual(ends.get(key) ?? 0);
        ends.set(key, cols.end[i] ?? 0);
      }
    });
  });

  it('of more than 24 values those that held longest have their own, the rest share one', () => {
    const root = step(null, 'root', 0, 1000);
    const steps = Array.from({ length: 30 }, (_, k) =>
      step(root, `s${String(k)}`, k * 30, k * 30 + 1 + (k % 29)),
    );
    const { facts } = readSteps([root, ...steps]);
    expect(facts.lanes).toHaveLength(LANES);
    expect(facts.lanes.at(-1)).toMatchObject({ value: null, more: 8, steps: 8 });
    expect(facts.lanes[0]?.value).toBe('root');
    expect(sum(facts.lanes.map((l) => l.steps))).toBe(31);
    expect(facts.lanes.map((l) => l.value)).not.toContain('s0');
  });

  it('steps without the attribute have a lane of their own', () => {
    const root = step(null, 'root', 0, 10, { kind: 3, attrs: { hall: 'a' } });
    const r = readSteps([
      root,
      step(root, 'x', 1, 2),
      step(root, 'y', 3, 4, { attrs: { hall: 'b' } }),
    ]);
    r.ask({ t: 'split', asked: { scope: 'span', key: 'hall' }, liked: null });
    const { facts } = r.said.findLast((m) => m.t === 'facts') ?? r;
    expect(facts.lanes.map((l) => l.value)).toEqual(['a', null, 'b']);
  });
});

describe('silhouette', () => {
  it('of 100,000 at once reads 100,000', () => {
    const root = step(null, 'root', 0, 100, { resource: { hall: 'a' } });
    const at = { resource: { hall: 'b' }, kind: 2 };
    const steps = Array.from({ length: 99_999 }, () => step(root, 'x', 20, 60, at));
    const { silhouette: s, facts } = readSteps([{ ...root, kind: 3 }, ...steps]);
    const lane = facts.lanes.findIndex((l) => l.value === 'b');
    expect(s.work[lane * SLICES + SLICES / 2]).toBe(99_999);
    expect(s.work[lane * SLICES + 10]).toBe(0);
  });

  it('tells who works from who waits, and is made for any part', () => {
    const r = readSteps(wide(20_000));
    const [part] = r.ask({ t: 'silhouette', from: 1000e6, to: 1100e6 });
    if (part?.t !== 'silhouette') throw new Error('no silhouette');
    expect(part.of).toMatchObject({ from: 1000e6, to: 1100e6 });
    const lane = r.facts.lanes.findIndex((l) => l.value === 'made-up-worker');
    // 16 batches side by side wait all the time; each calls one after the other.
    expect(
      Math.max(...part.of.wait.subarray(lane * SLICES, (lane + 1) * SLICES)),
    ).toBeGreaterThanOrEqual(16);
    expect(Math.max(...part.of.work)).toBeLessThanOrEqual(17);
  });
});

describe('own attributes', () => {
  it('3,000 keys on 100,000 steps take little room, and one that is on nearly all still splits', () => {
    const n = 100_000;
    const before = process.memoryUsage().arrayBuffers;
    const own = new OwnValues(n);
    let most = 0;
    for (let i = 0; i < n; i++) {
      const attrs: Attr[] = [[0, 's', i % 3]];
      // Each step has two keys that hardly another one has; the first 9,000 steps bring all of them.
      if (i < 9_000) attrs.push([1 + (i % 3_000), 's', 5], [1 + ((i * 7) % 3_000), 's', 6]);
      if (i % 20 !== 0) attrs.push([4_000, 's', i % 2]);
      own.add(i, attrs);
      if (i % 1_000 === 0) most = Math.max(most, process.memoryUsage().arrayBuffers - before);
    }
    expect(most).toBeLessThan(5e6);
    const kept = [...own.known()];
    expect(kept.map((k) => [k.key, k.steps, k.texts])).toEqual([
      [0, n, [0, 1, 2]],
      [4_000, 95_000, [1, 0]],
    ]);
    expect([...(kept[1]?.of.subarray(0, 4) ?? [])]).toEqual([255, 0, 1, 0]);
  });
});

describe('split', () => {
  const by = (r: { facts: { by: unknown } }) => r.facts.by;

  it('is what the traces have, whatever its name', () => {
    expect(by(readText(other))).toEqual({ scope: 'resource', key: 'hall' });
    expect(by(readText(plain))).toEqual({ intrinsic: 'name' });
  });

  it('what was asked for wins, what was liked with two values, else the rule', () => {
    const r = readText(typical);
    const ask = (asked: string | null, liked: string | null) => {
      const of = (key: string | null) =>
        key === null ? null : ({ scope: 'resource', key } as const);
      const [m] = r.ask({ t: 'split', asked: of(asked), liked: of(liked) });
      return m?.t === 'facts' ? m.facts.by : null;
    };
    expect(ask('cloud.region', 'k8s.pod.name')).toEqual({ scope: 'resource', key: 'cloud.region' });
    expect(ask(null, 'k8s.pod.name')).toEqual({ scope: 'resource', key: 'k8s.pod.name' });
    expect(ask(null, 'cloud.region')).toEqual({ scope: 'resource', key: 'service.name' });
    expect(ask('nobody.has.it', null)).toEqual({ scope: 'resource', key: 'service.name' });
  });

  it('an attribute of the steps comes in with the last line', () => {
    const root = step(null, 'root', 0, 10, { kind: 3, attrs: { hall: 'a' } });
    const steps = [root, step(root, 'x', 1, 9, { kind: 2, attrs: { hall: 'b' } })];
    const r = readText(textOf(linesOfSteps(steps)), 50);
    const all = r.said.filter((m) => m.t === 'facts').map((m) => m.facts.by);
    expect(all).toEqual([{ intrinsic: 'name' }, { scope: 'span', key: 'hall' }]);
  });
});
