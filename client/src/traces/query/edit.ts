/**
 * Edits of a trace query by a press (SRF-084, T09-024). An edit changes the smallest part of the text and leaves every other
 * character; or it is refused, with the reason, and the text stays. What is written by hand can be taken out whole, and
 * no more.
 */
import { listPattern, quote } from '../../editor/lang/strings';
import { lexTraceQL } from '../../editor/lang/traceql/lexer';
import { fieldText, sameField, takes, takesSize, takesText, type Field } from './field';
import {
  FIRST,
  readQuery,
  type Bound,
  type Condition,
  type Count,
  type Item,
  type Measure,
  type Range,
  type Reading,
  type Span,
} from './read';
import { decimal, literalOf, sameValue, valueOf, type Value } from './value';

/** Which condition of which `{ … }`. */
export interface Place {
  readonly step: number;
  readonly item: number;
}

export type Edit =
  /** To the first `{ … }`, or another one. One that is there already isn't added again. */
  | { readonly do: 'add'; readonly condition: Condition; readonly step?: number }
  | { readonly do: 'replace'; readonly at: Place; readonly condition: Condition }
  /** "Is" to "isn't", "contains" to "doesn't", and back. */
  | { readonly do: 'negate'; readonly at: Place }
  | { readonly do: 'remove'; readonly at: Place }
  /** "In the same request a step with …". */
  | { readonly do: 'addStep'; readonly conditions: readonly Condition[] }
  | { readonly do: 'removeStep'; readonly step: number }
  /**
   * "Only" on what some step of the request has, maybe not the first; `onlyAs` says which form it takes. Where the query is
   * about first steps of requests and no more, it is about steps with this value afterwards, and durations are those of the
   * whole request. Else the value is asked of a step of its own, so that the list stays exact; that can't be counted, so
   * it is refused where numbers follow. `within`: the durations that are selected.
   */
  | {
      readonly do: 'only';
      readonly condition: Condition;
      readonly within?: Pick<Range, 'min' | 'max'>;
    }
  /** Numbers over time instead of traces; null: traces again. */
  | { readonly do: 'count'; readonly count: Count | null };

export type Refusal =
  /** It would have to change what is written by hand. */
  | 'by-hand'
  /** Steps of two kinds in one request can be found, but not counted. */
  | 'two-steps'
  /** A variable stands in the place. */
  | 'variable'
  /** No such value, or the field has no such values. */
  | 'value'
  /** There is no such place, or nothing to turn round. */
  | 'nothing-there';

type Result = { readonly text: string } | { readonly refused: Refusal };

const refused = (why: Refusal): Result => ({ refused: why });

const DURATION: Field = { intrinsic: 'duration' };
const WHOLE: Field = { intrinsic: 'trace:duration' };

const BOUNDS = ['int', 'float', 'duration'];

/** The condition with each value in its one form and once; null for one that can't be asked for. */
function checked(c: Condition): Condition | null {
  switch (c.kind) {
    case 'first':
      return c;
    case 'is': {
      const values: (Value | null)[] = [];
      for (const v of c.values) {
        const own = v === null ? null : valueOf(v.type, v.value);
        if ((v !== null && own === null) || !takes(c.field, own)) return null;
        if (!values.some((x) => sameValue(x, own))) values.push(own);
      }
      return values.length === 0 ? null : { ...c, values };
    }
    case 'contains':
      return c.text !== '' && takesText(c.field) && valueOf('string', c.text) !== null ? c : null;
    case 'matches':
      return takesText(c.field) && valueOf('string', c.pattern) !== null ? c : null;
    case 'range': {
      const { field } = c;
      const bounds: Bound[] = [];
      for (const b of [c.min, c.max]) {
        if (b === undefined) continue;
        const value = valueOf(b.value.type, b.value.value);
        if (value === null || !BOUNDS.includes(value.type) || !takes(field, value)) return null;
        bounds.push({ value, closed: b.closed });
      }
      const [a, b] = bounds;
      if (a === undefined || !takesSize(field)) return null;
      if (b === undefined)
        return { kind: 'range', field, ...(c.min === undefined ? { max: a } : { min: a }) };
      if ((a.value.type === 'duration') !== (b.value.type === 'duration')) return null;
      return { kind: 'range', field, min: a, max: b };
    }
  }
}

