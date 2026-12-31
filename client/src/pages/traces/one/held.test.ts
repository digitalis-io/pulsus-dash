/**
 * `unit:held` (T23-040, T23-042, T23-045): whether steps were waited for, who held, and what the page says of it, over
 * `wire/fixtures/trace-held`, which the server's rule is held against, too.
 */
import { describe, expect, it } from 'vitest';
import type { MadeStep, MadeTrace } from '../../../api/stub/traces/build';
import { readSteps, step, type ReadTrace } from '../../../test/traceKit';
import { stretchAt } from '../../../traces/draw/find';
import { sceneOf } from '../../../traces/draw/scene';
import { waitedFor } from '../../../traces/read/path';
import { oddities } from './StepTip';
import { findWords, sentenceWords, stepName, workWords } from './words';

interface Case {
  readonly about: string;
  readonly start_ns: string;
  readonly steps: readonly {
    readonly name: string;
    readonly parent: number;
    readonly kind: number;
    readonly start_ms: number;
    /** Null: it still runs. */
    readonly end_ms: number | null;
    readonly lane: string;
    readonly failed?: boolean;
    readonly flags?: number;
    readonly hidden?: number;
  }[];
  readonly expect: {
    /** Null: the first step, which nobody in the trace called. */
    readonly waited: readonly ('yes' | 'no' | 'unsure' | null)[];
    readonly path: readonly (readonly [name: string, from: number, to: number])[];
    /** Null: not known. */
    readonly own: readonly (number | null)[];
    readonly sentence: string;
    readonly findings: readonly string[];
    readonly moments?: readonly { at: number; holder: string | null; words: string }[];
  };
}

const files = import.meta.glob<Case>('../../../../../wire/fixtures/trace-held/*.json', {
  eager: true,
  import: 'default',
});
const [ORPHAN, RING] = [1, 2];
const id = (i: number): string => (i + 1).toString(16).padStart(16, '0');
const ns = (ms: number): number => Math.round(ms * 1e6);

function read(c: Case): { r: ReadTrace; places: readonly number[] } {
  const steps = c.steps.map((s, i): MadeStep => {
    // The writer sets the flags itself, by what is wrong: no such parent, or one below the step.
    const below = c.steps.findIndex((x) => x.parent === i);
    const parent =
      s.flags === ORPHAN
        ? 'f'.repeat(16)
        : s.flags === RING
          ? id(below)
          : s.parent < 0
            ? ''
            : id(s.parent);
    return {
      ...step(null, s.name, 0, 0, { kind: s.kind, status: s.failed === true ? 2 : 0 }),
      id: id(i),
      parent,
      start: ns(s.start_ms),
      end: s.end_ms === null ? null : ns(s.end_ms),
      resource: { place: s.lane },
      ...(s.hidden === undefined ? {} : { hidden: s.hidden }),
    };
  });
  const at = (name: string): number => c.steps.findIndex((s) => s.name === name);
  const more: Partial<MadeTrace> = {
    startNs: c.start_ns,
    // With steps left out the server says who held.
    ...(c.steps.some((s) => (s.hidden ?? 0) > 0)
      ? {
          path: {
            span: c.expect.path.map(([name]) => at(name)),
            from: c.expect.path.map(([, from]) => ns(from)),
            to: c.expect.path.map(([, , to]) => ns(to)),
          },
        }
      : {}),
  };
  const r = readSteps(steps, more);
  r.ask({ t: 'split', asked: { scope: 'resource', key: 'place' }, liked: null });
  const facts = r.said.findLast((m) => m.t === 'facts');
  if (facts?.t !== 'facts') throw new Error('no facts');
  const places = steps.map((s) => {
    const low = Number.parseInt(s.id.slice(8), 16);
    for (let i = 0; i < r.cols.n; i++) if (r.cols.ids[2 * i + 1] === low) return i;
    throw new Error(s.name);
  });
  return { r: { ...r, facts: facts.facts }, places };
}

const cases = Object.entries(files).map(
  ([path, c]) => [/([^/]+)\.json$/.exec(path)?.[1] ?? '', c] as const,
);

