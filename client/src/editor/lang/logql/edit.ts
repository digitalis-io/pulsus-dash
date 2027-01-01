/**
 * Edits of a log query by click (T09 §4.10). Each changes the smallest part of the text and keeps the rest as written,
 * and gives exactly what was asked for or is refused with a reason. Where a condition goes follows from where the field
 * is, as the server says it (T07-033): a stream label into the selector, structured metadata into a label filter, a
 * field in the text of the line after its parser; and always before a stage that takes the field away.
 */
import { Changes, type Splice } from '../change';
import { lacksPlace, placeIn, setIn } from './everything';
import { slotOf, writeLine, type LineAsk } from './lineTexts';
import { ANY_CASE, listPattern, numberKind, numberText, quote } from './literals';
import {
  changesLine,
  isPlainLine,
  isStageWord,
  readQuery,
  readsFields,
  selects,
  takesAway,
  unitsOf,
  type Condition,
  type Filter,
  type Hand,
  type LineFilter,
  type LogQuery,
  type Span,
  type Stage,
  type Unit,
} from './read';

export type FieldSource = 'label' | 'metadata' | 'query' | 'line';
export type FieldParser = 'json' | 'logfmt';

/** A field as the API's field routes name it. */
export interface FieldRef {
  readonly name: string;
  readonly source: FieldSource;
  /** Of a field in the line: every parser that finds it in some lines. */
  readonly parsers: readonly FieldParser[];
}

/** One end of a range: a number, or one with a unit such as `1.5s` or `10KB`. */
export interface Bound {
  readonly op: '>' | '>=' | '<' | '<=';
  readonly value: number | string;
}

export type Edit =
  /** The field has one of these values, whatever was asked of it before; with none, nothing is asked of it. */
  | {
      readonly do: 'only';
      readonly field: FieldRef;
      readonly values: readonly string[];
      /** In large or small letters. */
      readonly anyCase?: boolean;
    }
  /** The field has none of these. Taken off the values asked for, if it is one of several. */
  | {
      readonly do: 'not';
      readonly field: FieldRef;
      readonly values: readonly string[];
      readonly anyCase?: boolean;
    }
  /** The field is a number within all these bounds, or one of the values `or`, instead of the range and values before. */
  | {
      readonly do: 'range';
      readonly field: FieldRef;
      readonly bounds: readonly Bound[];
      readonly or?: readonly string[];
    }
  /** The line has each of these texts in it, or with `not` none. */
  | { readonly do: 'text'; readonly values: readonly string[]; readonly not?: boolean }
  /** The filter of the line at this place asks for this instead; with null a new one, behind those that are there. */
  | { readonly do: 'line'; readonly at: Span | null; readonly ask: LineAsk }
  /** The part at this place goes. */
  | { readonly do: 'remove'; readonly at: Span }
  /** The part at this place, turned into its opposite. */
  | { readonly do: 'negate'; readonly at: Span }
  /** The part at this place, with these values instead of its own; with none it goes. */
  | { readonly do: 'replace'; readonly at: Span; readonly values: readonly string[] };

export type Refusal =
  /** The query counts lines: it is changed in its text only. */
  | 'metric'
  /** It doesn't begin with a selector. */
  | 'by-hand'
  /** The selector isn't closed yet, or words that are no stage stand where the new one would go. */
  | 'unfinished'
  /** The database takes no query without a label that has a value: choose one first, or keep the last. */
  | 'needs-label'
  /** A stage takes the field away, and nothing before it can ask for it without changing what comes after. */
  | 'taken-away'
  /** No query can name the field. */
  | 'name'
  /** Not a number that a query can hold; it takes no negative ones. */
  | 'number'
  /** Nothing that can be changed so is at that place. */
  | 'no-part';

/** A query, with what is known of how it was made. */
export interface Written {
  readonly text: string;
  /** The parsers that edits added. They go again when nothing reads their fields; one that a person wrote stays. */
  readonly added: readonly FieldParser[];
}

/** Give it to the next `editQuery` as it is. */
export interface Edited extends Written {
  readonly ok: true;
  /** What to replace in the text before, in its order; none when the query said so already. */
  readonly splices: readonly Splice[];
  /** The same in the new text, to light up. */
  readonly stretches: readonly Span[];
}

export type EditResult = Edited | { readonly ok: false; readonly reason: Refusal };

export interface EditOptions {
  /**
   * The names that labels and metadata have, more rather than fewer. A field of the line that a stage takes away can only
   * be asked for when none of them has its name; without the list such an edit is refused.
   */
  readonly labels?: readonly string[] | undefined;
  /**
   * The query for the lines of everything. It is put into a query that lacks a place to look in, also when an edit takes the
   * last one away; the first *is* on a label takes it out again.
   */
  readonly everything?: string | undefined;
}

