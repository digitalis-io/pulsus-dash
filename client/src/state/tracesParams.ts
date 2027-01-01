/**
 * What the pages of traces show, in the address (IA-022, T09-023). Attributes and values stand as TraceQL writes them, so a
 * value keeps its type. A key that can't be read says nothing. Other keys stay as they are, `saved` too (`savedParam.ts`).
 * Read when the page is, not with the shell.
 */
import type { TraceAttribute } from '../api/traces';
import { fieldText, isAttribute, readField } from '../traces/query/field';
import { readValue } from '../traces/query/read';
import { literalOf, type Value } from '../traces/query/value';
import type { TraceSplit } from '../traces/read/protocol';
import type { SearchParamPair } from './contextSearch';

type Pairs = readonly SearchParamPair[];

/** Requests between two times (ms since the epoch) and two durations (ns). */
export interface TraceSelected {
  readonly from: number;
  readonly to: number;
  readonly min: number;
  readonly max: number;
}

export interface FindAsks {
  /** The TraceQL text. */
  readonly q: string;
  /** What the list is made by; null: the rule chooses. */
  readonly by: TraceAttribute | null;
  readonly sel: TraceSelected | null;
  /** What the picture shows, a word of the page's menu; blank: requests by duration. */
  readonly show: string;
  /** It stands up. */
  readonly stands: boolean;
}

export interface OneAsks {
  /** What the lanes are; `rows`: a row for each step instead. */
  readonly split: TraceSplit | null;
  /** The id of the open step, 16 hex digits. */
  readonly step: string | null;
  /** The part in view, in µs after the trace began. */
  readonly view: { readonly from: number; readonly to: number } | null;
  /** About when it was, in ms since the epoch. */
  readonly at: number | null;
}

export interface TwoAsks {
  /** Ids of traces, 16 or 32 hex digits. */
  readonly a: string | null;
  /** Null: a usual one. */
  readonly b: string | null;
  readonly split: TraceAttribute | null;
}

export interface MapAsks {
  readonly q: string;
  readonly by: TraceAttribute | null;
  /** The box that is chosen, by its value; its value is null for steps without the attribute. */
  readonly focus: { readonly value: Value | null } | null;
  /** The calls from `focus` to this one are chosen. */
  readonly into: { readonly value: Value | null } | null;
  /** Only what hangs together with `focus` is on the map. */
  readonly near: boolean;
  /** What is tried first to name what records nothing; null: the rule chooses. */
  readonly outside: TraceAttribute | null;
  /** It stands up; null: as it was left. */
  readonly stands: boolean | null;
}

const first = (rest: Pairs, key: string): string => rest.find(([k]) => k === key)?.[1] ?? '';

/** So many whole numbers, none below 0; null when it is anything else. */
function wholes(text: string, by: string, n: number): number[] | null {
  const parts = text.split(by);
  if (parts.length !== n || !parts.every((x) => /^(?:0|[1-9]\d{0,15})$/.test(x))) return null;
  const out = parts.map(Number);
  return out.every(Number.isSafeInteger) ? out : null;
}

function attribute(rest: Pairs, key: string): TraceAttribute | null {
  const f = readField(first(rest, key));
  return f !== null && isAttribute(f) ? f : null;
}

const id = (text: string, form: RegExp): string | null =>
  form.test(text) ? text.toLowerCase() : null;
const TRACE = /^(?:[0-9a-f]{16}|[0-9a-f]{32})$/i;
const STEP = /^[0-9a-f]{16}$/i;

/** `rest` with these values in place of those it had, sorted by key; blank ones aren't written. */
function written(rest: Pairs, own: Readonly<Record<string, string | null>>): SearchParamPair[] {
  const out = rest.filter(([k]) => !Object.hasOwn(own, k));
  for (const [k, v] of Object.entries(own)) if (v !== null && v !== '') out.push([k, v]);
  return out.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

/** From and to as whole numbers around them, none below 0. */
const around = (from: number, to: number): [number, number] => [
  Math.max(0, Math.floor(from)),
  Math.ceil(to),
];

const name = (a: TraceAttribute | null): string | null => (a === null ? null : fieldText(a));

/** The page's own keys. */
export const FIND_KEYS = ['by', 'q', 'sel', 'show', 'view'] as const satisfies readonly string[];

export function readFind(rest: Pairs): FindAsks {
  const [from = 0, to = 0, min = 0, max = 0] = wholes(first(rest, 'sel'), ',', 4) ?? [];
  return {
    q: first(rest, 'q'),
    by: attribute(rest, 'by'),
    sel: from < to && min < max ? { from, to, min, max } : null,
    show: first(rest, 'show'),
    stands: first(rest, 'view') === '3d',
  };
}

export const writeFind = (rest: Pairs, { q, by, sel, show, stands }: FindAsks): SearchParamPair[] =>
  written(rest, {
    q: q.trim() === '' ? '' : q,
    by: name(by),
    sel: sel === null ? null : [...around(sel.from, sel.to), ...around(sel.min, sel.max)].join(','),
    show,
    view: stands ? '3d' : null,
  });

export function readOne(rest: Pairs): OneAsks {
  const [from = 0, to = 0] = wholes(first(rest, 'view'), '-', 2) ?? [];
  const [at = null] = wholes(first(rest, 'at'), ',', 1) ?? [];
  return {
    split: first(rest, 'split') === ROWS ? ROWS : attribute(rest, 'split'),
    step: id(first(rest, 'step'), STEP),
    view: from < to ? { from, to } : null,
    at,
  };
}

/** No attribute is written so. */
const ROWS = 'rows';

export const writeOne = (rest: Pairs, { split, step, view, at }: OneAsks): SearchParamPair[] =>
  written(rest, {
    split: split === ROWS ? ROWS : name(split),
    step,
    view: view === null ? null : around(view.from, view.to).join('-'),
    at: at === null ? null : String(Math.round(at)),
  });

export const readTwo = (rest: Pairs): TwoAsks => ({
  a: id(first(rest, 'a'), TRACE),
  b: id(first(rest, 'b'), TRACE),
  split: attribute(rest, 'split'),
});

export const writeTwo = (rest: Pairs, { a, b, split }: TwoAsks): SearchParamPair[] =>
  written(rest, { a, b, split: name(split) });

const box = (rest: Pairs, key: string): MapAsks['focus'] => {
  const value = readValue(first(rest, key));
  return value === undefined ? null : { value };
};

export function readMap(rest: Pairs): MapAsks {
  const focus = box(rest, 'focus');
  const view = first(rest, 'view');
  return {
    q: first(rest, 'q'),
    by: attribute(rest, 'by'),
    focus,
    // Nothing is beside a box that isn't chosen.
    into: focus === null ? null : box(rest, 'into'),
    near: focus !== null && first(rest, 'near') === '1',
    outside: attribute(rest, 'outside'),
    stands: view === '3d' ? true : view === '2d' ? false : null,
  };
}

export const writeMap = (rest: Pairs, a: MapAsks): SearchParamPair[] =>
  written(rest, {
    q: a.q.trim() === '' ? '' : a.q,
    by: name(a.by),
    focus: a.focus === null ? null : literalOf(a.focus.value),
    into: a.focus === null || a.into === null ? null : literalOf(a.into.value),
    near: a.focus !== null && a.near ? '1' : null,
    outside: name(a.outside),
    // A link to a flat map is one for everybody, however they left theirs.
    view: a.stands === null ? null : a.stands ? '3d' : '2d',
  });