describe('unit:held', () => {
  it('has its cases', () => {
    expect(cases).toHaveLength(25);
  });

  it.each(cases)('%s', (_, c) => {
    const { r, places } = read(c);
    const { cols, facts } = r;
    const words = ['yes', 'no', 'unsure'];
    expect(places.map((i) => words[waitedFor(cols, i)])).toEqual(
      c.expect.waited.map((w) => w ?? 'yes'),
    );
    const { path } = facts;
    if (path === null) throw new Error('no path');
    expect(
      Array.from(path.span, (i, k) => [
        cols.madeUp && i === 0 ? '(made up)' : stepName(r, i),
        path.from[k],
        path.to[k],
      ]),
    ).toEqual(c.expect.path.map(([name, from, to]) => [name, ns(from), ns(to)]));
    expect(places.map((i) => facts.own[i])).toEqual(
      c.expect.own.map((x) => (x === null ? Number.NaN : ns(x))),
    );
    expect(sentenceWords(r).text).toBe(c.expect.sentence);
    expect(
      facts.findings.map((f) => {
        const w = findWords(r, f);
        return `${w.strong} · ${w.plain}`;
      }),
    ).toEqual(c.expect.findings);
    const scene = sceneOf(cols, facts, 'dark');
    for (const m of c.expect.moments ?? []) {
      const k = stretchAt(facts, ns(m.at));
      const held = k < 0 ? -1 : (path.span[k] ?? -1);
      expect(held < 0 ? null : stepName(r, held), String(m.at)).toBe(m.holder);
      const { before, text, lanes } = workWords(scene, ns(m.at), held);
      const by = lanes.map(({ name, n }) => (n > 1 ? `${name} ${String(n)}` : name));
      expect([before, text, ...by].filter((x) => x !== '').join(' ')).toBe(m.words);
    }
  });
});

describe('what is said of one step', () => {
  const root = step(null, 'root', 0, 1000, { kind: 2 });
  const call = step(root, 'call', 10, 400, { kind: 3 });
  const poll = step(root, 'poll', 500, 900, { kind: 1 });
  const of = (steps: readonly MadeStep[]) => {
    const r = readSteps(steps);
    return (name: string) =>
      oddities(
        r,
        r.cols.name.findIndex((x) => r.cols.names[x] === name),
      );
  };

  it('its clock differs, it went on after its caller, or nobody can tell: one of them', () => {
    const words = of([
      root,
      call,
      step(call, 'ahead', 30, 410, { kind: 2 }),
      poll,
      step(poll, 'on', 600, 950, { kind: 1 }),
      step(poll, 'who knows', 700, 950, { kind: 2 }),
      step(poll, 'late', 700, 1200, { kind: 1 }),
      step(poll, 'late, who knows', 850, 1200, { kind: 2 }),
    ]);
    expect(words('ahead')).toEqual([
      'Its clock differs: it ends after the call that waited for it',
    ]);
    expect(words('on')).toEqual(['Went on after the step that called it had ended']);
    expect(words('who knows')).toEqual(['It can’t be told whether it was waited for']);
    expect(words('late')).toEqual(['Went on after the answer']);
    expect(words('late, who knows')).toEqual(['It can’t be told whether it was waited for']);
    expect(words('call')).toEqual([]);
  });

  it('what is below a clock that is ahead didn’t go on after the answer', () => {
    const top = step(null, 'top', 0, 120, { kind: 2 });
    const near = step(top, 'near', 10, 110, { kind: 3 });
    const far = step(near, 'far', 45, 140, { kind: 2 });
    const words = of([top, near, far, step(far, 'read', 50, 135, { kind: 3 })]);
    expect(words('read')).toEqual([]);
    expect(words('far')).toEqual(['Its clock differs: it ends after the call that waited for it']);
  });

  it('a job has no answer', () => {
    const job = step(null, 'job', 0, 100, { kind: 1 });
    expect(of([job, step(job, 'on', 50, 200, { kind: 1 })])('on')).toEqual([
      'Went on after the first step had ended',
    ]);
  });
});
