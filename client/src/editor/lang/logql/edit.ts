/**
 * Edits of a log query by click (T09 §4.10). Each changes the smallest part of the text and keeps the rest as written.
 * Where a condition goes follows from where the field is, as the server says it (T07-033): a stream label into the
 * selector, structured metadata into a label filter, a field in the text of the line after its parser.
 */
import { Changes, type Splice } from './change';
import { listPattern, numberKind, numberText, quote } from './literals';
import {
  isStageWord,
  readQuery,
  selects,
  unitsOf,
  type Filter,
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
  readonly value: number | string;
  /** Without the value itself. */
  readonly open?: boolean;
}

export type Edit =
  /** The field has one of these values, whatever was asked of it before; with none, nothing is asked of it. */
  | { readonly do: 'only'; readonly field: FieldRef; readonly values: readonly string[] }
  /** The field has none of these. Taken off the values asked for, if it is one of several. */
  | { readonly do: 'not'; readonly field: FieldRef; readonly values: readonly string[] }
  /** The field is a number between two ends, instead of the range and values before. */
  | {
      readonly do: 'range';
      readonly field: FieldRef;
      readonly min?: Bound;
      readonly max?: Bound;
    }
  /** The line has each of these texts in it, or with `not` none. */
  | { readonly do: 'text'; readonly values: readonly string[]; readonly not?: boolean }
  /**
   * The part at this place goes. `parsers`: these go as well if they stand just before it and nothing reads their
   * fields any more; meant for those that came with it (`Edited.parsers`), as the text doesn't tell who wrote them.
   */
  | { readonly do: 'remove'; readonly at: Span; readonly parsers?: readonly FieldParser[] }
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
  /** No query can name the field. */
  | 'name'
  /** Not a number that a query can hold; it takes no negative ones. */
  | 'number'
  /** Nothing that can be changed so is at that place. */
  | 'no-part';

export interface Edited {
  readonly ok: true;
  readonly text: string;
  /** What to replace in the text before, in its order; none when the query said so already. */
  readonly splices: readonly Splice[];
  /** The same in the new text, to light up. */
  readonly stretches: readonly Span[];
  /** The parsers that were added. */
  readonly parsers: readonly FieldParser[];
}

export type EditResult = Edited | { readonly ok: false; readonly reason: Refusal };

class Refused extends Error {
  readonly reason: Refusal;
  constructor(reason: Refusal) {
    super(reason);
    this.reason = reason;
  }
}

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** These change the line or its fields, so a parser before them says nothing about what comes after. */
const RESETS = new Set(['line_format', 'unpack', 'keep', 'drop']);
const OPPOSITE: Readonly<Record<string, string>> = {
  '=': '!=',
  '==': '!=',
  '!=': '=',
  '=~': '!~',
  '!~': '=~',
  '>': '<=',
  '<=': '>',
  '<': '>=',
  '>=': '<',
};
/** A line filter is turned by its first character: `|=` and `!=`, `|~` and `!~`. */
const oppositeLine = (op: string) => (op.startsWith('!') ? '|' : '!') + op.slice(1);

