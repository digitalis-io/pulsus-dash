/**
 * What the stub's requests answer to a query: its conditions over the steps of the two fixtures that they are drawn after,
 * so that what is listed, counted and opened is the same. What is written by hand it takes for true.
 */
import { durationNs, KINDS, STATUSES, type Value } from '../../../traces/query/value';
import type { Field } from '../../../traces/query/field';
import { readQuery, type Condition } from '../../../traces/query/read';
import type { TraceAttribute, TraceValue } from '../../traces';
import { stepsIn, type FixtureStep } from './lines';
import { DREW, isSame, MS, REGION, text, type Made } from './made';

/** A step of a request. */
export interface Step {
  readonly ns: number;
  readonly failed: boolean;
  readonly of: FixtureStep;
}

type Judge = (s: Step, r: Made) => boolean;

const scaleOf = (r: Made): number => r.ns / ((r.slow ? DREW.slow : DREW.quick) * MS);

/** The value of an attribute as `r` has it. */
export function valueIn(s: Step, r: Made, f: Field): TraceValue | null {
  if (!('intrinsic' in f)) {
    const own = s.of.attrs.find(
      (a) => a.key === f.key && (f.scope === 'any' || a.scope === f.scope),
    );
    if (own === undefined) return null;
    return f.key === REGION.key ? text(r.region) : own.value;
  }
  switch (f.intrinsic) {
    case 'name':
      return text(s.of.name);
    case 'kind':
      return { type: 'keyword', value: KINDS[[5, 4, 0, 1, 2, 3][s.of.kind] ?? 5] ?? '' };
    case 'status':
      return { type: 'keyword', value: STATUSES[s.failed ? 0 : 2] ?? '' };
    default:
      return null;
  }
}

function sizeOf(s: Step, r: Made, f: Field): number | null {
  if ('intrinsic' in f)
    return f.intrinsic === 'duration' ? s.ns : f.intrinsic === 'trace:duration' ? r.ns : null;
  const v = valueIn(s, r, f);
  return v === null || v.type === 'string' ? null : Number(v.value);
}
const boundOf = (v: Value): number =>
  v.type === 'duration' ? Number(durationNs(v.value) ?? 0n) : Number(v.value);

function judgeOf(c: Condition): Judge {
  switch (c.kind) {
    case 'first':
      return (s) => s.of.first;
    case 'is':
      return (s, r) => {
        const v = valueIn(s, r, c.field);
        const is = c.values.some((x) =>
          x === null || v === null ? x === v : x.type === v.type && x.value === v.value,
        );
        return c.not ? !is && (v !== null || c.values[0] === null) : is;
      };
    case 'contains':
    case 'matches': {
      const test =
        c.kind === 'contains'
          ? (x: string) => x.includes(c.text)
          : (x: string) => new RegExp(`^(?:${c.pattern})$`, 's').test(x);
      return (s, r) => {
        const v = valueIn(s, r, c.field);
        return v?.type === 'string' && test(v.value) !== c.not;
      };
    }
    case 'range':
      return (s, r) => {
        const n = sizeOf(s, r, c.field);
        if (n === null) return false;
        const [min, max] = [c.min, c.max];
        if (
          min !== undefined &&
          !(n > boundOf(min.value) || (min.closed && n === boundOf(min.value)))
        )
          return false;
        return (
          max === undefined || n < boundOf(max.value) || (max.closed && n === boundOf(max.value))
        );
      };
  }
}

/** Whether each request has a value of its own for it. */
const isOwn = (f: Field): boolean =>
  'intrinsic' in f
    ? ['duration', 'trace:duration', 'status'].includes(f.intrinsic)
    : f.key === REGION.key;

/** Gives the steps of a request that the query finds; none when one of its `{ … }` finds nothing. */
export function finder(query: string): (r: Made) => readonly Step[] {
  const { steps } = readQuery(query);
  const any = { sec: 0, slow: false, failed: false, ns: 0, region: '' };
  // What is the same for all requests of a kind is asked once.
  const sets = (steps.length === 0 ? [{ items: [] }] : steps).map(({ items }) => {
    const all = items.flatMap((i) => (i.kind === 'condition' ? [i.condition] : []));
    const own = all.filter((c) => c.kind !== 'first' && isOwn(c.field)).map(judgeOf);
    const same = all.filter((c) => c.kind === 'first' || !isOwn(c.field)).map(judgeOf);
    const [quick, slow] = [false, true].map((kind) =>
      stepsIn(kind).filter((of) => same.every((j) => j({ of, ns: 0, failed: false }, any))),
    );
    return { own, quick: quick ?? [], slow: slow ?? [] };
  });
  return (r) => {
    const scale = scaleOf(r);
    const stepOf = (of: FixtureStep): Step => ({
      of,
      ns: Math.round(of.ns * scale),
      failed: of.failed || (of.first && r.failed),
    });
    const found = sets.map(({ own, quick, slow }) => {
      const some = (r.slow ? slow : quick).map(stepOf);
      return own.length === 0 ? some : some.filter((s) => own.every((j) => j(s, r)));
    });
    if (found.some((f) => f.length === 0)) return [];
    const [only = [], ...more] = found;
    if (more.length === 0) return only;
    return [...new Map(found.flat().map((s) => [s.of, s])).values()];
  };
}

/** Gives the values of `by` that a step has, with a key; the same for all steps of a kind unless each request has its own. */
export function valuesBy(by: readonly TraceAttribute[]) {
  const known = new Map<FixtureStep, { key: string; values: (TraceValue | null)[] }>();
  const isKept = !by.some(isOwn);
  return (s: Step, r: Made) => {
    let own = known.get(s.of);
    if (own === undefined) {
      const values = by.map((a) => valueIn(s, r, a));
      const key = values.map((v) => (v === null ? '' : `${v.type} ${v.value}`)).join('\n');
      own = { key, values };
      if (isKept) known.set(s.of, own);
    }
    return own;
  };
}

/** The values that an attribute has on any step. */
export function valuesOf(by: TraceAttribute): readonly TraceValue[] {
  const out = new Map<string, TraceValue>();
  const made = { sec: 0, failed: true, ns: DREW.slow * MS, region: '' };
  for (const slow of [true, false])
    for (const s of finder('{ }')({ ...made, slow })) {
      const v = valueIn(s, { ...made, slow }, by);
      if (v !== null && !isSame(by, REGION)) out.set(`${v.type} ${v.value}`, v);
    }
  return [...out.values()].sort((a, b) => (a.value < b.value ? -1 : 1));
}