/** Thrown by `planEdit`. */
export class Refused extends Error {
  readonly reason: Refusal;
  constructor(reason: Refusal) {
    super(reason);
    this.reason = reason;
  }
}

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** A parser before these says nothing about the line after them. */
const NEW_LINE = new Set(['line_format', 'unpack']);
const OPPOSITE: Readonly<Record<string, string>> = { '=': '!=', '!=': '=', '=~': '!~', '!~': '=~' };
const STAGE_START = /^(?:\||![=~>]|#|\[)/;

const isUnfinished = (s: Stage | null | undefined) => s?.kind === 'hand' && !s.comment;
const lower = (v: string) => v.toLowerCase();
const same = (a: Span, b: Span) => a.from === b.from && a.to === b.to;
/** `op value` for any of the values, or none of them. */
function matching(not: boolean, values: readonly string[], anyCase: boolean): [string, string] {
  const [only = ''] = values;
  if (values.length === 1 && !anyCase) return [not ? '!=' : '=', quote(only)];
  return [not ? '!~' : '=~', quote((anyCase ? ANY_CASE : '') + listPattern(values))];
}

/** Values without repeats, all in small letters when their case doesn't matter. */
const unique = (values: readonly string[], anyCase = false) => {
  const seen = new Set<string>();
  return values.filter((v) => {
    const key = anyCase ? lower(v) : v;
    return !seen.has(key) && seen.add(key);
  });
};

/** What the stages up to some place have parsed. */
class Parsed {
  readonly #field: FieldRef;
  readonly #have = new Set<string>();

  constructor(field: FieldRef) {
    this.#field = field;
  }

  pass(s: Stage): void {
    if (s.kind !== 'parser' && s.kind !== 'other') return;
    if (NEW_LINE.has(s.name)) this.#have.clear();
    if (s.kind === 'parser' && s.fields === null) this.#have.add(s.name);
  }

  /** The parsers that the field still lacks here. */
  missing(): readonly FieldParser[] {
    if (this.#field.source !== 'line') return [];
    return this.#field.parsers.filter((p) => !this.#have.has(p));
  }
}

/** Where a field has the value that the lines show: from the stage `from` on, and before the stage `to` that takes it away. */
interface Life {
  readonly from: number;
  /** The number of stages when nothing takes it away. */
  readonly to: number;
  /** From this stage on something else has the name. */
  readonly other: number;
}

interface Found {
  readonly unit: Unit;
  /** It stands where the field is, after its parsers. */
  readonly works: boolean;
  /** It works, and it is where an edit would put it. */
  readonly home: boolean;
}

/** What a count round the query asks of it. */
export type Inner =
  /** The field is there at the end: its parsers are added when they are missing. */
  | { readonly do: 'find'; readonly field: FieldRef }
  /** The parsers that edits added go, if nothing reads their fields. */
  | { readonly do: 'tidy' };

interface PlanOptions extends EditOptions {
  /** Something after the query reads its fields, so its parsers stay. */
  readonly held?: boolean;
}

/** One edit of one text: collects splices of it. */
class Plan {
  readonly splices: Splice[] = [];
  /** The parsers of clicks, as this edit leaves them. */
  added: FieldParser[];
  readonly #q: LogQuery;
  readonly #labels: readonly string[] | undefined;
  readonly #held: boolean;
  readonly #doomed = new Set<Filter | Stage>();
  /** Other texts for the operator and the values of line filters. */
  readonly #lines = new Map<LineFilter, { op: string; values: string }>();
  /** Stages to put in before that of this index, or at the end. */
  readonly #fresh = new Map<number, string[]>();

  constructor(q: LogQuery, added: readonly FieldParser[], options: PlanOptions) {
    this.#q = q;
    this.#held = options.held === true;
    this.#labels = options.labels;
    this.added = [...added];
  }

  run(e: Edit | Inner): void {
    const { kind } = this.#q;
    if (kind === 'metric') throw new Refused('metric');
    if (kind === 'hand') throw new Refused('by-hand');
    switch (e.do) {
      case 'only':
      case 'not':
      case 'range':
        if (!NAME.test(e.field.name)) throw new Refused('name');
        if (e.do === 'range') this.#range(e.field, e.bounds, unique(e.or ?? []));
        else {
          const values = unique(e.values, e.anyCase);
          if (e.do === 'only') this.#only(e.field, values, e.anyCase === true);
          else this.#not(e.field, values, e.anyCase === true);
        }
        break;
      case 'text':
        this.#text(unique(e.values), e.not === true);
        break;
      case 'line':
        this.#line(e.at, e.ask);
        break;
      case 'find':
        this.#find(e.field);
        break;
      case 'tidy':
        break;
      default:
        this.#part(e);
    }
    if (e.do === 'tidy' || this.#doomed.size > 0) this.#dropIdleParsers();
    this.#moveLines();
    this.#putFresh();
    this.#remove();
  }

  /** These matchers of the selector go. */
  drop(items: readonly Condition[]): void {
    for (const m of items) this.#doomed.add(m);
    this.#remove();
  }

  #splice(from: number, to: number, insert: string): void {
    if (from !== to || insert !== '') this.splices.push({ from, to, insert });
  }

  // --- places ---

  /** Where the part before the stage `k` ends. */
  #before(k: number): number {
    return this.#q.stages[k - 1]?.to ?? this.#q.selector?.to ?? 0;
  }

  /** The spaces before the stage `k`. */
  #space(k: number): string {
    return this.#q.text.slice(this.#before(k), this.#q.stages[k]?.from);
  }

  /** What stands before a new stage at the end: a new line, if the last one has it so. */
  #gap(): string {
    const k = this.#q.stages.findLastIndex((s) => s.kind !== 'hand');
    const space = k < 0 ? '' : this.#space(k);
    return space.includes('\n') && /^\s*$/.test(space) ? space : ' ';
  }

  /** Refuses a stage at a place where nobody could read it. */
  #stageFits(at: number): void {
    const { selector, stages, text } = this.#q;
    if (selector === null) throw new Refused('needs-label');
    const next = stages.find((s) => s.from >= at);
    if (
      !selector.closed ||
      (next !== undefined && !STAGE_START.test(text.slice(next.from, next.from + 2)))
    ) {
      throw new Refused('unfinished');
    }
  }

  /** Puts a stage before that of index `k`. */
  #put(k: number, stage: string): void {
    const there = this.#fresh.get(k);
    if (there === undefined) this.#fresh.set(k, [stage]);
    else there.push(stage);
  }

  #putFresh(): void {
    const { stages, selector } = this.#q;
    for (const [k, fresh] of this.#fresh) {
      const stage = stages[k];
      if (stage === undefined) {
        // After the last part that could be read.
        const at = stages.findLast((s) => s.kind !== 'hand')?.to ?? selector?.to ?? 0;
        this.#stageFits(at);
        const gap = this.#gap();
        this.#splice(at, at, fresh.map((s) => gap + s).join(''));
      } else {
        if (selector?.closed !== true) throw new Refused('unfinished');
        const space = this.#space(k);
        this.#splice(stage.from, stage.from, fresh.map((s) => s + space).join(''));
      }
    }
  }

  /** Whether a stage gives the label another value, so that the selector's isn't the one that shows. */
  #inSelector(f: FieldRef): boolean {
    return (
      f.source === 'label' &&
      !this.#q.stages.some((s) => s.kind === 'other' && s.fields.includes(f.name))
    );
  }

  #mayBeLabel(name: string): boolean {
    return this.#labels?.includes(name) ?? true;
  }

  #life(f: FieldRef): Life {
    const { stages } = this.#q;
    const inLine = f.source === 'line';
    let there = f.source === 'label' || f.source === 'metadata';
    let from = 0;
    let to = stages.length;
    let other = stages.length;
    stages.forEach((s, k) => {
      if (s.kind !== 'parser' && s.kind !== 'other') return;
      const sets = s.fields?.includes(f.name) === true;
      if (s.kind === 'parser' && s.fields === null) {
        there ||= !inLine || f.parsers.some((p) => p === s.name);
      } else if (sets && inLine) {
        // What the line says is no longer under that name.
        to = Math.min(to, k);
        other = Math.min(other, k);
      } else if (sets && (s.kind === 'other' || f.source === 'query')) {
        [there, from, to] = [true, k + 1, stages.length];
      } else if (s.kind === 'other' && to === stages.length && takesAway(s, f.name)) {
        // Before a parser finds the name there is nothing to take, unless a label has the same one. A label's name
        // stays gone for the parsers after it, so nobody can tell what a condition on it would find.
        if (there) to = k;
        else if (inLine && this.#mayBeLabel(f.name)) throw new Refused('taken-away');
      }
    });
    // Before that stage the name is the label's, if one has it, and not that of the line.
    if (inLine && to < stages.length && this.#mayBeLabel(f.name)) throw new Refused('taken-away');
    return { from, to, other };
  }

  // --- conditions ---

  /** The conditions on a field, but for those on something else that had its name before. */
  #conditions(f: FieldRef): Found[] {
    const inSelector = this.#inSelector(f);
    const out: Found[] = [];
    if (inSelector) {
      for (const m of this.#q.selector?.items ?? []) {
        if (m.kind !== 'condition' || m.name !== f.name) continue;
        for (const unit of unitsOf(m)) out.push({ unit, works: true, home: true });
      }
    }
    const life = this.#life(f);
    const parsed = new Parsed(f);
    // Which of the query's parsers finds the field isn't known: after the last of them it is there.
    const found =
      f.source !== 'query'
        ? -1
        : this.#q.stages
            .slice(0, life.to)
            .findLastIndex((s) => s.kind === 'parser' && s.fields === null);
    this.#q.stages.forEach((s, k) => {
      parsed.pass(s);
      if (s.kind !== 'filter' || k < life.from || k > life.other) return;
      for (const unit of unitsOf(s.filter)) {
        if (unit.name !== f.name) continue;
        const works = k > found && k < life.to && parsed.missing().length === 0;
        out.push({ unit, works, home: works && (!inSelector || compares(unit)) });
      }
    });
    return out;
  }

  #match(condition: string): void {
    const s = this.#q.selector;
    if (s === null) {
      this.#splice(0, 0, `{${condition}}`);
      return;
    }
    const last = s.items.findLast((m) => m.kind === 'condition');
    if (last !== undefined) this.#splice(last.to, last.to, `, ${condition}`);
    else {
      const at = s.items[0]?.from;
      this.#splice(at ?? s.from + 1, at ?? s.from + 1, condition + (at === undefined ? '' : ', '));
    }
  }

  /** Makes sure that the field is there after the last stage. */
  #find(f: FieldRef): void {
    if (!NAME.test(f.name) || (f.source === 'line' && f.parsers.length === 0)) {
      throw new Refused('name');
    }
    const { stages } = this.#q;
    if (this.#life(f).to < stages.length) throw new Refused('taken-away');
    const parsed = new Parsed(f);
    for (const s of stages) parsed.pass(s);
    for (const p of parsed.missing()) {
      this.#put(stages.length, `| ${p}`);
      this.added.push(p);
    }
  }

  /** A new label filter where the field is, after the parsers that it still lacks. */
  #filter(f: FieldRef, condition: string): void {
    if (f.source === 'line' && f.parsers.length === 0) throw new Refused('name');
    const { stages } = this.#q;
    const { to } = this.#life(f);
    const parsed = new Parsed(f);
    for (const s of stages.slice(0, to)) parsed.pass(s);
    const missing = parsed.missing();
    const after = stages.slice(to);
    // The value that shows is then that of a new line, or later stages would see the fields of a new parser.
    if (
      (f.source === 'line' && after.some((s) => 'name' in s && NEW_LINE.has(s.name))) ||
      (missing.length > 0 && after.some((s) => !this.#doomedStage(s) && readsFields(s)))
    ) {
      throw new Refused('taken-away');
    }
    for (const p of missing) {
      this.#put(to, `| ${p}`);
      this.added.push(p);
    }
    this.#put(to, isStageWord(f.name) ? `| (${condition})` : `| ${condition}`);
  }

  #add(f: FieldRef, not: boolean, values: readonly string[], anyCase: boolean): void {
    const condition = f.name + matching(not, values, anyCase).join('');
    if (this.#inSelector(f)) this.#match(condition);
    else this.#filter(f, condition);
  }

  /** The unit with other values: its sign and its value change, as far as they differ. */
  #set(u: Unit, not: boolean, values: readonly string[], anyCase = false): void {
    const [sign, value] = matching(not, values, anyCase);
    if (u.condition === null) {
      this.#splice(u.node.from, u.node.to, `${u.name ?? ''}${sign}${value}`);
      return;
    }
    const { op, opAt, value: old } = u.condition;
    if (op !== sign) this.#splice(opAt.from, opAt.to, sign);
    const equal =
      u.change === 'values' &&
      op.includes('~') === sign.includes('~') &&
      u.anyCase === anyCase &&
      sameList(u.values, values);
    if (!equal) this.#splice(old.from, old.to, value);
  }

  #doom(units: Iterable<Unit>): void {
    for (const u of units) this.#doomed.add(u.node);
  }

  #only(f: FieldRef, values: readonly string[], anyCase: boolean): void {
    const found = this.#conditions(f);
    const inSelector = this.#inSelector(f);
    // A label may have a comparison after the selector; its values belong into the selector all the same.
    const home =
      values.length === 0
        ? undefined
        : found.find((x) => x.home && !(inSelector && this.#isStage(x.unit)))?.unit;
    this.#doom(found.map((x) => x.unit).filter((u) => u !== home));
    if (values.length === 0) return;
    if (home === undefined) this.#add(f, false, values, anyCase);
    else if (!(asksFor(home, anyCase) && !home.not && sameSet(home.values, values, anyCase))) {
      this.#set(home, false, values, anyCase);
    }
  }

  /** Whether a unit stands after the selector. */
  #isStage(u: Unit): boolean {
    return u.node.from >= (this.#q.selector?.to ?? 0);
  }

  #not(f: FieldRef, values: readonly string[], anyCase: boolean): void {
    if (values.length === 0) return;
    const key = anyCase ? lower : (v: string) => v;
    const wanted = new Set(values.map(key));
    const found = this.#conditions(f);
    // Those that ask for a list of values. A number may equal other texts, and all spellings are no list of one.
    const lists: { found: Found; values: readonly string[] }[] = [];
    const out = new Set<string>();
    for (const x of found) {
      const u = x.unit;
      if (u.values === null) continue;
      if (u.not) {
        // Left out already.
        if (!x.works) continue;
        const theirs = new Set(u.anyCase ? u.values.map(lower) : u.values);
        for (const v of values) {
          if (u.anyCase ? theirs.has(lower(v)) : !anyCase && theirs.has(v)) out.add(v);
        }
      } else if (u.change === 'values' && (anyCase || !u.anyCase)) {
        lists.push({ found: x, values: u.values });
      } else if (u.anyCase && !u.values.some((v) => values.some((w) => lower(w) === lower(v)))) {
        return;
      }
    }
    const left = values.filter((v) => !out.has(v));
    const [first, ...others] = lists;
    if (first === undefined) {
      if (left.length > 0) this.#add(f, true, left, anyCase);
      return;
    }
    // What all of them allow together, and what of that stays.
    const sets = others.map((l) => new Set(l.values.map(key)));
    const allowed = first.values.filter((v) => sets.every((s) => s.has(key(v))));
    if (!allowed.some((v) => wanted.has(key(v)))) return;
    const rest = allowed.filter((v) => !wanted.has(key(v)));
    if (rest.length > 0) {
      this.#set(first.found.unit, false, rest, first.found.unit.anyCase);
      return;
    }
    // Just what was asked for is out now: from here on it is all but that.
    const home = lists.find((l) => l.found.home)?.found.unit;
    this.#doom(lists.map((l) => l.found.unit).filter((u) => u !== home || left.length === 0));
    if (left.length === 0) return;
    if (home === undefined) this.#add(f, true, left, anyCase);
    else this.#set(home, true, left, anyCase);
  }

  #range(f: FieldRef, bounds: readonly Bound[], or: readonly string[]): void {
    const ends = bounds.map((b) => ({ op: b.op, text: boundText(b) }));
    const found = this.#conditions(f);
    const inRange = ends.map((e) => `${f.name}${e.op}${e.text}`).join(' and ');
    const either =
      or.length === 0
        ? null
        : f.name +
          matching(false, or, false).join('') +
          (ends.length === 0 ? '' : ` or ${ends.length > 1 ? `(${inRange})` : inRange}`);
    const there = found.filter((x) => !x.unit.not);
    const said = there.find(
      ({ works, unit: { node } }) => works && this.#q.text.slice(node.from, node.to) === either,
    );
    const compared: Condition[] = [];
    for (const { unit: u, works } of there) {
      if (u === said?.unit) continue;
      if (either === null && works && u.condition !== null && compares(u))
        compared.push(u.condition);
      // The values asked for before give way; patterns stay, and so do the values left out.
      else if (u.change !== 'sign') this.#doomed.add(u.node);
    }
    if (either !== null) {
      if (said === undefined) this.#filter(f, either);
      return;
    }
    const fresh: string[] = [];
    for (const { op, text } of ends) {
      const k = compared.findIndex((c) => c.op.charAt(0) === op.charAt(0));
      const [c] = k < 0 ? [] : compared.splice(k, 1);
      if (c === undefined) {
        fresh.push(`${f.name}${op}${text}`);
        continue;
      }
      if (c.op !== op) this.#splice(c.opAt.from, c.opAt.to, op);
      if (c.value.text !== text) this.#splice(c.value.from, c.value.to, text);
    }
    for (const c of compared) this.#doomed.add(c);
    if (fresh.length > 0) this.#filter(f, fresh.join(' and '));
  }

  // --- texts ---

  #text(values: readonly string[], not: boolean): void {
    const { stages } = this.#q;
    const there = new Map<string, LineFilter[]>();
    for (const s of stages.slice(stages.findLastIndex(changesLine) + 1)) {
      const [v] = s.kind === 'line' ? s.values : [];
      if (s.kind !== 'line' || s.values.length !== 1 || v === undefined || !isPlainLine(s))
        continue;
      const list = there.get(v.text);
      if (list === undefined) there.set(v.text, [s]);
      else list.push(s);
    }
    const op = not ? '!=' : '|=';
    const fresh: string[] = [];
    for (const v of values) {
      if (v === '') continue;
      const filters = there.get(v) ?? [];
      const right = filters.find((s) => s.op === op);
      const [first] = filters;
      if (first === undefined) fresh.push(`${op} ${quote(v)}`);
      else if (right === undefined) this.#turn(first);
      for (const s of filters) if (s.op !== op && s !== (right ?? first)) this.#doomed.add(s);
    }
    if (fresh.length > 0) this.#putLines(fresh);
  }

  #line(at: Span | null, ask: LineAsk): void {
    const s = at === null ? null : this.#q.stages.find((x) => same(x, at));
    if ((s !== null && s?.kind !== 'line') || ask.texts.length === 0) throw new Refused('no-part');
    const { op, values } = writeLine(this.#q.text, s, ask);
    if (s === null) this.#putLines([`${op} ${values}`]);
    else this.#lines.set(s, { op, values });
  }

  #putLines(fresh: readonly string[]): void {
    const at = this.#before(slotOf(this.#q.stages));
    this.#stageFits(at);
    const gap = this.#gap();
    this.#splice(at, at, fresh.map((s) => gap + s).join(''));
  }

  #turn(s: LineFilter): void {
    const { op, values } = this.#lines.get(s) ?? this.#written(s);
    this.#lines.set(s, { op: (op.startsWith('!') ? '|' : '!') + op.slice(1), values });
  }

  #written(s: LineFilter): { op: string; values: string } {
    return { op: s.op, values: this.#q.text.slice(s.values[0]?.from, s.to) };
  }

  /**
   * Writes the changed line filters. One that leaves lines out and would now follow a `keep` or `drop` that takes it for
   * a condition of its last label goes before that: neither changes the line.
   */
  #moveLines(): void {
    const { stages, text } = this.#q;
    let before: Stage | null = null;
    // The first of the `keep` and `drop` stages that end just before.
    let first = -1;
    stages.forEach((s, k) => {
      if (this.#doomedStage(s)) return;
      if (s.kind === 'line') {
        const was = this.#written(s);
        const is = this.#lines.get(s) ?? was;
        if (is.op.startsWith('!') && before?.kind === 'other' && before.open) {
          if (isUnfinished(stages[first - 1])) throw new Refused('unfinished');
          this.#put(first, is.op + text.slice(s.opAt.to, s.values[0]?.from) + is.values);
          this.#doomed.add(s);
          return;
        }
        // An unfinished stage takes a `!=` after it for its own.
        if (
          is.op.startsWith('!') &&
          isUnfinished(before) &&
          (is.op !== was.op || before !== stages[k - 1])
        ) {
          throw new Refused('unfinished');
        }
        if (is.op !== was.op) this.#splice(s.opAt.from, s.opAt.to, is.op);
        if (is.values !== was.values) this.#splice(s.values[0]?.from ?? s.to, s.to, is.values);
      }
      if (s.kind === 'other' && (s.name === 'keep' || s.name === 'drop')) {
        if (first < 0) first = k;
      } else first = -1;
      before = s;
    });
  }

  // --- a part by its place ---

  #part(e: Extract<Edit, { readonly at: Span }>): void {
    const values = e.do === 'replace' ? unique(e.values) : [];
    const removes = e.do === 'remove' || (e.do === 'replace' && values.length === 0);
    const stage = this.#q.stages.findIndex((s) => same(s, e.at));
    const s = this.#q.stages[stage];
    if (s?.kind === 'line') {
      if (removes) this.#doomed.add(s);
      else if (e.do === 'negate' && !s.values.some((v) => v.variable)) this.#turn(s);
      else if (e.do === 'replace' && isPlainLine(s)) {
        this.#lines.set(s, { op: s.op, values: values.map(quote).join(' or ') });
      } else throw new Refused('no-part');
      return;
    }
    if (s?.kind === 'parser' && e.do === 'remove') {
      if (this.#held || this.#q.stages.slice(stage + 1).some(readsFields))
        throw new Refused('no-part');
      this.#doomed.add(s);
      return;
    }
    const unit = this.#unitAt(e.at);
    if (removes) this.#doomed.add(unit.node);
    else if (e.do === 'replace') {
      if (unit.change !== 'values') throw new Refused('no-part');
      this.#set(unit, unit.not, values, unit.anyCase);
    } else {
      if (unit.change === 'none') throw new Refused('no-part');
      if (unit.condition === null) this.#set(unit, true, unit.values ?? []);
      else {
        const { op, opAt } = unit.condition;
        this.#splice(opAt.from, opAt.to, OPPOSITE[op] ?? op);
      }
    }
  }

  #unitAt(at: Span): Unit {
    const { selector, stages } = this.#q;
    for (const m of selector?.items ?? []) {
      const [unit] = m.kind === 'condition' && same(m, at) ? unitsOf(m) : [];
      if (unit) return unit;
    }
    const s = stages.find((x) => x.from <= at.from && at.to <= x.to);
    const unit = s?.kind === 'filter' ? unitsOf(s.filter).find((u) => same(u.node, at)) : undefined;
    if (unit === undefined) throw new Refused('no-part');
    return unit;
  }

  // --- removing ---

  /** Whether nothing of a stage is left. */
  #doomedStage(s: Stage): boolean {
    return this.#doomed.has(s) || (s.kind === 'filter' && this.#gone(s.filter));
  }

  #gone(f: Filter): boolean {
    return this.#doomed.has(f) || (f.kind === 'group' && f.items.every((g) => this.#gone(g)));
  }

  /** Dooms the parsers that clicks added and nothing reads any more, once a condition has gone. */
  #dropIdleParsers(): void {
    if (this.#held || this.#fresh.size > 0) return;
    const { stages, text } = this.#q;
    const from = stages.findLastIndex((s) => !this.#doomedStage(s) && readsFields(s)) + 1;
    const gone = stages.findLastIndex((s) => s.kind === 'filter' && this.#doomedStage(s));
    this.added = this.added.filter((p) => {
      // As an edit writes it, and just before what has gone: another one may be a person's.
      const k = stages.findLastIndex(
        (s, at) =>
          at >= from &&
          (gone < 0 || at < gone) &&
          s.kind === 'parser' &&
          text.slice(s.from, s.to) === `| ${p}`,
      );
      const parser = stages[k];
      if (parser !== undefined) this.#doomed.add(parser);
      return parser === undefined;
    });
  }

  /** Removes what is doomed, each with the comma, word or space that joined it. */
  #remove(): void {
    const { selector, stages } = this.#q;
    if (this.#doomed.size === 0) return;
    if (selector !== null) {
      this.#cut(
        selector.items,
        selector.items.map((m) => this.#doomed.has(m)),
        null,
      );
    }
    this.#cut(
      stages,
      stages.map((s) => this.#doomedStage(s)),
      selector,
    );
    for (const s of stages) {
      if (s.kind !== 'filter' || this.#doomedStage(s)) continue;
      if (this.#cutFilter(s.filter)) this.#bracketFirst(s.filter);
    }
  }

  /** Cuts out what goes of a filter that stays, and says whether that was anything. */
  #cutFilter(f: Filter): boolean {
    if (f.kind === 'condition') return false;
    const gone = f.items.map((g) => this.#gone(g));
    this.#cut(f.items, gone, null);
    const inner = f.items.filter((_, k) => gone[k] !== true).map((g) => this.#cutFilter(g));
    return gone.includes(true) || inner.includes(true);
  }

  /** A name that begins a stage can't come first in a filter: `| json="2"` would be a parser. */
  #bracketFirst(f: Filter): void {
    let first: Filter | undefined = f;
    while (first?.kind === 'group' && !first.paren) {
      first = first.items.find((g) => !this.#gone(g));
    }
    if (first?.kind !== 'condition' || !isStageWord(first.name)) return;
    this.#splice(first.from, first.from, '(');
    this.#splice(first.to, first.to, ')');
  }

  /**
   * Cuts items out of a list, with what joins each to the one before that stays: `head`, if the list hangs on something.
   * After a comment, or with nothing before, it is what joins it to the next: the line break ends the comment.
   */
  #cut(items: readonly (Span | Hand)[], gone: readonly boolean[], head: Span | null): void {
    let kept = head;
    items.forEach((item, k) => {
      if (gone[k] !== true) kept = item;
      else if (kept === null || ('comment' in kept && kept.comment)) {
        this.#splice(item.from, items[k + 1]?.from ?? item.to, '');
      } else this.#splice(items[k - 1]?.to ?? kept.to, item.to, '');
    });
  }
}

const compares = (u: Unit): boolean => /[<>]/.test(u.condition?.op ?? '') || isMixed(u);
/** Alternatives on one field that are more than a list of values. */
const isMixed = (u: Unit): boolean => u.condition === null && u.values === null;

/** Whether the unit is a list of values, in the wanted sense of large and small letters. */
const asksFor = (u: Unit, anyCase: boolean): boolean =>
  u.change === 'values' && u.anyCase === anyCase;

const sameList = (a: readonly string[] | null, b: readonly string[]): boolean =>
  a !== null && a.length === b.length && a.every((v, k) => v === b[k]);

function sameSet(a: readonly string[] | null, b: readonly string[], anyCase: boolean): boolean {
  if (a === null) return false;
  const key = anyCase ? lower : (v: string) => v;
  const set = new Set(a.map(key));
  return set.size === b.length && b.every((v) => set.has(key(v)));
}

function boundText(b: Bound): string {
  const text = typeof b.value === 'number' ? numberText(b.value) : b.value;
  if (text === null || numberKind(text) === null) throw new Refused('number');
  return text;
}

/** What one edit changes in a query, which may stand within a longer text. Throws `Refused`. */
export function planEdit(
  q: LogQuery,
  added: readonly FieldParser[],
  e: Edit | Inner,
  options: PlanOptions,
): { readonly splices: readonly Splice[]; readonly added: readonly FieldParser[] } {
  const plan = new Plan(q, added, options);
  plan.run(e);
  return plan;
}

export const asksMore = (e: Edit): boolean =>
  e.do === 'range' ||
  e.do === 'line' ||
  ((e.do === 'only' || e.do === 'not' || e.do === 'text') && e.values.length > 0);
const isPlace = (e: Edit): boolean =>
  e.do === 'only' && e.field.source === 'label' && e.values.length > 0;
/** Labels to have come first: they can begin a query. */
export const rank = (e: Edit): number =>
  e.do === 'only' && e.field.source === 'label' ? 0 : e.do === 'text' ? 2 : 1;

/**
 * The query with the edits, all or none. Give it the answer of the edit before as it is, so that parsers which clicks
 * added go when their last reader does; and only the text when a person has changed that since.
 *
 * Edits by place (`at`) speak of the text before, so one of them comes alone. An edit that would leave a selector the
 * database refuses is refused; one that takes something away from a query that is refused already is not.
 */
export function editQuery(
  query: string | Written,
  edits: Edit | readonly Edit[],
  options: EditOptions = {},
): EditResult {
  const { text, added: before } = typeof query === 'string' ? { text: query, added: [] } : query;
  const changes = new Changes(text);
  const list = 'do' in edits ? [edits] : edits.toSorted((a, b) => rank(a) - rank(b));
  let added = before;
  let q = readQuery(text);
  const selected = selects(q.selector);
  const { everything } = options;
  const wasEverything = everything !== undefined && setIn(q, everything).length > 0;
  const apply = (splices: readonly Splice[]) => {
    changes.apply(splices);
    if (splices.length > 0) q = readQuery(changes.text);
  };
  const putPlace = () => {
    const place = everything === undefined || wasEverything ? null : placeIn(q, everything);
    if (place === null) {
      const isOpen = everything !== undefined && q.selector?.closed === false;
      throw new Refused(isOpen ? 'unfinished' : 'needs-label');
    }
    apply([place]);
  };
  try {
    // An empty one may get a label of its own first.
    if (q.kind === 'hand' && lacksPlace(q)) putPlace();
    else if (q.kind === 'empty' && everything !== undefined && list.some(asksMore)) putPlace();
    for (const e of list) {
      const plan = planEdit(q, added, e, options);
      added = plan.added;
      apply(plan.splices);
    }
    if (!selects(q.selector) && (selected || list.some(asksMore))) putPlace();
    if (everything !== undefined && list.some(isPlace)) {
      const own = setIn(q, everything);
      const items = q.selector?.items.filter((m) => !own.some((o) => o === m)) ?? [];
      if (own.length > 0 && q.selector !== null && selects({ ...q.selector, items })) {
        const plan = new Plan(q, added, options);
        plan.drop(own);
        apply(plan.splices);
      }
    }
  } catch (e) {
    if (e instanceof Refused) return { ok: false, reason: e.reason };
    throw e;
  }
  return { ok: true, text: changes.text, ...changes.result(), added };
}