/** A condition as text, without brackets of its own unless it needs them; null for one that can't be asked for. */
export function conditionText(condition: Condition): string | null {
  const c = checked(condition);
  if (c === null) return null;
  if (c.kind === 'first') return FIRST;
  const field = fieldText(c.field);
  if (field === null) return null;
  switch (c.kind) {
    case 'is': {
      const parts = c.values.map((v) => `${field} ${c.not ? '!=' : '='} ${literalOf(v) ?? ''}`);
      return parts.length === 1 ? (parts[0] ?? null) : `(${parts.join(c.not ? ' && ' : ' || ')})`;
    }
    case 'contains':
      // `(?s)`: a text of several lines may have it on any of them.
      return `${field} ${c.not ? '!~' : '=~'} ${quote(`(?s).*${listPattern([c.text])}.*`)}`;
    case 'matches':
      return `${field} ${c.not ? '!~' : '=~'} ${quote(c.pattern)}`;
    case 'range': {
      const part = (sign: string, b: Bound | undefined) =>
        b === undefined
          ? []
          : [`${field} ${sign}${b.closed ? '=' : ''} ${literalOf(b.value) ?? ''}`];
      return [...part('>', c.min), ...part('<', c.max)].join(' && ');
    }
  }
}

/** The comparisons that a condition consists of: both ends of a range may stand apart. */
const partTexts = (c: Condition): (string | null)[] =>
  c.kind === 'range' && c.min !== undefined && c.max !== undefined
    ? [
        conditionText({ kind: 'range', field: c.field, min: c.min }),
        conditionText({ kind: 'range', field: c.field, max: c.max }),
      ]
    : [conditionText(c)];

/** Those of a part of the text; null for one with a variable, which is like no other. */
const partsOf = (i: Item): (string | null)[] =>
  i.kind === 'condition' && !i.variable ? partTexts(i.condition) : [null];

const FUNCTIONS: Readonly<Record<Measure['of'], string>> = {
  rate: 'rate',
  count: 'count_over_time',
  sum: 'sum_over_time',
  avg: 'avg_over_time',
  min: 'min_over_time',
  max: 'max_over_time',
  histogram: 'histogram_over_time',
  quantile: 'quantile_over_time',
};

/** `| rate() by (…) | topk(5)`; null for what can't be asked for. */
export function countText({ measure, by, keep }: Count): string | null {
  const args: (string | null)[] = [];
  if ('field' in measure) {
    const { of, field } = measure;
    // The source has no such picture of whole requests.
    const none = of === 'histogram' && sameField(field, WHOLE);
    args.push(takesSize(field) && !none ? fieldText(field) : null);
  }
  if ('at' in measure) {
    if (measure.at.length === 0) return null;
    for (const n of measure.at) args.push(n >= 0 && n <= 1 ? decimal(String(n)) : null);
  }
  const fields = by.map(fieldText);
  if (args.includes(null) || fields.includes(null)) return null;
  if (keep !== null && !(Number.isInteger(keep.n) && keep.n > 0 && keep.n < 1e6)) return null;
  return [
    `| ${FUNCTIONS[measure.of]}(${args.join(', ')})`,
    fields.length === 0 ? '' : ` by (${fields.join(', ')})`,
    keep === null ? '' : ` | ${keep.which}k(${keep.n})`,
  ].join('');
}

const OPPOSITE: Readonly<Record<string, string>> = {
  '=': '!=',
  '!=': '=',
  '=~': '!~',
  '!~': '=~',
  '||': '&&',
  '&&': '||',
};

class Editor {
  readonly #r: Reading;

  constructor(r: Reading) {
    this.#r = r;
  }

