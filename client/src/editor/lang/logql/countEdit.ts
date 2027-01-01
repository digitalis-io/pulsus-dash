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
  addsUp,
  errorsOf,
  groupOf,
  isName,
  isRange,
  isTop,
  looksAtErrors,
  measureOf,
  NO_FIELD,
  readCount,
  type CountReading,
  type Grouping,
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
  type FieldSource,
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
  | { readonly do: 'top'; readonly top: Top | null };

export type CountRefusal =
  | Refusal
  /** There are several lists of lines, and nobody can tell which is meant. */
  | 'several'
  /** Lines alone have no highest: choose what to count first. */
  | 'no-count'
  /** Every line would be a curve of its own: choose a label to group by first. */
  | 'ungrouped'
  /** The source forgets the label that it took the number of, so a sum has nothing to group by. */
  | 'own-number'
  /** Not a whole number from 1 to 1000. */
  | 'top';

/** What was set for the person and not by them. It goes along with what it was set for. */
export interface SetForYou {
  /** Counting by rate, since lines can't be grouped. */
  readonly rate: boolean;
  /** The labels with many values that the ten highest were set for. */
  readonly top: readonly string[];
}

/** What only edits need to know of the edits before. */
export interface Made {
  /** How many stages at the end of the lines are there for the count. */
  readonly own: number;
  /** The query came as a text, so these may be a person's. */
  readonly typed: boolean;
  /** Where the fields are that presses grouped by, or took a number of. */
  readonly fields: Readonly<Record<string, FieldSource>>;
}

/** A query, with what is known of how it was made. Only the text, once a person has changed that. */
export interface CountWritten {
  readonly text: string;
  readonly added: readonly FieldParser[];
  readonly set: SetForYou;
  readonly made: Made;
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
const NOTHING: SetForYou = { rate: false, top: [] };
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

/** The functions that take a `by` of their own. */
const GROUPED = new Set(
  (
    'avg_over_time min_over_time max_over_time quantile_over_time stddev_over_time stdvar_over_time first_over_time ' +
    'last_over_time'
  ).split(' '),
);

interface Ending {
  readonly text: string;
  /** How many of its stages deal with the lines. */
  readonly own: number;
}

/** The stages before the range, for a function over these lines. `names`: null when nothing says what the curves are of. */
function endingOf(part: Part, names: readonly string[] | null, m: Measure): Ending {
  const { stages } = part.lines;
  const { stay } = errorsOf(stages);
  if (!ofNumber(m)) {
    // With any stage the lines may have fields of their own, each a series for the source to add up.
    const keep = stages.length === 0 || names === null ? '' : keepText(names);
    const drop = stay || keep !== '' ? DROP : '';
    return { text: drop + keep, own: count(drop, keep) };
  }
  const drop = stay && !leavesOut(part) ? DROP : '';
  const keep = names === null ? '' : keepText([...new Set([...names, m.field])]);
  const field = m.as === 'number' ? m.field : `${m.as}(${m.field})`;
  return { text: `${drop}${keep} | unwrap ${field}${CLEAN}`, own: count(drop, keep) };
}

/** The lines with an error are left out after the number, those that a parser can't read among them: a person wrote it so. */
const leavesOut = ({ number, clean, guard, after, lines }: Part): boolean =>
  number !== null &&
  !guard?.drop &&
  (clean !== null || after.some(looksAtErrors)) &&
  errorsOf(lines.stages).stay;

const count = (...texts: readonly string[]) => texts.filter((t) => t !== '').length;

class Counter {
  #r: CountReading | null;
  added: readonly FieldParser[];
  set: SetForYou;
  made: Made;
  readonly changes: Changes;
  readonly #options: CountEditOptions;

  constructor(query: string | CountWritten, options: CountEditOptions) {
    const text = typeof query === 'string' ? query : query.text;
    if (typeof query === 'string') {
      this.#r = readCount(text);
      const guard = this.#r.parts[0]?.guard;
      this.added = [];
      this.set = NOTHING;
      this.made = {
        own: guard ? count(textOf(text, guard.drop), textOf(text, guard.keep)) : 0,
        // No person writes this name.
        typed: guard !== null && guard?.keep?.names.includes(NO_FIELD) !== true,
        fields: {},
      };
    } else {
      this.#r = readCount(text, query.made.own);
      this.added = query.added;
      this.set = query.set;
      this.made = query.made;
    }
    this.changes = new Changes(text);
    this.#options = options;
  }

  /** `own`: how many stages the lines then end in for the count. */
  #apply(splices: readonly Splice[], own = this.made.own): void {
    const real = splices.filter((s) => s.from !== s.to || s.insert !== '');
    if (real.length === 0) return;
    this.changes.apply(real);
    this.made = { ...this.made, own };
    this.#r = null;
  }

