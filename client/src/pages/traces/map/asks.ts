/** What the map asks for, and where a box or a line of it leads (SRF-087): the texts of queries, none typed by anybody. */
import type { TraceAttribute } from '../../../api/traces';
import { contextSearchString, type ContextSearch } from '../../../state/contextSearch';
import { writeFind } from '../../../state/tracesParams';
import { apply } from '../../../traces/query/edit';
import { sameField } from '../../../traces/query/field';
import { FIRST, readQuery, type Condition, type Reading } from '../../../traces/query/read';
import type { Value } from '../../../traces/query/value';
import type { MapBox } from './boxes';

/** What a blank query is: all requests, by their first steps. */
const START = `{ ${FIRST} }`;

/** Nothing typed is all requests; the server then counts all calls, and not a sample of them. */
export const askedOf = (q: string): string => (q.trim() === '' ? START : q);

/** Whether the address has no condition of its own. */
export const isAll = (q: string): boolean => {
  const r = readQuery(askedOf(q));
  return (
    r.kind === 'query' &&
    r.tail === null &&
    r.steps.every((s) =>
      s.items.every((i) => i.kind === 'condition' && i.condition.kind === 'first'),
    )
  );
};

/** Why calls can't be counted for a query; null: they can. What is made of the steps, such as a rate, is left out. */
export function uncounted(r: Reading): 'two-steps' | 'by-hand' | null {
  if (r.kind === 'hand' || r.tail?.kind === 'hand') return 'by-hand';
  return r.steps.length > 1 ? 'two-steps' : null;
}

const FAILED: Condition = {
  kind: 'is',
  field: { intrinsic: 'status' },
  not: false,
  values: [{ type: 'keyword', value: 'error' }],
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

/** The query for the requests that go through a box, or those of which its steps failed. */
export function through(q: string, c: Condition, failed: boolean): string {
  const text = apply(readQuery(askedOf(q)), { do: 'only', condition: c });
  if (!failed) return text;
  const r = readQuery(text);
  // The step that has the value is the one that failed.
  const step = r.steps.findLastIndex((s) =>
    s.items.some(
      (i) =>
        i.kind === 'condition' &&
        'field' in i.condition &&
        'field' in c &&
        sameField(i.condition.field, c.field),
    ),
  );
  return apply(r, { do: 'add', condition: FAILED, step: Math.max(0, step) });
}

/** The query for the requests that go through both ends of a line. */
export function throughBoth(q: string, a: Condition, b: Condition): string {
  const one = through(q, a, false);
  return apply(readQuery(one), { do: 'addStep', conditions: [b] });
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