const CHANGES_LINE = new Set(['line_format', 'unpack', 'decolorize']);
const STAGE_START = /^(?:\||![=~>]|#|\[)/;

const signOf = (not: boolean, many: boolean) => (not ? '!' : '=') + (many ? '~' : not ? '=' : '');
const valueOf = (values: readonly string[]) =>
  quote(values.length === 1 ? (values[0] ?? '') : listPattern(values));
const unique = (values: readonly string[]) => [...new Set(values)];
const same = (a: Span, b: Span) => a.from === b.from && a.to === b.to;

/** What the stages up to some place have parsed. */
class Parsed {
  readonly #field: FieldRef;
  readonly #have = new Set<string>();
  #named = false;

  constructor(field: FieldRef) {
    this.#field = field;
  }

  pass(s: Stage): void {
    if (s.kind !== 'parser' && s.kind !== 'other') return;
    if (RESETS.has(s.name)) this.#have.clear();
    if (s.fields === null) this.#have.add(s.name);
    else this.#named ||= s.fields.includes(this.#field.name);
  }

  /** The parsers that the field still lacks here. */
  missing(): readonly FieldParser[] {
    if (this.#field.source !== 'line' || this.#named) return [];
    return this.#field.parsers.filter((p) => !this.#have.has(p));
  }
}

/** One edit of one text: collects splices of it. */
class Plan {
  readonly splices: Splice[] = [];
  readonly parsers: FieldParser[] = [];
  readonly #q: LogQuery;
  readonly #doomed = new Set<Filter | Stage>();
  readonly #added: string[] = [];

  constructor(q: LogQuery) {
    this.#q = q;
  }

  run(e: Edit): void {
    const { kind } = this.#q;
    if (kind === 'metric') throw new Refused('metric');
    if (kind === 'hand') throw new Refused('by-hand');
    switch (e.do) {
      case 'only':
      case 'not':
      case 'range':
        if (!NAME.test(e.field.name)) throw new Refused('name');
        if (e.do === 'range') this.#range(e.field, e.min, e.max);
        else if (e.do === 'only') this.#only(e.field, unique(e.values));
        else this.#not(e.field, unique(e.values));
        break;
      case 'text':
        this.#text(unique(e.values), e.not === true);
        break;
      default:
        this.#part(e);
    }
    if (this.#added.length > 0) {
      this.#splice(this.#last(), this.#last(), this.#added.map((s) => this.#gap() + s).join(''));
    }
    this.#remove();
  }

  #splice(from: number, to: number, insert: string): void {
    if (from !== to || insert !== '') this.splices.push({ from, to, insert });
  }

  // --- places ---

  /** The end of the last part that could be read. */
  #last(): number {
    return this.#q.stages.findLast((s) => s.kind !== 'hand')?.to ?? this.#q.selector?.to ?? 0;
  }

  /** What stands before a new stage: a new line, if the last one has it so. */
  #gap(): string {
    const { stages, selector, text } = this.#q;
    const k = stages.findLastIndex((s) => s.kind !== 'hand');
    const stage = stages[k];
    if (stage === undefined) return ' ';
    const space = text.slice(stages[k - 1]?.to ?? selector?.to ?? 0, stage.from);
    return space.includes('\n') && /^\s*$/.test(space) ? space : ' ';
  }

  /** A new stage at the end, if the selector is there and closed. */
  #add(stage: string): void {
    this.#stageFits(this.#last());
    this.#added.push(stage);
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

  /** Whether a stage gives the label another value, so that the selector's isn't the one that shows. */
  #relabelled(name: string): boolean {
    return this.#q.stages.some((s) => s.kind === 'other' && s.fields.includes(name));
  }

  // --- conditions ---

  /** The conditions on a field, those that work where they stand first told apart from those that don't. */
  #conditions(f: FieldRef): { here: Unit[]; astray: Unit[] } {
    const inSelector = this.#inSelector(f);
    const here: Unit[] = [];
    const astray: Unit[] = [];
    if (inSelector) {
      for (const m of this.#q.selector?.items ?? []) {
        if (m.kind === 'condition' && m.name === f.name) here.push(...unitsOf(m));
      }
    }
    const parsed = new Parsed(f);
    for (const s of this.#q.stages) {
      parsed.pass(s);
      if (s.kind !== 'filter') continue;
      for (const u of unitsOf(s.filter)) {
        if (u.name !== f.name) continue;
        const compares = /[<>]/.test(u.condition?.op ?? '');
        (parsed.missing().length > 0 || (inSelector && !compares) ? astray : here).push(u);
      }
    }
    return { here, astray };
  }

  #inSelector(f: FieldRef): boolean {
    return f.source === 'label' && !this.#relabelled(f.name);
  }

  /** `name op value`, in the right place. */
  #put(f: FieldRef, condition: string): void {
    if (this.#inSelector(f)) this.#match(condition);
    else this.#filter(f, condition);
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

  #filter(f: FieldRef, condition: string): void {
    if (f.source === 'line' && f.parsers.length === 0) throw new Refused('name');
    const parsed = new Parsed(f);
    for (const s of this.#q.stages) parsed.pass(s);
    for (const p of parsed.missing()) {
      this.#add(`| ${p}`);
      this.parsers.push(p);
    }
    this.#add(isStageWord(f.name) ? `| (${condition})` : `| ${condition}`);
  }

  /** The unit with other values: its sign and its value change, as far as they differ. */
  #set(u: Unit, not: boolean, values: readonly string[]): void {
    const sign = signOf(not, values.length > 1);
    if (u.condition === null) {
      this.#splice(u.node.from, u.node.to, `${u.name ?? ''}${sign}${valueOf(values)}`);
      return;
    }
    const { op, opAt, value } = u.condition;
    if (op !== sign) this.#splice(opAt.from, opAt.to, sign);
    const written = value.kind === 'string' && op.includes('~') === sign.includes('~');
    if (!written || value.text !== (values.length > 1 ? listPattern(values) : values[0])) {
      this.#splice(value.from, value.to, valueOf(values));
    }
  }

  #only(f: FieldRef, values: readonly string[]): void {
    const { here, astray } = this.#conditions(f);
    for (const u of astray) this.#doomed.add(u.node);
    const [first, ...rest] = here;
    if (values.length === 0) {
      for (const u of here) this.#doomed.add(u.node);
      return;
    }
    // A label may have a comparison after the selector; its values belong into the selector all the same.
    const home = first !== undefined && this.#isHome(f, first) ? first : undefined;
    for (const u of home === undefined ? here : rest) this.#doomed.add(u.node);
    if (home === undefined)
      this.#put(f, `${f.name}${signOf(false, values.length > 1)}${valueOf(values)}`);
    else if (home.not || !sameValues(home.values, values)) this.#set(home, false, values);
  }

  #isHome(f: FieldRef, u: Unit): boolean {
    return !this.#inSelector(f) || u.node.from < (this.#q.selector?.to ?? 0);
  }

  #not(f: FieldRef, values: readonly string[]): void {
    const { here, astray } = this.#conditions(f);
    for (const u of astray) if (this.#inSelector(f)) here.push(u);
    const gone = new Set(values);
    let left = values;
    let asked = false;
    for (const u of here) {
      if (u.values === null) continue;
      if (u.not) {
        const out = new Set(u.values);
        left = left.filter((v) => !out.has(v));
        continue;
      }
      const kept = u.values.filter((v) => !gone.has(v));
      if (kept.length === u.values.length) asked = true;
      else if (kept.length > 0) {
        asked = true;
        this.#set(u, false, kept);
      } else if (asked || left.length === 0) this.#doomed.add(u.node);
      else {
        this.#set(u, true, left);
        left = [];
      }
    }
    // Asked for other values only: these are out already.
    if (asked || left.length === 0) return;
    this.#put(f, `${f.name}${signOf(true, left.length > 1)}${valueOf(left)}`);
  }

  #range(f: FieldRef, min: Bound | undefined, max: Bound | undefined): void {
    const ends = [
      { sign: '>', bound: min },
      { sign: '<', bound: max },
    ].map(({ sign, bound }) => ({ sign, end: bound && { ...bound, text: boundText(bound) } }));
    const { here, astray } = this.#conditions(f);
    for (const u of astray) if (!u.not || !this.#inSelector(f)) this.#doomed.add(u.node);
    const fresh: string[] = [];
    for (const { sign, end } of ends) {
      const [first, ...rest] = here.filter((u) => u.condition?.op.startsWith(sign));
      for (const u of rest) this.#doomed.add(u.node);
      if (end === undefined) {
        if (first !== undefined) this.#doomed.add(first.node);
        continue;
      }
      const op = end.open === true ? sign : `${sign}=`;
      const c = first?.condition;
      if (!c) fresh.push(`${f.name}${op}${end.text}`);
      else {
        if (c.op !== op) this.#splice(c.opAt.from, c.opAt.to, op);
        if (c.value.text !== end.text) this.#splice(c.value.from, c.value.to, end.text);
      }
    }
    if (ends.some(({ end }) => end !== undefined)) {
      // The values asked for before give way; those left out stay out.
      for (const u of here) if (!u.not && u.values !== null) this.#doomed.add(u.node);
    }
    if (fresh.length > 0) this.#filter(f, fresh.join(' and '));
  }

  // --- texts ---

  #text(values: readonly string[], not: boolean): void {
    const plain = new Map<string, LineFilter>();
    for (const s of this.#q.stages) {
      const [v] = s.kind === 'line' ? s.values : [];
      if (s.kind !== 'line' || s.values.length !== 1 || v?.kind !== 'string') continue;
      if (s.op === '|=' || s.op === '!=') plain.set(v.text, s);
    }
    const op = not ? '!=' : '|=';
    const fresh: string[] = [];
    for (const v of values) {
      const there = plain.get(v);
      if (v === '') continue;
      if (there === undefined) fresh.push(`${op} ${quote(v)}`);
      else if (there.op !== op) this.#splice(there.opAt.from, there.opAt.to, op);
    }
    if (fresh.length === 0) return;
    // As early as the line is what it is at the end, where a database looks at the fewest lines. Never after
    // `keep` or `drop`, which would read `!= "x"` as a condition of their last label.
    const { stages, selector } = this.#q;
    let k = stages.findLastIndex((s) => 'name' in s && CHANGES_LINE.has(s.name));
    while (stages[k + 1]?.kind === 'line') k++;
    const at = stages[k]?.to ?? selector?.to ?? 0;
    this.#stageFits(at);
    const gap = this.#gap();
    this.#splice(at, at, fresh.map((s) => gap + s).join(''));
  }

  // --- a part by its place ---

  #part(e: Extract<Edit, { readonly at: Span }>): void {
    const line = this.#q.stages.find((s) => s.kind === 'line' && same(s, e.at));
    if (line?.kind === 'line') {
      if (e.do === 'negate') {
        this.#splice(line.opAt.from, line.opAt.to, oppositeLine(line.op));
      } else if (e.do === 'remove' || e.values.length === 0) this.#doomed.add(line);
      else {
        const op = line.op.startsWith('!') ? '!=' : '|=';
        if (line.op !== op) this.#splice(line.opAt.from, line.opAt.to, op);
        const [first, last] = [line.values[0], line.values.at(-1)];
        const text = unique(e.values).map(quote).join(' or ');
        if (first && last) this.#splice(first.from, last.to, text);
      }
      return;
    }
    if (e.do === 'remove') {
      const k = this.#q.stages.findIndex((s) => s.kind === 'parser' && same(s, e.at));
      const parser = this.#q.stages[k];
      if (parser !== undefined) {
        // Something after it may read its fields.
        if (this.#q.stages.slice(k + 1).some((s) => s.kind !== 'line'))
          throw new Refused('no-part');
        this.#doomed.add(parser);
        return;
      }
    }
    const { unit, stage } = this.#unitAt(e.at);
    if (e.do === 'remove' || (e.do === 'replace' && e.values.length === 0)) {
      this.#doomed.add(unit.node);
      if (e.do === 'remove' && stage >= 0) this.#idle(stage, unit.node, e.parsers ?? []);
      return;
    }
    if (unit.name === null) throw new Refused('no-part');
    if (e.do === 'replace') this.#set(unit, unit.not, unique(e.values));
    else if (unit.condition === null) this.#set(unit, true, unit.values ?? []);
    else {
      const { op, opAt } = unit.condition;
      this.#splice(opAt.from, opAt.to, OPPOSITE[op] ?? op);
    }
  }

  #unitAt(at: Span): { unit: Unit; stage: number } {
    const { selector, stages } = this.#q;
    for (const m of selector?.items ?? []) {
      const [unit] = m.kind === 'condition' && same(m, at) ? unitsOf(m) : [];
      if (unit) return { unit, stage: -1 };
    }
    const stage = stages.findIndex((s) => s.from <= at.from && at.to <= s.to);
    const s = stages[stage];
    const unit = s?.kind === 'filter' ? unitsOf(s.filter).find((u) => same(u.node, at)) : undefined;
    if (unit === undefined) throw new Refused('no-part');
    return { unit, stage };
  }

  /** Dooms the parsers just before stage `k`, if the stage is only `node` and no later one reads fields. */
  #idle(k: number, node: Filter, parsers: readonly string[]): void {
    const { stages } = this.#q;
    const stage = stages[k];
    if (stage?.kind !== 'filter' || unitsOf(stage.filter).some((u) => u.node !== node)) return;
    if (!stages.slice(k + 1).every((s) => s.kind === 'line')) return;
    const left = new Set(parsers);
    for (let j = k - 1; j >= 0; j--) {
      const p = stages[j];
      if (p?.kind !== 'parser' || p.fields !== null || !left.delete(p.name)) return;
      this.#doomed.add(p);
    }
  }

  // --- removing ---

  /** Removes what is doomed, each with the comma, word or space that joined it. */
  #remove(): void {
    if (this.#doomed.size === 0) return;
    const { selector, stages } = this.#q;
    if (selector !== null) {
      const gone = selector.items.map((m) => m.kind === 'condition' && this.#doomed.has(m));
      if (gone.every(Boolean)) {
        const [first, last] = [selector.items[0], selector.items.at(-1)];
        if (first && last) this.#splice(first.from, last.to, '');
      } else this.#cut(selector.items, gone);
    }
    let end = selector?.to ?? 0;
    for (const s of stages) {
      if (this.#doomed.has(s) || (s.kind === 'filter' && this.#isGone(s.filter))) {
        this.#splice(end, s.to, '');
      }
      end = s.to;
    }
  }

  /** Whether nothing of the filter is left; what goes of one that stays is cut out of it. */
  #isGone(f: Filter): boolean {
    if (this.#doomed.has(f)) return true;
    if (f.kind === 'condition') return false;
    const gone = f.items.map((item) => this.#isGone(item));
    if (gone.every(Boolean)) return true;
    this.#cut(f.items, gone);
    return false;
  }

  /** Cuts items out of a list of which at least one stays. */
  #cut(items: readonly Span[], gone: readonly boolean[]): void {
    let kept = false;
    items.forEach((item, k) => {
      if (gone[k] !== true) kept = true;
      else if (kept) this.#splice(items[k - 1]?.to ?? item.from, item.to, '');
      else this.#splice(item.from, items[k + 1]?.from ?? item.to, '');
    });
  }
}

