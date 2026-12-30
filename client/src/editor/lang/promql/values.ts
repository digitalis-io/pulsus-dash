/** Filters: values ticked, turned round and taken off, patterns, and on which side of a query they are written (T09-020). */
import { listPattern, quote, quoteWith } from '../strings';
import { hasLabel, type Facts } from './facts';
import { pairedBy, selectorsIn } from './labels';
import type { Binary, Matcher, MatchOp, PromNode, Selector, Span } from './read';
import type { Draft } from './rewrite';
import { hasSides, refuse, type Work } from './work';

const NAME = /^[A-Za-z_]\w*$/;
/** A label as a text names it. */
export const labelText = (label: string): string => (NAME.test(label) ? label : quote(label));

export const MOST_MATCHERS = 50;

/** A string in the kind of quotes that stood there. */
export function quoteLike(old: string, v: string): string {
  if (old.startsWith("'")) return quoteWith("'", v);
  return old.startsWith('`') && !/[`$\r]/.test(v) ? `\`${v}\`` : quote(v);
}

/** A condition as an edit writes it: `value` is the plain text of the string. */
interface Condition {
  readonly op: MatchOp;
  readonly value: string;
}

const isPositive = (op: MatchOp) => op === '=' || op === '=~';

/** One condition for these values. */
function conditionOf(values: readonly string[], not: boolean): Condition {
  const [only] = values;
  return values.length === 1 && only !== undefined
    ? { op: not ? '!=' : '=', value: only }
    : { op: not ? '!~' : '=~', value: listPattern(values) };
}

const conditionText = (label: string, c: Condition) =>
  `${labelText(label)}${c.op}${quote(c.value)}`;

/** Changes the conditions of a selector: each of `changed` to another or, with null, away; `added` behind the others. */
export function writeMatchers(
  w: Work,
  d: Draft,
  s: Selector,
  changed: ReadonlyMap<Matcher, Condition | null>,
  added: readonly { label: string; condition: Condition }[],
): void {
  const { text } = w;
  const slice = (x: Span) => text.slice(x.from, x.to);
  const fresh = added.map((a) => conditionText(a.label, a.condition));
  const { braces } = s;
  if (braces === null) {
    if (fresh.length > 0) d.own(s, s.core.to, s.core.to, `{${fresh.join(',')}}`);
    return;
  }
  // The conditions and a name in quotes, in their order.
  const quoted = s.nameAt !== null && s.nameAt.from >= braces.from ? s.nameAt : null;
  const items: { at: Span; m: Matcher | null }[] = s.matchers.map((m) => ({ at: m, m }));
  if (quoted !== null && !s.matchers.some((m) => m.from <= quoted.from && quoted.to <= m.to)) {
    items.push({ at: quoted, m: null });
    items.sort((a, b) => a.at.from - b.at.from);
  }
  const goes = (i: { m: Matcher | null }) => i.m !== null && changed.get(i.m) === null;
  const stay = items.filter((i) => !goes(i));
  const more = stay.length + fresh.length;
  if (more > MOST_MATCHERS && more > items.length) refuse('tooLong');
  const [first] = items;
  const last = items.at(-1);
  if (first === undefined || last === undefined) {
    if (fresh.length > 0) d.own(s, braces.from + 1, braces.from + 1, fresh.join(','));
    return;
  }
  if (stay.length === 0) {
    if (fresh.length > 0) d.own(s, first.at.from, last.at.to, fresh.join(','));
    else if (s.nameAt !== null && quoted === null) d.own(s, braces.from, braces.to, '');
    else d.own(s, braces.from + 1, braces.to - 1, '');
    return;
  }
  const begin = items.findIndex((i) => !goes(i));
  items.forEach((i, k) => {
    const before = items[k - 1];
    const after = items[k + 1];
    if (goes(i)) {
      if (k < begin) d.own(s, i.at.from, after?.at.from ?? i.at.to, '');
      else d.own(s, before?.at.to ?? i.at.from, i.at.to, '');
      return;
    }
    const c = i.m === null ? undefined : changed.get(i.m);
    if (i.m === null || c === undefined || c === null) return;
    if (c.op !== i.m.op) d.own(s, i.m.opAt.from, i.m.opAt.to, c.op);
    if (c.value !== i.m.value)
      d.own(s, i.m.valueAt.from, i.m.valueAt.to, quoteLike(slice(i.m.valueAt), c.value));
  });
  if (fresh.length === 0) return;
  // As the others are set apart.
  const second = items[1];
  const gap = second === undefined ? ',' : text.slice(first.at.to, second.at.from);
  const comma = /^,[ \t]+$/.test(gap) ? ', ' : ',';
  const end = stay.at(-1)?.at.to ?? last.at.to;
  d.own(s, end, end, fresh.map((t) => comma + t).join(''));
}

interface Asked {
  readonly all: readonly Matcher[];
  /** Conditions for plain values. */
  readonly is: readonly Matcher[];
  /** … against plain values. */
  readonly not: readonly Matcher[];
  /** `x!=""` */
  readonly there: readonly Matcher[];
  /** The values that all of `is` allow. */
  readonly values: readonly string[];
}

function askedOf(s: Selector, label: string): Asked {
  const all = s.matchers.filter((m) => m.label === label);
  const plain = all.filter((m) => m.values !== null);
  const is = plain.filter((m) => isPositive(m.op));
  const nots = plain.filter((m) => !isPositive(m.op));
  const isThere = (m: Matcher) => m.values?.length === 1 && m.values[0] === '';
  const [first, ...rest] = is.map((m) => m.values ?? []);
  return {
    all,
    is,
    not: nots.filter((m) => !isThere(m)),
    there: nots.filter(isThere),
    values: [...new Set(first)].filter((v) => rest.every((r) => r.includes(v))),
  };
}

function holds(s: Selector, label: string, value: string, not: boolean): boolean {
  const a = askedOf(s, label);
  return not
    ? [...a.not, ...a.there].some((m) => m.values?.includes(value) === true)
    : a.values.includes(value);
}

function writeValue(
  w: Work,
  d: Draft,
  s: Selector,
  label: string,
  value: string,
  not: boolean,
  on: boolean,
): void {
  const a = askedOf(s, label);
  // Nobody knows here what a variable stands for.
  if (a.all.some((m) => m.variable || m.value === null)) refuse('hand');
  const changed = new Map<Matcher, Condition | null>();
  const added: { label: string; condition: Condition }[] = [];
  const without = (m: Matcher) => {
    const left = (m.values ?? []).filter((v) => v !== value);
    if (left.length !== m.values?.length)
      changed.set(m, left.length === 0 ? null : conditionOf(left, !isPositive(m.op)));
  };
  /** The values that all of `is` allow, in the first of them. */
  const only = (values: readonly string[]) => {
    a.is.forEach((m, k) => {
      changed.set(m, k === 0 && values.length > 0 ? conditionOf(values, false) : null);
    });
  };
  if (!on) {
    if (not) [...a.not, ...a.there].forEach(without);
    else only(a.values.filter((v) => v !== value));
  } else if (!not && a.is.length > 0) {
    only([...a.values, value]);
    [...a.not, ...a.there].forEach(without);
  } else {
    // What asks for the opposite gives way.
    const goes = not ? a.is : [...a.not, ...a.there];
    for (const m of goes) changed.set(m, null);
    const lost = goes.flatMap((m) => m.values ?? []).some((v) => v !== value && v !== '');
    if (lost) w.say('valuesWent', { label });
    const [same] = not && value !== '' ? a.not : [];
    const [first] = goes;
    if (same !== undefined) changed.set(same, conditionOf([...(same.values ?? []), value], true));
    else if (first !== undefined) changed.set(first, conditionOf([value], not));
    else added.push({ label, condition: conditionOf([value], not) });
  }
  writeMatchers(w, d, s, changed, added);
}

/** Where a filter belongs in a piece. */
interface Place {
  readonly targets: readonly Selector[];
  /** Whether anything in the piece has the label, and the value. */
  readonly label: boolean;
  readonly value: boolean;
}
const NOWHERE: Place = { targets: [], label: false, value: false };

class Placing {
  readonly #w: Work;
  readonly #label: string;
  /** null: any, for a pattern. */
  readonly #value: string | null;
  readonly #not: boolean;
  /** The query has several selectors, so nothing is written on a guess. */
  readonly #several: boolean;

  constructor(w: Work, label: string, value: string | null, not: boolean) {
    this.#w = w;
    this.#label = label;
    this.#value = value;
    this.#not = not;
    this.#several = w.selectors.length > 1;
  }

  #has(s: Selector): boolean {
    const known = hasLabel(s, this.#label, this.#w.facts);
    if (known === null && this.#several) refuse('labelsUnknown');
    return known ?? true;
  }

  /** Whether a selector has series with any of these values. */
  #found(s: Selector, values: readonly string[]): boolean {
    const counts = values.map((v) => this.#w.facts.seriesWith(s.index, this.#label, v));
    if (counts.some((c) => c !== null && c > 0)) return true;
    if (counts.includes(null)) {
      if (this.#several) refuse('labelsUnknown');
      return true;
    }
    return false;
  }

  /** The values asked for on a selector once the new one is there. */
  #next(s: Selector): string[] {
    const { values } = askedOf(s, this.#label);
    return this.#value === null ? [] : [...values, this.#value];
  }

  /** Whether anything of a selector is left without the values that are not to be. */
  #leaves(s: Selector): boolean {
    const { facts } = this.#w;
    const all = facts.seriesUnder(s.index, this.#label);
    const gone = [
      ...new Set([...askedOf(s, this.#label).not.flatMap((m) => m.values ?? []), this.#value]),
    ];
    const counts = gone.map((v) => (v === null ? 0 : facts.seriesWith(s.index, this.#label, v)));
    if (all === null || counts.includes(null)) {
      if (this.#several && this.#value !== null) refuse('labelsUnknown');
      return true;
    }
    return counts.reduce<number>((sum, c) => sum - (c ?? 0), all) > 0;
  }

  in(n: PromNode): Place {
    if (n.kind === 'selector') return this.#selector(n);
    if (n.kind === 'number') return NOWHERE;
    if (hasSides(n)) return this.#sides(n);
    const kids =
      n.kind === 'binary'
        ? [n.left, n.right]
        : n.kind === 'aggregate'
          ? [n.of]
          : n.kind === 'hand'
            ? n.inner
            : n.args;
    return kids.map((k) => this.in(k)).reduce(join, NOWHERE);
  }

  #selector(s: Selector): Place {
    if (!this.#has(s)) return NOWHERE;
    if (this.#value === null) return { targets: [s], label: true, value: true };
    const value = this.#not ? this.#leaves(s) : this.#found(s, [this.#value]);
    return { targets: [s], label: true, value };
  }

  #sides(n: Binary): Place {
    const l = this.in(n.left);
    const r = this.in(n.right);
    if (n.fn === 'and' || n.fn === 'unless') {
      if (n.fn === 'and' && l.label && r.label && this.#paired(n) && !r.value) refuse('wouldEmpty');
      return l;
    }
    if (n.fn === 'or') {
      if (this.#not) return join(l, r);
      if (l.value === r.value) return join(l, r);
      const [found, other] = l.value ? [l, n.right] : [r, n.left];
      this.#say('linesStay', other);
      return found;
    }
    if (n.group !== null) {
      const [many, one] = n.group.many === 'left' ? [l, r] : [r, l];
      const brought = n.group.labels?.names.includes(this.#label) === true;
      if (one.label && (brought || !many.label)) return one;
      if (many.label && one.label && this.#paired(n) && !one.value) refuse('wouldEmpty');
      return many;
    }
    if (l.label && r.label && this.#paired(n)) {
      if (this.#not || this.#value === null) return { ...join(l, r), value: l.value && r.value };
      const left = l.targets.flatMap((s) => this.#next(s));
      const meet = [...new Set(left)].some(
        (v) =>
          l.targets.some((s) => this.#found(s, [v])) && r.targets.some((s) => this.#found(s, [v])),
      );
      return { ...join(l, r), value: meet };
    }
    if (this.#not || l.value === r.value) return join(l, r);
    const [found, side] = l.value ? [l, n.left] : [r, n.right];
    this.#say('valueOnlyIn', side);
    return found;
  }

  #paired(n: Binary): boolean {
    return pairedBy(n, this.#label, this.#w.facts) ?? refuse('labelsUnknown');
  }

  #say(key: 'linesStay' | 'valueOnlyIn', side: PromNode): void {
    const metric = selectorsIn(side)[0]?.metric;
    this.#w.say(key, { label: this.#label, ...(metric == null ? {} : { metric }) });
  }

  /** Refuses a filter on one side whose lines would find no partner on the other. */
  checkPartners(s: Selector): void {
    let child: PromNode = s;
    for (let n = this.#w.parents.get(s); n !== undefined; child = n, n = this.#w.parents.get(n)) {
      if (!hasSides(n) || n.fn === 'or' || n.fn === 'unless') continue;
      if (this.#value === null || this.#not || !this.#paired(n)) continue;
      const other = this.in(child === n.left ? n.right : n.left);
      const next = this.#next(s);
      if (other.label && !other.targets.some((t) => this.#found(t, next))) refuse('wouldEmpty');
    }
  }
}

const join = (a: Place, b: Place): Place => ({
  targets: [...a.targets, ...b.targets],
  label: a.label || b.label,
  value: a.value || b.value,
});

/** The selectors that a filter on `label` is written on. */
function placesOf(
  w: Work,
  label: string,
  value: string | null,
  not: boolean,
  at: number | undefined,
): readonly Selector[] {
  const placing = new Placing(w, label, value, not);
  const chosen = at === undefined ? null : w.selector(at);
  const place = placing.in(chosen ?? w.root);
  if (!place.label) refuse('noLabel');
  if (!place.value) refuse('wouldEmpty');
  if (chosen !== null) placing.checkPartners(chosen);
  return place.targets;
}

const scopeOf = (w: Work, at: number | undefined): readonly Selector[] =>
  at === undefined ? w.selectors : [w.selector(at)];

export interface ValueEdit {
  readonly do: 'value';
  readonly label: string;
  readonly value: string;
  readonly not: boolean;
  readonly at?: number;
}

export function editValue(w: Work, e: ValueEdit): void {
  const { label, value, not } = e;
  if (label === '__name__') refuse('hand');
  // Without a metric, filters narrow the metrics.
  w.begin();
  const held = scopeOf(w, e.at).filter((s) => holds(s, label, value, not));
  if (held.length > 0) {
    w.change((d) => {
      for (const s of held) writeValue(w, d, s, label, value, not, false);
    });
    checkLeft(w.facts, w, label, held);
    return;
  }
  const targets = placesOf(w, label, value, not, e.at);
  w.change((d) => {
    for (const s of targets) writeValue(w, d, s, label, value, not, true);
  });
}

/** Values that stay when one is taken off must still have series, as far as that is known. */
function checkLeft(facts: Facts, w: Work, label: string, held: readonly Selector[]): void {
  for (const { index } of held) {
    const s = w.selector(index);
    const { values } = askedOf(s, label);
    if (values.length > 0 && values.every((v) => facts.seriesWith(index, label, v) === 0))
      refuse('wouldEmpty');
  }
}

export interface PatternEdit {
  readonly do: 'pattern';
  readonly label: string;
  readonly how: 'contains' | 'starts' | 'ends' | 'matches' | 'has' | 'hasNot';
  readonly text: string;
  readonly not: boolean;
  readonly at?: number;
}

function patternOf(e: PatternEdit): string {
  const plain = listPattern([e.text]);
  switch (e.how) {
    case 'contains':
      return `.*${plain}.*`;
    case 'starts':
      return `${plain}.*`;
    case 'ends':
      return `.*${plain}`;
    default:
      return e.text;
  }
}

export function editPattern(w: Work, e: PatternEdit): void {
  const { label } = e;
  if (label === '__name__') refuse('hand');
  // Without a metric, filters narrow the metrics.
  w.begin();
  if (e.how === 'has' || e.how === 'hasNot') {
    editThere(w, e, (e.how === 'has') !== e.not);
    return;
  }
  if (e.text === '') refuse('same');
  const condition: Condition = { op: e.not ? '!~' : '=~', value: patternOf(e) };
  const same = (m: Matcher) =>
    m.label === label && !m.variable && m.op === condition.op && m.value === condition.value;
  const held = scopeOf(w, e.at).filter((s) => s.matchers.some(same));
  const targets = held.length > 0 ? held : placesOf(w, label, null, e.not, e.at);
  w.change((d) => {
    for (const s of targets) {
      const gone = s.matchers.filter(same).map((m) => [m, null] as const);
      writeMatchers(w, d, s, new Map(gone), held.length > 0 ? [] : [{ label, condition }]);
    }
  });
}

/** Whether the label is there at all, or missing. */
function editThere(w: Work, e: PatternEdit, there: boolean): void {
  const { label } = e;
  const isIt = (m: Matcher) =>
    m.label === label && m.values?.length === 1 && m.values[0] === '' && isPositive(m.op) !== there;
  const held = scopeOf(w, e.at).filter((s) => s.matchers.some(isIt));
  if (held.length > 0) {
    w.change((d) => {
      for (const s of held)
        writeMatchers(w, d, s, new Map(s.matchers.filter(isIt).map((m) => [m, null])), []);
    });
    return;
  }
  const targets = placesOf(w, label, null, there, e.at);
  w.change((d) => {
    for (const s of targets) {
      const a = askedOf(s, label);
      if (a.all.some((m) => m.variable || m.value === null)) refuse('hand');
      const condition = conditionOf([''], there);
      if (there && a.values.some((v) => v !== '')) {
        // It is one of these already; only "or missing" goes.
        const left = a.values.filter((v) => v !== '');
        const changed = a.is.map((m, k) => [m, k === 0 ? conditionOf(left, false) : null] as const);
        if (a.values.includes('')) writeMatchers(w, d, s, new Map(changed), []);
        continue;
      }
      const goes = there ? a.is : a.all;
      if (goes.some((m) => m.value !== '')) w.say('valuesWent', { label });
      const changed = new Map<Matcher, Condition | null>(goes.map((m) => [m, null]));
      const [first] = goes;
      if (first !== undefined) changed.set(first, condition);
      writeMatchers(w, d, s, changed, first === undefined ? [{ label, condition }] : []);
    }
  });
}

export interface ClearEdit {
  readonly do: 'clearLabel';
  readonly label: string;
  readonly at?: number;
}

export function clearLabel(w: Work, e: ClearEdit): void {
  w.change((d) => {
    for (const s of scopeOf(w, e.at)) {
      const mine = s.matchers.filter((m) => m.label === e.label && m.label !== '__name__');
      if (mine.length > 0) writeMatchers(w, d, s, new Map(mine.map((m) => [m, null])), []);
    }
  });
}
