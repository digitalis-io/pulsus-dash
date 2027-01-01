/** Where a box or a line of the map leads (SRF-087): the texts of queries, none typed by anybody. */
import type { TraceAttribute } from '../../../api/traces';
import { contextSearchString, type ContextSearch } from '../../../state/contextSearch';
import { writeFind } from '../../../state/tracesParams';
import { apply, conditionText, onlyAs } from '../../../traces/query/edit';
import { sameField } from '../../../traces/query/field';
import { readQuery, type Condition, type Reading } from '../../../traces/query/read';
import type { Value } from '../../../traces/query/value';
import { asked, DURATION, FAILED, hasFirst, isAbout, isOfAll, WHOLE } from '../find/asks';
import type { MapBox } from './boxes';

/** Whether the address has no condition of its own. */
export const isAll = (q: string): boolean => {
  const r = readQuery(asked(q));
  return (
    r.kind === 'query' &&
    r.tail === null &&
    r.steps.every((s) =>
      s.items.every((i) => i.kind === 'condition' && i.condition.kind === 'first'),
    )
  );
};

const is = (field: TraceAttribute, value: Value | null): Condition => ({
  kind: 'is',
  field,
  not: false,
  values: [value],
});

/** What its steps, or those that call it, have; null: nobody says what was called, so nothing finds it. */
export function conditionOf(b: MapBox, by: TraceAttribute): Condition | null {
  if (b.joined !== null) {
    return b.joined.t === 'value' ? is(b.joined.by, b.joined.value) : null;
  }
  if (b.recorded) return is(by, b.value);
  return b.attribute === null || b.value === null ? null : is(b.attribute, b.value);
}

/** The query without what is made of its steps. */
const stepsOf = (q: string): Reading =>
  readQuery(apply(readQuery(asked(q)), { do: 'count', count: null }));

/** The conditions of a step, each in its one form. */
const textsOf = (r: Reading, step: number): readonly (string | null)[] =>
  (r.steps[step]?.items ?? []).map((i) => (i.kind === 'hand' ? null : conditionText(i.condition)));

/**
 * The query for those of the requests of the map that have a step with these conditions. The map's own conditions may be met by
 * another step, so these stand in a `{ … }` of their own, unless nothing is asked for but requests.
 */
function withStep(r: Reading, conditions: readonly Condition[]): string {
  const own = conditions.map(conditionText);
  const has = r.steps.some((_, k) => {
    const there = textsOf(r, k);
    return own.every((t) => there.includes(t));
  });
  if (has) return r.text;
  const [first, ...more] = conditions;
  if (first === undefined) return r.text;
  if (onlyAs(r) === 'instead')
    return more.reduce(
      (text, condition) => apply(readQuery(text), { do: 'add', condition }),
      apply(r, { do: 'only', condition: first }),
    );
  // All that a `{ … }` asks for is one of them: the others are of the same step.
  const [alone] = r.steps.length === 1 ? textsOf(r, 0) : [];
  if (
    r.steps[0]?.items.length === 1 &&
    alone !== undefined &&
    alone !== null &&
    own.includes(alone)
  )
    return conditions.reduce(
      (text, condition) => apply(readQuery(text), { do: 'add', condition }),
      r.text,
    );
  return apply(r, { do: 'addStep', conditions });
}

/** The query for the requests of the map that go through a box, or those of which its steps failed. */
export const through = (q: string, c: Condition, failed: boolean): string =>
  withStep(stepsOf(q), failed ? [c, FAILED] : [c]);

/** The query for the requests that go through both ends of a line. */
export const throughBoth = (q: string, a: Condition, b: Condition): string =>
  withStep(readQuery(withStep(stepsOf(q), [a])), [b]);

/**
 * The query for the map of the requests through a box. Calls are counted only for a single `{ … }`, so this can't be had beside
 * conditions that another step may meet: `two-steps`. One on the same attribute gives way; those on whole requests stay. `here`:
 * the map is of these already.
 */
export function onlyThrough(
  q: string,
  c: Condition,
): { readonly q: string } | { readonly why: 'two-steps' | 'here' } {
  const r = stepsOf(q);
  const [step] = r.steps;
  if (r.kind === 'hand' || r.steps.length > 1) return { why: 'two-steps' };
  if (step !== undefined && textsOf(r, 0).includes(conditionText(c))) return { why: 'here' };
  const ofFirst = hasFirst(r, 0);
  const kept: Condition[] = [];
  for (const i of step?.items ?? []) {
    if (i.kind === 'hand' || i.variable) return { why: 'two-steps' };
    const { condition: own } = i;
    if (own.kind === 'first') continue;
    if (isOfAll(own)) kept.push(own);
    else if (ofFirst && own.kind === 'range' && sameField(own.field, DURATION))
      kept.push({ ...own, field: WHOLE });
    else if (
      ofFirst ||
      !('field' in c) ||
      !isAbout(own.field, c.field) ||
      own.kind !== 'is' ||
      own.not
    )
      return { why: 'two-steps' };
  }
  return { q: `{ ${[...kept, c].map(conditionText).join(' && ')} }` };
}

/** The page that finds traces, for a query. */
export const findHref = (
  tenant: string,
  search: ContextSearch,
  q: string,
  by: TraceAttribute | null,
): string =>
  `/t/${tenant}/query/traceql${contextSearchString(
    search,
    writeFind([], { q, by, sel: null, show: '', stands: false }),
  )}`;