const sameValues = (a: readonly string[] | null, b: readonly string[]): boolean => {
  if (a === null) return false;
  const set = new Set(a);
  return set.size === b.length && b.every((v) => set.has(v));
};

function boundText(b: Bound): string {
  const text = typeof b.value === 'number' ? numberText(b.value) : b.value;
  if (text === null || numberKind(text) === null) throw new Refused('number');
  return text;
}

const widens = (e: Edit): boolean =>
  e.do === 'range' ||
  ((e.do === 'only' || e.do === 'not' || e.do === 'text') && e.values.length > 0);
/** Labels to have come first: they can begin a query. */
const rank = (e: Edit): number =>
  e.do === 'only' && e.field.source === 'label' ? 0 : e.do === 'text' ? 2 : 1;

/**
 * `text` with the edits, all or none. Edits by place (`at`) speak of the text before, so one of them comes alone.
 * An edit that would leave a selector the database refuses is refused; one that takes something away from a
 * query that is refused already is not.
 */
export function editQuery(text: string, edits: Edit | readonly Edit[]): EditResult {
  const changes = new Changes(text);
  const parsers: FieldParser[] = [];
  const list = 'do' in edits ? [edits] : edits.toSorted((a, b) => rank(a) - rank(b));
  let q = readQuery(text);
  const selected = selects(q.selector);
  try {
    for (const e of list) {
      const plan = new Plan(q);
      plan.run(e);
      changes.apply(plan.splices);
      parsers.push(...plan.parsers);
      if (plan.splices.length > 0) q = readQuery(changes.text);
    }
    if (!selects(q.selector) && (selected || list.some(widens))) throw new Refused('needs-label');
  } catch (e) {
    if (e instanceof Refused) return { ok: false, reason: e.reason };
    throw e;
  }
  return { ok: true, text: changes.text, ...changes.result(), parsers };
}