  /** The text with `put` in place of a stretch. */
  #put(at: Span, put: string): Result {
    const { text } = this.#r;
    return { text: text.slice(0, at.from) + put + text.slice(at.to) };
  }

  #items(step: number): readonly Item[] {
    return this.#r.steps[step]?.items ?? [];
  }

  #insideOf(step: number): Span {
    const { from, to } = this.#r.steps[step] ?? { from: 0, to: 0 };
    return { from: from + 1, to: to - 1 };
  }

  /** `text` as one more condition of a step. */
  #add(step: number, text: string): Result {
    const items = this.#items(step);
    const last = items.at(-1);
    if (last === undefined) return this.#put(this.#insideOf(step), ` ${text} `);
    if (last.kind === 'hand' && last.either) {
      return this.#put(last, `(${this.#r.text.slice(last.from, last.to)}) && ${text}`);
    }
    return this.#put({ from: last.to, to: last.to }, ` && ${text}`);
  }

  #removeStep(step: number): Result {
    const { steps } = this.#r;
    const own = steps[step];
    if (own === undefined) return refused('nothing-there');
    const [before, after] = [steps[step - 1], steps[step + 1]];
    if (before !== undefined) return this.#put({ from: before.to, to: own.to }, '');
    if (after !== undefined) return this.#put({ from: own.from, to: after.from }, '');
    return own.items.length === 0 ? { text: this.#r.text } : this.#put(own, '{ }');
  }

  /** With `&&` a step that meets anything is no condition, so an empty one goes. */
  #remove({ step, item }: Place): Result {
    const items = this.#items(step);
    const own = items[item];
    if (own === undefined) return refused('nothing-there');
    if (items.length === 1) return this.#removeStep(step);
    const [before, after] = [items[item - 1], items[item + 1]];
    return before === undefined
      ? this.#put({ from: own.from, to: after?.from ?? own.to }, '')
      : this.#put({ from: before.to, to: own.to }, '');
  }

  /** One edit after the other, or none of them. */
  #each(edits: readonly Edit[]): Result {
    let r = this.#r;
    for (const e of edits) {
      const done = new Editor(r).run(e);
      if ('refused' in done) return done;
      r = readQuery(done.text);
    }
    return { text: r.text };
  }

  #only({ condition, within = {} }: Extract<Edit, { do: 'only' }>): Result {
    const some = within.min !== undefined || within.max !== undefined;
    const range = (field: Field): Condition[] =>
      some ? [{ kind: 'range', field, ...within }] : [];
    const add = (c: Condition, step: number): Edit => ({ do: 'add', condition: c, step });
    const step = firstOf(this.#r);
    const beside = (conditions: Condition[]): Edit => ({ do: 'addStep', conditions });
    switch (onlyAs(this.#r)) {
      case 'beside':
        return this.#each(
          step < 0
            ? [beside([condition, ...range(WHOLE)])]
            : [...range(DURATION).map((c) => add(c, step)), beside([condition])],
        );
      case 'instead': {
        const whole = this.#items(step).flatMap((i) =>
          i.kind === 'condition' && i.condition.kind === 'range'
            ? [{ ...i.condition, field: WHOLE }]
            : [],
        );
        const texts = [condition, ...whole, ...range(WHOLE)].map(conditionText);
        if (texts.includes(null)) return refused('value');
        return this.#put(this.#insideOf(step), ` ${[...new Set(texts)].join(' && ')} `);
      }
      default:
        return this.#each([condition, ...range(DURATION)].map((c) => add(c, 0)));
    }
  }

  run(e: Edit): Result {
    const r = this.#r;
    if (r.kind === 'hand') return refused('by-hand');
    if (r.kind === 'empty') {
      if (e.do !== 'add' && e.do !== 'addStep' && e.do !== 'only' && e.do !== 'count')
        return refused('nothing-there');
      if (e.do === 'count' && e.count === null) return { text: r.text };
      return new Editor(readQuery('{ }')).run(e.do === 'add' ? { ...e, step: 0 } : e);
    }
    switch (e.do) {
      case 'add': {
        const { step = 0 } = e;
        if (r.steps[step] === undefined) return refused('nothing-there');
        const text = conditionText(e.condition);
        if (text === null) return refused('value');
        const there = this.#items(step).flatMap(partsOf);
        const own = partTexts(e.condition);
        return own.every((t) => there.includes(t)) ? { text: r.text } : this.#add(step, text);
      }
      case 'replace': {
        const own = this.#items(e.at.step)[e.at.item];
        if (own === undefined) return refused('nothing-there');
        if (own.kind === 'hand') return refused('by-hand');
        if (own.variable) return refused('variable');
        const text = conditionText(e.condition);
        if (text === null) return refused('value');
        return conditionText(own.condition) === text ? { text: r.text } : this.#put(own, text);
      }
      case 'negate': {
        const own = this.#items(e.at.step)[e.at.item];
        if (own === undefined) return refused('nothing-there');
        if (own.kind === 'hand') return refused('by-hand');
        if (!canNegate(own.condition)) return refused('nothing-there');
        const text = r.text.slice(own.from, own.to);
        // `!~` would leave out numbers, which are not one of these texts either.
        if (
          own.condition.kind === 'is' &&
          lexTraceQL(text).some((t) => text.slice(t.from, t.to) === '=~')
        )
          return this.#put(own, conditionText({ ...own.condition, not: true }) ?? text);
        const turned = lexTraceQL(text).map((t) => {
          const word = text.slice(t.from, t.to);
          return t.kind === 'op' ? (OPPOSITE[word] ?? word) : word;
        });
        return this.#put(own, turned.join(''));
      }
      case 'remove':
        return this.#remove(e.at);
      case 'addStep': {
        const texts = e.conditions.map(conditionText);
        if (texts.length === 0 || texts.includes(null)) return refused('value');
        const own = e.conditions.flatMap(partTexts);
        const there = r.steps.some((s) => {
          const parts = s.items.flatMap(partsOf);
          return own.every((t) => parts.includes(t)) && parts.every((t) => own.includes(t));
        });
        if (there) return { text: r.text };
        if (r.tail !== null) return refused(r.tail.kind === 'hand' ? 'by-hand' : 'two-steps');
        const to = r.steps.at(-1)?.to ?? 0;
        const conditions = [...new Set(texts)].join(' && ');
        if (r.steps.length === 1 && this.#items(0).length === 0) return this.#add(0, conditions);
        return this.#put({ from: to, to }, ` && { ${conditions} }`);
      }
      case 'removeStep':
        return this.#removeStep(e.step);
      case 'only':
        return this.#only(e);
      case 'count': {
        const { tail } = r;
        const end = r.steps.at(-1)?.to ?? 0;
        // A tail goes with the space before it.
        if (e.count === null)
          return tail === null ? { text: r.text } : this.#put({ from: end, to: tail.to }, '');
        const text = countText(e.count);
        if (text === null) return refused('value');
        if (r.steps.length > 1) return refused('two-steps');
        if (tail === null) return this.#put({ from: end, to: end }, ` ${text}`);
        if (tail.kind === 'hand') return refused('by-hand');
        return countText(tail.count) === text ? { text: r.text } : this.#put(tail, text);
      }
    }
  }
}