  /** The text as it is now, read when somebody asks. */
  get r(): CountReading {
    return (this.#r ??= readCount(this.changes.text, this.made.own));
  }

  #know(f: FieldRef): void {
    this.made = { ...this.made, fields: { ...this.made.fields, [f.name]: f.source } };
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

  /**
   * Something round the lines reads a field that a parser may find. `added`: one that an edit added; what was read before that
   * didn't come from it.
   */
  #holds(part: Part, added: boolean): boolean {
    if (this.r.kind === 'lines' || this.r.kind === 'empty') return false;
    const names = curvesOf(part);
    if (names === null || part.after.length > 0) return true;
    const { fields } = this.made;
    return [...names, ...(part.number === null ? [] : [part.number.field])].some((name) => {
      const source = Object.hasOwn(fields, name) ? fields[name] : undefined;
      return source === undefined ? !added : source === 'line' || source === 'query';
    });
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
    const isParser =
      e.do === 'remove' &&
      lines.stages.some((s) => s.kind === 'parser' && s.from === e.at.from && s.to === e.at.to);
    const options = { ...this.#options, held: this.#holds(part, !isParser) };
    const { splices, added } = planEdit(lines, this.added, e, options);
    this.added = added;
    this.#apply(splices);
    if (this.r.kind === 'lines' || this.r.kind === 'empty' || splices.length === 0) return;
    const now = this.#part();
    const names = curvesOf(now);
    const more = now.lines.stages.filter((s) => s.kind === 'parser').length > parsers;
    // Each field that a new parser finds would part the curves further.
    if (more && names === null) {
      const typed = now.call === null || now.across !== null;
      throw new NoCount(typed ? 'by-hand' : 'ungrouped');
    }
    const { stay, risks } = errorsOf(now.lines.stages);
    // Dropping the errors would bring back the lines that were left out for them.
    if (leavesOut(part)) return;
    if (stay && (!before.stay || risks > before.risks)) this.#protect(now, names);
  }

  /** There can be lines now that can't be read. What is added up has one curve for each group, else there could be many. */
  #protect(part: Part, names: readonly string[] | null): void {
    const { guard, number } = part;
    if (guard?.drop) return;
    const keep = number === null && names !== null && addsUp(part) ? keepText(names) : '';
    this.#apply([at(endOf(part), DROP + keep)], this.made.own + count(DROP, keep));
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
    if (this.#rename(part, m)) return;
    // What stands after the number is a person's, and has no place in another form.
    if (part.after.length > 0) throw new Refused('by-hand');
    if (
      part.across !== null &&
      (part.across.fn !== 'sum' || part.across.group?.how === 'without')
    ) {
      throw new Refused('by-hand');
    }
    if (part.across === null && part.call?.group?.how === 'without') throw new Refused('by-hand');
    // With `sum` round it, whatever it adds up: one curve for each group.
    const outer = part.across === null ? null : (part.across.group?.names ?? []);
    const names = part.call === null ? [] : (outer ?? curvesOf(part));
    if (ofNumber(m) && field !== undefined) {
      this.#inside({ do: 'find', field });
      this.#know(field);
    }
    this.#compose(m, names);
  }

  /** Another function of the same kind: only its name changes, and the number before the lines. */
  #rename({ call, across, number, lines }: Part, m: Measure): boolean {
    if (call === null || (number === null) === ofNumber(m)) return false;
    const adds = !ofNumber(m) || m.of === 'sum';
    // The name alone would change what the numbers add up to.
    if (across === null ? adds && call.group !== null : !adds || across.fn !== 'sum') return false;
    const param = m.of === 'quantile' ? numberText(m.at) : null;
    if (ofNumber(m)) {
      if (number?.field !== m.field || number.as !== m.as) return false;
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
    const ending = endingOf(part, names, m);
    const first = lines.selector?.from ?? 0;
    const last = endOf(part);
    const window = range?.text ?? this.#options.range ?? STEP;
    if (!isRange(window)) throw new Refused('number');
    if (m.of === 'sum' && names?.includes(m.field) === true) throw new NoCount('own-number');
    const by = byText(names ?? []);
    const summed = names !== null && (!ofNumber(m) || m.of === 'sum');
    const param = m.of === 'quantile' ? `${numberText(m.at) ?? ''}, ` : '';
    const head = `${summed ? `sum${by}(` : ''}${fnOf(m)}(${param}`;
    const tail = `${ending.text} [${window}])${summed ? ')' : by.trimEnd()}`;
    const outer = across ?? call;
    const from = Math.min(outer?.from ?? first, first);
    const to = Math.max(outer?.to ?? last, outer?.group?.to ?? last);
    this.#apply(
      [
        { from, to: first, insert: head },
        { from: last, to, insert: tail },
      ],
      ending.own,
    );
  }

  /** Lines again: everything round them goes, what is written by hand as well. */
  #back(part: Part): void {
    if (this.r.kind === 'lines' || this.r.kind === 'empty') return;
    if (part.after.length > 0) throw new Refused('by-hand');
    const { from, to } = this.r.at;
    // Stages that may be a person's stay.
    const end = this.made.typed ? (part.guard?.to ?? endOf(part)) : endOf(part);
    this.#apply([cut(from, part.lines.selector?.from ?? from), cut(end, to)], 0);
    this.set = NOTHING;
    this.made = { own: 0, typed: false, fields: {} };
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
    const { call, across, number } = this.#counted();
    if (number?.field === field.name && (across !== null || !GROUPED.has(call.fn))) {
      throw new NoCount('own-number');
    }
    if (!isName(field.name)) throw new Refused('name');
    this.#inside({ do: 'find', field });
    this.#know(field);
    this.#addName(field.name);
    const { top } = this.set;
    if (many && (this.r.top === null || top.length > 0)) {
      if (this.r.top === null) this.#top(MANY);
      this.set = { ...this.set, top: [...top, field.name] };
    }
  }

