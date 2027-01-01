/**
 * Edits of a log query by a press, those that count and group among them (T09-027). Each changes its own stretch of the text
 * and keeps the rest to the letter, or is refused with a reason. Edits of the lines are those of `edit.ts`, within a count as
 * without one.
 *
 * One line that can't be read is enough for the source to refuse a count, so the text deals with these lines as soon as there
 * can be any: lines are counted without their errors, and of a number only the lines that have one are taken.
 */
import { Changes, type Span, type Splice } from '../change';
import {
  errorsOf,
  groupOf,
  isName,
  isRange,
  isTop,
  measureOf,
  NO_FIELD,
  readCount,
  unreadOf,
  type CountReading,
  type Measure,
  type Part,
  type Top,
} from './counting';
import {
  asksMore,
  planEdit,
  rank,
  Refused,
  type Edit,
  type EditOptions,
  type FieldParser,
  type FieldRef,
  type Inner,
  type Refusal,
} from './edit';
import { numberText } from './literals';
import { selects, unitsOf } from './read';

export type CountEdit =
  | Edit
  /** What is counted; null for the lines themselves. `field` of a number: where it is. */
  | { readonly do: 'measure'; readonly measure: Measure | null; readonly field?: FieldRef }
  /** One curve for each value. Of lines: of their rate. `many`: it has so many values that only the ten highest are shown. */
  | { readonly do: 'group'; readonly field: FieldRef; readonly many?: boolean }
  /** No longer for each value of this label; without `name`, of none. */
  | { readonly do: 'ungroup'; readonly name?: string }
  | { readonly do: 'top'; readonly top: Top | null }
  /** Of a count that one unreadable line is enough to refuse: deals with these lines as a count made here does. */
  | { readonly do: 'protect' };

export type CountRefusal =
  | Refusal
  /** There are several lists of lines, and nobody can tell which is meant. */
  | 'several'
  /** Lines alone have no highest: choose what to count first. */
  | 'no-count'
  /** Every line would be a curve of its own: choose a label to group by first. */
  | 'ungrouped'
  /** Not a whole number from 1 to 1000. */
  | 'top';

/** What was set for the person and not by them. It goes along with what it was set for. */
export interface SetForYou {
  /** Counting by rate, since lines can't be grouped. */
  readonly rate: boolean;
  /** The label with many values that the ten highest were set for. */
  readonly top: string | null;
}

/** A query, with what is known of how it was made. Only the text, once a person has changed that. */
export interface CountWritten {
  readonly text: string;
  readonly added: readonly FieldParser[];
  readonly set: SetForYou;
}

export interface CountEdited extends CountWritten {
  readonly ok: true;
  /** What to replace in the text before, in its order; none when the query said so already. */
  readonly splices: readonly Splice[];
  /** The same in the new text, to light up. */
  readonly stretches: readonly Span[];
}

export type CountEditResult = CountEdited | { readonly ok: false; readonly reason: CountRefusal };

export interface CountEditOptions extends EditOptions {
  /** What a new function looks back over. */
  readonly range?: string | undefined;
}

class NoCount extends Error {
  readonly reason: CountRefusal;
  constructor(reason: CountRefusal) {
    super(reason);
    this.reason = reason;
  }
}

const MANY: Top = { which: 'top', n: 10 };
const NOTHING: SetForYou = { rate: false, top: null };
const STEP = '$__interval';
const DROP = ' | drop __error__, __error_details__';

const CLEAN = ' | __error__=""';

const COUNTS = { lines: 'count_over_time', rate: 'rate' } as const;
const NUMBERS = {
  avg: 'avg_over_time',
  min: 'min_over_time',
  max: 'max_over_time',
  sum: 'sum_over_time',
  quantile: 'quantile_over_time',
} as const;