/** Whether there is an opposite of it that is one condition again. */
export const canNegate = (c: Condition): boolean => c.kind !== 'range' && c.kind !== 'first';

/** The `{ … }` that is about the first step; -1 for none. */
const firstOf = (r: Reading): number =>
  r.steps.findIndex((s) =>
    s.items.some((i) => i.kind === 'condition' && i.condition.kind === 'first'),
  );

/**
 * What "only" makes of its value, to be said beside the control: one more condition `here`; a condition `instead` of "first
 * step of a request"; or one of another step of the same request, `beside` those that are asked for. Null: nothing is read.
 */
export function onlyAs(r: Reading): 'here' | 'instead' | 'beside' | null {
  if (r.kind === 'hand') return null;
  const step = firstOf(r);
  if (step < 0) return r.steps.length > 1 ? 'beside' : 'here';
  // What follows the braces speaks of first steps, and what else is asked of the first step is untrue of another one.
  const alone = (r.steps[step]?.items ?? []).every(
    (i) =>
      i.kind === 'condition' &&
      (i.condition.kind === 'first' ||
        (i.condition.kind === 'range' && sameField(i.condition.field, DURATION))),
  );
  return alone && r.tail === null ? 'instead' : 'beside';
}

/** Why an edit can't be made, for a control that is off; null when it can. */
export function whyNot(r: Reading, e: Edit): Refusal | null {
  const done = new Editor(r).run(e);
  return 'refused' in done ? done.refused : null;
}

/** The text after an edit; as it was, when the edit is refused. */
export function apply(r: Reading, e: Edit): string {
  const done = new Editor(r).run(e);
  return 'refused' in done ? r.text : done.text;
}