  #addName(name: string): void {
    const { call, across, guard } = this.#counted();
    const splices: Splice[] = [];
    const group = groupOf(this.#part());
    const last = group?.items.at(-1);
    if (group !== null) {
      splices.push(last === undefined ? at(group.to - 1, name) : at(last.to, `, ${name}`));
    } else if (across !== null) {
      const { nameAt, open } = across;
      const by = byText([name]);
      splices.push(at(nameAt.to, open > nameAt.to ? by.trimEnd() : by));
    } else if (GROUPED.has(call.fn)) splices.push(at(call.to, byText([name]).trimEnd()));
    else if (call.fn === 'absent_over_time') throw new Refused('by-hand');
    else splices.push(at(call.from, `sum${byText([name])}(`), at(call.to, ')'));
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
    if (name !== undefined && group.how === 'without') throw new Refused('by-hand');
    if (name !== undefined && !group.names.includes(name)) return;
    const gone = name === undefined ? group.names : [name];
    const left = group.names.filter((n) => !gone.includes(n));
    const { rate, top } = this.set;
    if (left.length === 0 && rate && measureOf(part, this.changes.text)?.of === 'rate') {
      this.#back(part);
      return;
    }
    const splices = left.length === 0 ? this.#noGroup(part, group) : cutItems(group, gone);
    const { guard, number } = part;
    let { own } = this.made;
    // A condition after the number may need the label, which `keep` then takes away.
    if (guard?.keep && part.after.some((s) => gone.some((n) => mentions(s, n)))) {
      throw new Refused('by-hand');
    }
    if (guard?.keep && group.how === 'by') {
      const field = number?.field;
      const names = guard.keep.names.filter((n) => n === field || !gone.includes(n));
      if (names.length < guard.keep.names.length) splices.push(...this.#keep(guard.keep, names));
    } else if (number !== null && left.length === 0 && part.across === null && !guard?.keep) {
      // Without a group there would be a curve for each set of labels. Conditions after the number may need one that goes.
      if (part.after.length > 0) throw new Refused('by-hand');
      own++;
      splices.push(at(guard?.to ?? endOf(part), keepText([number.field])));
    }
    this.#apply(splices, own);
    const many = top.filter((n) => !gone.includes(n));
    this.set = { ...this.set, top: many };
    if (many.length === 0 && top.length > 0) this.#top(null);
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
    const labels = this.set.top;
    this.set = { ...this.set, top: [] };
    if (top === null) {
      if (old === null) return;
      const outer = part.across ?? part.call;
      const end = Math.max(outer.to, outer.group?.to ?? 0);
      this.#apply([cut(old.call.from, outer.from), cut(end, old.call.to)]);
      // All of its values would be too many.
      for (const label of labels) this.#ungroup(label);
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

/** The labels that each curve is one for, with all its lines taken together; null when other labels part the lines too. */
function curvesOf(part: Part): readonly string[] | null {
  const group = groupOf(part);
  if (group?.how === 'without' || (part.across !== null && !addsUp(part))) return null;
  if (group !== null) return group.names;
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

/** Cuts names out of a group that keeps others, each with the comma that joins it. */
function cutItems({ items, names }: Grouping, gone: readonly string[]): Splice[] {
  let kept: Span | null = null;
  return items.flatMap((item, k) => {
    if (!gone.includes(names[k] ?? '')) {
      kept = item;
      return [];
    }
    return [
      kept === null
        ? cut(item.from, items[k + 1]?.from ?? item.to)
        : cut(items[k - 1]?.to ?? item.from, item.to),
    ];
  });
}

const textOf = (text: string, at: Span | null): string =>
  at === null ? '' : text.slice(at.from, at.to);

const isInside = (e: CountEdit): e is Edit =>
  e.do !== 'measure' && e.do !== 'group' && e.do !== 'ungroup' && e.do !== 'top';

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
  const list = 'do' in edits ? [edits] : edits;
  const order = (e: CountEdit) => (isInside(e) ? rank(e) : 3);
  const c = new Counter(query, options);
  const selected = c.selects();
  try {
    for (const e of list.toSorted((a, b) => order(a) - order(b))) c.run(e);
    // What is round the lines doesn't change what they select.
    const same = selected && !list.some(isInside);
    if (!same && !c.selects() && (selected || list.some((e) => !isInside(e) || asksMore(e)))) {
      throw new Refused('needs-label');
    }
  } catch (e) {
    if (e instanceof Refused || e instanceof NoCount) return { ok: false, reason: e.reason };
    throw e;
  }
  const { text } = c.changes;
  return { ok: true, text, ...c.changes.result(), added: c.added, set: c.set, made: c.made };
}