type NumberMeasure = Extract<Measure, { readonly field: string }>;
const ofNumber = (m: Measure): m is NumberMeasure => 'field' in m;
const fnOf = (m: Measure): string => (ofNumber(m) ? NUMBERS[m.of] : COUNTS[m.of]);
const at = (place: number, insert: string): Splice => ({ from: place, to: place, insert });
const cut = (from: number, to: number): Splice => ({ from, to, insert: '' });
const keepText = (names: readonly string[]) =>
  ` | keep ${names.length === 0 ? NO_FIELD : names.join(', ')}`;
const byText = (names: readonly string[]) =>
  names.length === 0 ? '' : ` by (${names.join(', ')}) `;

const sameMeasure = (a: Measure | null, b: Measure | null): boolean =>
  a === b ||
  (a !== null &&
    b !== null &&
    a.of === b.of &&
    (!ofNumber(a) || !ofNumber(b) || (a.field === b.field && a.as === b.as)) &&
    (a.of !== 'quantile' || b.of !== 'quantile' || a.at === b.at));

/** The stages before the range, for a function over these lines. `names`: null when nothing says what the curves are of. */
function guardText(part: Part, names: readonly string[] | null, m: Measure): string {
  const drop = errorsOf(part.lines.stages) === 'stay' ? DROP : '';
  if (!ofNumber(m)) return drop === '' || names === null ? drop : drop + keepText(names);
  const keep = names === null ? '' : keepText([...new Set([...names, m.field])]);
  const field = m.as === 'number' ? m.field : `${m.as}(${m.field})`;
  return `${drop}${keep} | unwrap ${field}${CLEAN}`;
}

class Counter {
  r: CountReading;
  added: readonly FieldParser[];
  set: SetForYou;
  readonly changes: Changes;
  readonly #options: CountEditOptions;

  constructor(query: CountWritten, options: CountEditOptions) {
    this.r = readCount(query.text);
    this.added = query.added;
    this.set = query.set;
    this.changes = new Changes(query.text);
    this.#options = options;
  }

  #apply(splices: readonly Splice[]): void {
    const real = splices.filter((s) => s.from !== s.to || s.insert !== '');
    if (real.length === 0) return;
    this.changes.apply(real);
    this.r = readCount(this.changes.text);
  }

  /** The one list of lines. */
  #part(): Part {
    const { kind, parts } = this.r;
    const [part] = parts;
    if (kind === 'several') throw new NoCount('several');
    if (part === undefined) throw new Refused('by-hand');
    return part;
  }

  /** The same, if its function can be changed. */
  #counted(): Part & { readonly call: NonNullable<Part['call']> } {
    const part = this.#part();
    if (this.r.kind === 'empty') throw new Refused('needs-label');
    if (part.call === null || this.r.kind !== 'count') throw new Refused('by-hand');
    return { ...part, call: part.call };
  }

  /** Something round the lines reads a field that a parser may have found. */
  #holds(part: Part): boolean {
    if (this.r.kind === 'lines' || this.r.kind === 'empty') return false;
    const names = curvesOf(part);
    if (names === null) return true;
    const read = part.number === null ? names : [...names, part.number.field];
    return read.some((name) => this.#options.labels?.includes(name) !== true);
  }

  run(e: CountEdit): void {
    switch (e.do) {
      case 'measure':
        this.#measure(e.measure, e.field);
        this.set = { ...this.set, rate: false };
        return;
      case 'group':
        this.#group(e.field, e.many === true);
        return;
      case 'ungroup':
        this.#ungroup(e.name);
        return;
      case 'top':
        this.#top(e.top);
        return;
      case 'protect':
        this.#deal();
        return;
      default:
        this.#inside(e);
    }
  }

  // --- the lines ---

  #inside(e: Edit | Inner): void {
    const part = this.#part();
    if ('field' in e && e.do !== 'find' && part.after.some((s) => mentions(s, e.field.name))) {
      throw new Refused('by-hand');
    }
    if (e.do === 'remove') {
      const k = part.after.findIndex((s) => s.from === e.at.from && s.to === e.at.to);
      if (k >= 0) {
        const own = part.after[k - 1] ?? part.clean ?? part.number;
        this.#apply([cut(own?.to ?? e.at.from, e.at.to)]);
        return;
      }
    }
    const { lines } = part;
    const before = errorsOf(lines.stages);
    const parsers = lines.stages.filter((s) => s.kind === 'parser').length;
    const options = { ...this.#options, held: this.#holds(part) };
    const { splices, added } = planEdit(lines, this.added, e, options);
    this.added = added;
    this.#apply(splices);
    if (this.r.kind === 'lines' || this.r.kind === 'empty' || splices.length === 0) return;
    const now = this.#part();
    const after = errorsOf(now.lines.stages);
    const names = curvesOf(now);
    const more = now.lines.stages.filter((s) => s.kind === 'parser').length > parsers;
    // Each field that a new parser finds would part the curves further.
    if (more && names === null) {
      throw new NoCount(now.call === null ? 'by-hand' : 'ungrouped');
    }
    if (before !== 'stay' && after === 'stay') this.#protect(now, names);
    else if (before === 'stay' && after === 'none') this.#expose(now, names);
  }

  /** There can be lines now that can't be read. */
  #protect({ lines, guard, number }: Part, names: readonly string[] | null): void {
    if (guard?.drop) return;
    const end = lines.stages.at(-1)?.to ?? lines.selector?.to ?? 0;
    this.#apply([at(end, DROP + (number === null && names !== null ? keepText(names) : ''))]);
  }

  #deal(): void {
    const part = this.#part();
    const { number, clean, call } = part;
    if (call === null || unreadOf(part) !== 'refused') return;
    if (number !== null && clean === null) this.#apply([at(number.to, CLEAN)]);
    if (errorsOf(part.lines.stages) === 'stay') this.#protect(this.#part(), curvesOf(part));
  }

  /** There can't be any more: what stands there against them goes, if it is as it is written here. */
  #expose({ lines, guard, number }: Part, names: readonly string[] | null): void {
    if (!guard?.drop) return;
    const from = lines.stages.at(-1)?.to ?? lines.selector?.to ?? 0;
    const text = this.changes.text;
    const own = DROP + (number === null && names !== null ? keepText(names) : '');
    const to = number === null ? guard.to : guard.drop.to;
    if (text.slice(from, to) === own) this.#apply([cut(from, to)]);
  }

  // --- the function ---

  #measure(m: Measure | null, field: FieldRef | undefined): void {
    const part = this.#part();
    if (m === null) {
      this.#back(part);
      return;
    }
    const { kind } = this.r;
    if (kind === 'empty') throw new Refused('needs-label');
    if (kind === 'lines') this.#areLines(part);
    else this.#counted();
    if (sameMeasure(measureOf(part, this.changes.text), m)) return;
    if (ofNumber(m)) {
      if (!isName(m.field)) throw new Refused('name');
      if (m.of === 'quantile' && !(m.at >= 0 && m.at <= 1)) throw new Refused('number');
      // Where another number is has to be known.
      const known = field ?? { name: part.number?.field };
      if (known.name !== m.field) throw new Refused('name');
    }
    if (part.call !== null && (part.number === null) !== ofNumber(m) && this.#rename(part, m))
      return;
    // What stands after the number is a person's, and has no place in another form.
    if (part.after.length > 0) throw new Refused('by-hand');
    if (
      part.across !== null &&
      (part.across.fn !== 'sum' || part.across.group?.how === 'without')
    ) {
      throw new Refused('by-hand');
    }
    if (part.across === null && part.call?.group?.how === 'without') throw new Refused('by-hand');
    const names = part.call === null ? [] : curvesOf(part);
    if (ofNumber(m) && field !== undefined) this.#inside({ do: 'find', field });
    this.#compose(m, names);
  }

  /** Another function of the same kind: only its name changes, and the number before the lines. */
  #rename({ call, across, number, lines }: Part, m: Measure): boolean {
    if (call === null) return false;
    const param = m.of === 'quantile' ? numberText(m.at) : null;
    if (ofNumber(m)) {
      if (number?.field !== m.field || number.as !== m.as) return false;
      // Only the sum is grouped from outside.
      if ((m.of === 'sum') !== (call.fn === NUMBERS.sum) && (across ?? call.group) !== null) {
        return false;
      }
    }
    const splices: Splice[] = [];
    if (call.fn !== fnOf(m)) splices.push({ ...call.nameAt, insert: fnOf(m) });
    if (call.param !== null && param !== null) splices.push({ ...call.param, insert: param });
    else if (call.param !== null) splices.push(cut(call.param.from, lines.selector?.from ?? 0));
    else if (param !== null) splices.push(at(call.open + 1, `${param}, `));
    this.#apply(splices);
    return true;
  }

  /** Writes what stands round the lines anew; a top stays round it. */
  #compose(m: Measure, names: readonly string[] | null): void {
    const part = this.#part();
    const { call, across, lines, range } = part;
    const first = lines.selector?.from ?? 0;
    const last = lines.stages.at(-1)?.to ?? lines.selector?.to ?? 0;
    const window = range?.text ?? this.#options.range ?? STEP;
    if (!isRange(window)) throw new Refused('number');
    const by = byText(names ?? []);
    const summed = names !== null && (!ofNumber(m) || m.of === 'sum');
    const param = m.of === 'quantile' ? `${numberText(m.at) ?? ''}, ` : '';
    const head = `${summed ? `sum${by}(` : ''}${fnOf(m)}(${param}`;
    const tail = `${guardText(part, names, m)} [${window}])${summed ? ')' : by.trimEnd()}`;
    const outer = across ?? call;
    const from = Math.min(outer?.from ?? first, first);
    const to = Math.max(outer?.to ?? last, outer?.group?.to ?? last);
    this.#apply([
      { from, to: first, insert: head },
      { from: last, to, insert: tail },
    ]);
  }

  /** Lines again: everything round them goes, what is written by hand as well. */
  #back(part: Part): void {
    if (this.r.kind === 'lines' || this.r.kind === 'empty') return;
    if (part.after.length > 0) throw new Refused('by-hand');
    const { lines } = part;
    const { from, to } = this.r.at;
    this.#apply([
      cut(from, lines.selector?.from ?? from),
      cut(lines.stages.at(-1)?.to ?? lines.selector?.to ?? to, to),
    ]);
    this.set = NOTHING;
    this.#inside({ do: 'tidy' });
  }

  /** Refuses what can't be counted as it stands. */
  #areLines({ lines: { selector, stages } }: Part): void {
    if (selector === null) throw new Refused('needs-label');
    if (
      !selector.closed ||
      selector.items.some((m) => m.kind === 'hand') ||
      stages.some((s) => s.kind === 'hand')
    ) {
      throw new Refused('unfinished');
    }
    if (stages.some((s) => s.kind === 'other' && s.name === 'unwrap')) throw new Refused('by-hand');
    if (!selects(selector)) throw new Refused('needs-label');
  }

  // --- the curves ---

  #group(field: FieldRef, many: boolean): void {
    if (this.r.kind === 'lines' || this.r.kind === 'empty') {
      this.#measure({ of: 'rate' }, undefined);
      this.set = { ...this.set, rate: true };
    }
    const there = groupOf(this.#counted());
    if (there?.how === 'without') throw new Refused('by-hand');
    if (there?.names.includes(field.name) === true) return;
    if (!isName(field.name)) throw new Refused('name');
    if (curvesOf(this.#part()) === null && field.source === 'line') {
      // The parser comes together with what keeps its other fields out.
      this.#gather(field);
    } else {
      this.#inside({ do: 'find', field });
      this.#addName(field.name);
    }
    if (many && this.r.top === null) {
      this.#top(MANY);
      this.set = { ...this.set, top: field.name };
    }
  }

  /** Groups a count that has a curve for each set of labels so far. */
  #gather(field: FieldRef): void {
    const m = measureOf(this.#part(), this.changes.text);
    const { added, splices } = planEdit(
      this.#part().lines,
      this.added,
      { do: 'find', field },
      { ...this.#options, held: true },
    );
    if (splices.length === 0) {
      this.#addName(field.name);
      return;
    }
    if (m === null || this.#part().after.length > 0) throw new Refused('by-hand');
    this.added = added;
    this.#apply(splices);
    this.#compose(m, [field.name]);
  }

  #addName(name: string): void {
    const { call, across, number, guard } = this.#counted();
    const splices: Splice[] = [];
    const group = groupOf(this.#part());
    const last = group?.items.at(-1);
    if (group !== null) {
      splices.push(last === undefined ? at(group.to - 1, name) : at(last.to, `, ${name}`));
    } else if (across !== null) {
      const { nameAt, open } = across;
      const by = byText([name]);
      splices.push(at(nameAt.to, open > nameAt.to ? by.trimEnd() : by));
    } else if (number === null || call.fn === NUMBERS.sum) {
      splices.push(at(call.from, `sum${byText([name])}(`), at(call.to, ')'));
    } else splices.push(at(call.to, byText([name]).trimEnd()));
    const keep = guard?.keep;
    if (keep && !keep.names.includes(name)) {
      splices.push(...this.#keep(keep, [...keep.names.filter((n) => n !== NO_FIELD), name]));
    }
    this.#apply(splices);
  }

  /** The names after `keep`, as far as they change. */
  #keep(keep: Span, names: readonly string[]): Splice[] {
    const old = this.changes.text.slice(keep.from, keep.to);
    const head = /^\|\s*keep\s+/i.exec(old)?.[0] ?? '';
    const insert = names.length === 0 ? NO_FIELD : names.join(', ');
    const rest = old.slice(head.length);
    if (insert.startsWith(rest)) return [at(keep.to, insert.slice(rest.length))];
    return [{ from: keep.from + head.length, to: keep.to, insert }];
  }

  #ungroup(name: string | undefined): void {
    const part = this.#counted();
    const group = groupOf(part);
    if (group === null) return;
    const k = name === undefined ? -1 : group.names.indexOf(name);
    if (name !== undefined && group.how === 'without') throw new Refused('by-hand');
    if (name !== undefined && k < 0) return;
    const gone = name === undefined ? group.names : [name];
    const left = group.names.filter((n) => !gone.includes(n));
    const { rate, top } = this.set;
    if (left.length === 0 && rate && measureOf(part, this.changes.text)?.of === 'rate') {
      this.#back(part);
      return;
    }
    const splices = left.length === 0 ? this.#noGroup(part, group) : [cutItem(group.items, k)];
    const { guard, number } = part;
    if (guard?.keep && group.how === 'by') {
      const field = number?.field;
      const names = guard.keep.names.filter((n) => n === field || !gone.includes(n));
      if (names.length < guard.keep.names.length) splices.push(...this.#keep(guard.keep, names));
    } else if (number !== null && left.length === 0 && part.across === null && !guard?.keep) {
      // Without a group there would be a curve for each set of labels.
      splices.push(at(guard?.to ?? endOf(part), keepText([number.field])));
    }
    this.#apply(splices);
    if (top !== null && gone.includes(top)) {
      this.set = { ...this.set, top: null };
      this.#top(null);
    }
    this.#inside({ do: 'tidy' });
  }

  /** Takes the grouping out, with the spaces that joined it. */
  #noGroup({ across, call }: Part, group: Span): Splice[] {
    const outer = across ?? call;
    if (outer === null) return [];
    if (group.from > outer.to) return [cut(outer.to, group.to)];
    const one = this.changes.text.slice(group.to, outer.open) === ' ';
    return [cut(outer.nameAt.to, one ? outer.open : group.to)];
  }

  #top(top: Top | null): void {
    const { kind } = this.r;
    if (top !== null && !isTop(top.n)) throw new NoCount('top');
    if (kind === 'lines' || kind === 'empty') {
      if (top === null) return;
      throw new NoCount('no-count');
    }
    const part = this.#counted();
    const old = this.r.top;
    const label = this.set.top;
    this.set = { ...this.set, top: null };
    if (top === null) {
      if (old === null) return;
      const outer = part.across ?? part.call;
      const end = Math.max(outer.to, outer.group?.to ?? 0);
      this.#apply([cut(old.call.from, outer.from), cut(end, old.call.to)]);
      // All of its values would be too many.
      if (label !== null) this.#ungroup(label);
      return;
    }
    const fn = `${top.which}k`;
    if (old === null) {
      this.#apply([at(this.r.at.from, `${fn}(${top.n}, `), at(this.r.at.to, ')')]);
      return;
    }
    const splices: Splice[] = [];
    if (old.which !== top.which) splices.push({ ...old.call.nameAt, insert: fn });
    if (old.n !== top.n && old.call.param !== null) {
      splices.push({ ...old.call.param, insert: String(top.n) });
    }
    this.#apply(splices);
  }

  /** Whether the source takes the selector of each list of lines. */
  selects(): boolean {
    return this.r.parts.every((p) => selects(p.lines.selector));
  }
}

const endOf = ({ lines }: Part): number => lines.stages.at(-1)?.to ?? lines.selector?.to ?? 0;

/** The labels that tell the curves apart; null when all do, or nobody knows. */
function curvesOf(part: Part): readonly string[] | null {
  const group = groupOf(part);
  if (group !== null) return group.how === 'by' ? group.names : null;
  if (part.across !== null) return [];
  // With only the number kept, no label is left.
  const { guard, number } = part;
  return number !== null && guard?.keep?.names.every((n) => n === number.field) === true
    ? []
    : null;
}

const mentions = (s: Part['after'][number], name: string): boolean =>
  s.kind === 'hand' ||
  (s.kind === 'filter' && unitsOf(s.filter).some((u) => u.name === name || u.name === null));

/** One of a list, with the comma that joins it. */
function cutItem(items: readonly Span[], k: number): Splice {
  const [before, own, after] = [items[k - 1], items[k], items[k + 1]];
  if (own === undefined) return cut(0, 0);
  return before === undefined ? cut(own.from, after?.from ?? own.to) : cut(before.to, own.to);
}

const isInside = (e: CountEdit): e is Edit =>
  e.do !== 'measure' &&
  e.do !== 'group' &&
  e.do !== 'ungroup' &&
  e.do !== 'top' &&
  e.do !== 'protect';

/**
 * The query with the edits, all or none, as `editQuery` has it: give it the answer of the edit before as it is. It takes
 * queries for lines as well, and edits of their lines come out as there. Edits of the lines come first, the others in their
 * order.
 */
export function editCount(
  query: string | CountWritten,
  edits: CountEdit | readonly CountEdit[],
  options: CountEditOptions = {},
): CountEditResult {
  const before = typeof query === 'string' ? { text: query, added: [], set: NOTHING } : query;
  const list = 'do' in edits ? [edits] : edits;
  const order = (e: CountEdit) => (isInside(e) ? rank(e) : 3);
  const c = new Counter(before, options);
  const selected = c.selects();
  try {
    for (const e of list.toSorted((a, b) => order(a) - order(b))) c.run(e);
    if (!c.selects() && (selected || list.some((e) => !isInside(e) || asksMore(e)))) {
      throw new Refused('needs-label');
    }
  } catch (e) {
    if (e instanceof Refused || e instanceof NoCount) return { ok: false, reason: e.reason };
    throw e;
  }
  const { text } = c.changes;
  return { ok: true, text, ...c.changes.result(), added: c.added, set: c.set };
}
