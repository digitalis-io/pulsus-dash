/**
 * A source's variables as the board's (#888 M6; SRF-017, T07-031). What a variable becomes depends on the values
 * it lists now, which the converter can't know: `planVariables` says what to ask the server, and its answers come
 * in as an argument. Variables chain, so the questions of one round can depend on the answers of the one before.
 */
import type { BoardVariable, QueryLang, VariableSort, VarValue } from '../api/types';
import { textValue } from '../boards/textValue';
import { parseVariableQuery } from '../boards/variableQuery';
import { VARIABLE_NAME } from '../boards/variableRefs';
import { capture, compileCapture } from '../vis/regexVm';
import { flag, line, list, number, own, rec, text, type Rec } from './json';
import { convertRefs, durationMs, oneForm, saidOf, type VarPlan } from './queries';
import { MAX_QUERY_BYTES } from '../boards/spec';
import type { SourceVariable } from './read';
import { quoteBody, scan } from './refs';
import { scrubAll, scrubQuery } from './links';
import { anchored, portable, quoteRegex, unwrap } from './regex';
import { note, type Note, type NoteCode } from './report';
import { runsHere, sourceLang, sourceType, typeName, type SourceTypes } from './sources';
import { BARE, holdsText, type TextUse } from './texts';

/** A question to the server: the values of `label_values(…)`, over the board's own time. */
export interface VariableQuestion {
  readonly name: string;
  readonly lang: QueryLang;
  readonly query: string;
  readonly vars: Readonly<Record<string, VarValue>>;
}
/** The listed values by variable; null: not asked, or the question failed. */
export type Answers = ReadonlyMap<string, readonly string[] | null>;

export interface PlannedVariable {
  readonly source: string;
  readonly at: string;
  /** The board's variable; null when it has none. */
  readonly def: BoardVariable | null;
  readonly notes: readonly Note[];
  /** The source variables its query uses. */
  readonly uses: readonly string[];
  /** Where it uses those that are text variables. */
  readonly typed: readonly TextUse[];
}

export interface VariablePlan {
  readonly plans: ReadonlyMap<string, VarPlan>;
  readonly variables: readonly PlannedVariable[];
  readonly questions: readonly VariableQuestion[];
  /** The type of each data source variable. */
  readonly sources: SourceTypes;
}

/**
 * What the board's conversion decided for a variable: written in as its value, given up, or, for a log query that
 * nothing else narrows, an All that needs the label; for a text box, what it is (`textKind`).
 */
export type Force = 'text' | 'open' | 'label' | 'plain' | 'pattern';
export type Forced = ReadonlyMap<string, Force>;

const ALL = '$__all';
const MAX_VALUES = 200;
/** Of a pattern that keeps a part of each value: it isn't stored, so the rules of stored ones don't bound it. */
const MAX_PART_PATTERN = 1_000;
/** A pattern that takes any text, the empty one too. */
const EMPTY_TOO = /^(\.\*|[()])*$/;
const MAX_RUNES = 200;
const MAX_ALL_BYTES = 4096;
/** What a request can hold of a listed All (`fitsSelection` of `boards/resolveVariables.ts`, which has texts of its own). */
const MAX_LIST_BYTES = 65_536;
/** Characters that make a text more than itself in a regular expression; a dot alone hardly does. */
const REGEX_CHARS = /[\\*+?()|[\]{}^$]/;

const runes = (s: string): number => Array.from(s).length;
const bytes = (s: string): number => new TextEncoder().encode(s).length;
const sendable = (vs: readonly string[]): boolean =>
  vs.length <= MAX_VALUES && bytes(JSON.stringify(vs)) <= MAX_LIST_BYTES;
const usable = (v: string): boolean => v !== '' && runes(v) <= MAX_RUNES && !v.includes('\u0000');
const encoded = (v: string): string => (v.startsWith('$') ? `$${v}` : v);

/** The current value: All, or the values. */
interface Current {
  readonly all: boolean;
  readonly values: readonly string[];
}
function currentOf(raw: Rec): Current {
  const v = own(raw, 'current') === undefined ? undefined : own(rec(raw, 'current'), 'value');
  const xs = (Array.isArray(v) ? (v as unknown[]) : [v]).flatMap((x) =>
    typeof x === 'string'
      ? [x]
      : typeof x === 'number' || typeof x === 'boolean'
        ? [String(x)]
        : [],
  );
  const word = xs.length === 1 && xs[0]?.toLowerCase() === 'all' && flag(raw, 'includeAll');
  return {
    all: xs.includes(ALL) || word,
    values: word ? [] : xs.filter((x) => x !== ALL && x !== ''),
  };
}

/** The saved options' values, All left out. */
const savedOptions = (raw: Rec): string[] => [
  ...new Set(
    list(raw, 'options')
      .map((o) => own(o, 'value'))
      .filter((v): v is string => typeof v === 'string' && v !== ALL && v !== ''),
  ),
];

/** `a,b` and `text : value`, a comma of a value written `\,`. */
export function customEntries(s: string): { value: string; named: boolean }[] {
  return (s.match(/(?:\\,|[^,])+/g) ?? [])
    .map((x) => x.replaceAll('\\,', ',').trim())
    .filter((x) => x !== '')
    .map((x) => {
      const m = /^(.+?)\s:\s(.+)$/.exec(x);
      return m === null ? { value: x, named: false } : { value: (m[2] ?? '').trim(), named: true };
    });
}

const SORTS: readonly VariableSort[] = [
  'none',
  'alphaAsc',
  'alphaDesc',
  'numAsc',
  'numDesc',
  'alphaAsc',
  'alphaDesc',
  'numAsc',
  'numDesc',
];
const sortOf = (raw: Rec): VariableSort => SORTS[number(raw, 'sort') ?? 0] ?? 'none';

/** A source's own query of a variable, whatever form it is saved in. */
function queryOf(raw: Rec, lang: QueryLang): string {
  const q = own(raw, 'query');
  if (typeof q === 'string') return q.trim();
  const inner = text(q, 'query') || text(q, 'expr');
  if (inner !== '') return inner.trim();
  const label = text(q, 'label');
  if (lang === 'logql' && label !== '') {
    const stream = text(q, 'stream').trim();
    return stream === '' ? `label_values(${label})` : `label_values(${stream}, ${label})`;
  }
  return text(raw, 'definition').trim();
}

interface Filter {
  /** A pattern of the whole value; null when it can't be carried. */
  readonly pattern: string | null;
  /** The part of each value to keep; null when the whole is. */
  readonly part: ((v: string) => string | null) | null;
}
function filterOf(source: string): Filter | null {
  if (source.trim() === '') return null;
  const a = anchored(source.trim());
  if (a === null) return { pattern: null, part: null };
  const { pattern, flags } = a;
  // A single named group is a group.
  const plain =
    (pattern.match(/\(\?<[A-Za-z]\w*>/g)?.length ?? 0) === 1
      ? pattern.replace(/\(\?<[A-Za-z]\w*>/, '(')
      : pattern;
  const isShort = plain.length <= MAX_PART_PATTERN;
  const c = isShort && flags.replace(/[gu]/g, '') === '' ? compileCapture(plain) : null;
  if (c === null || c.groups === 0) return { pattern: portable(source.trim()), part: null };
  return { pattern: null, part: (v) => (v.length > 1024 ? null : capture(c.program, v)) };
}

/** `label="(…)"` of a regular expression over `query_result`'s texts: the one label it takes. */
function takenLabel(source: string): string | null {
  const { pattern } = unwrap(source.trim());
  const m =
    /^(?:\^|\.\*\??)?[{,]?([A-Za-z_]\w*)=\\?"\(((?:\[\^\\?"\][*+])|(?:\.[*+]\?))\)\\?"/.exec(
      pattern,
    );
  const groups = pattern.match(/(^|[^\\])\((?!\?)/g)?.length ?? 0;
  return m?.[1] !== undefined && groups === 1 ? m[1] : null;
}

/** `{` after which a matcher of `selector` is written, or null when it isn't one selector. */
function withMatcher(selector: string, matcher: string): string | null {
  const s = selector.trim();
  if (s === '') return `{${matcher}}`;
  if (/^[A-Za-z_:][A-Za-z0-9_:]*$/.test(s)) return `${s}{${matcher}}`;
  if (!s.endsWith('}') || !/^[A-Za-z0-9_:]*\s*\{/.test(s)) return null;
  const inner = s.slice(0, -1).trimEnd();
  return `${inner}${inner.endsWith('{') || inner.endsWith(',') ? '' : ', '}${matcher}}`;
}

const byCollator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

/** The first listed value, by the source's order. */
function firstOf(values: readonly string[], raw: Rec): string | null {
  const s = number(raw, 'sort') ?? 0;
  if (s === 0) return values[0] ?? null;
  const cmp =
    s === 3 || s === 4 || s >= 7
      ? (a: string, b: string) => byCollator.compare(a, b)
      : s >= 5
        ? (a: string, b: string) => byCollator.compare(a.toLowerCase(), b.toLowerCase())
        : (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  const sorted = [...values].sort(cmp);
  return (s % 2 === 1 ? sorted[0] : sorted[sorted.length - 1]) ?? null;
}

class Planner {
  readonly plans = new Map<string, VarPlan>();
  readonly variables: PlannedVariable[] = [];
  readonly questions: VariableQuestion[] = [];
  readonly sources = new Map<string, string>();
  /** Variables whose values are still to be asked. */
  private readonly pending = new Set<string>();
  private readonly names = new Set<string>();
  /** What a variable whose All is its listed values lists; null: not known. */
  private readonly lists = new Map<string, readonly string[] | null>();

  private readonly answers: Answers;
  private readonly forced: Forced;

  /** The text boxes that another variable's query uses in a pattern. */
  private readonly inPattern: ReadonlySet<string>;

  constructor(answers: Answers, forced: Forced, inPattern: ReadonlySet<string>) {
    this.answers = answers;
    this.forced = forced;
    this.inPattern = inPattern;
  }

  private name(source: string, notes: Note[], at: string): string {
    let name = source;
    if (!VARIABLE_NAME.test(name) || name.startsWith('__')) {
      name = `v_${source.replace(/^_+/, '').replace(/[^A-Za-z0-9_]/g, '_')}`.slice(0, 60);
    }
    for (let n = 2; this.names.has(name); n++) name = `${name.replace(/_\d+$/, '')}_${String(n)}`;
    this.names.add(name);
    if (name !== source) notes.push(note('varRenamed', at, { name: source, to: name }));
    return name;
  }

  add(v: SourceVariable, name: string, cyclic: boolean): void {
    const notes: Note[] = [];
    const say = (code: NoteCode, args?: Record<string, string | number>): void => {
      notes.push(note(code, v.at, args));
    };
    const { at } = v;
    const safe = scrubAll(v.raw);
    let raw = safe.value;
    if (safe.secret) say('queryCredentials');
    if (text(raw, 'type') === 'query') {
      const lang = this.langOf(v.raw);
      const asks = lang === null ? null : scrubQuery(queryOf(v.raw, lang), lang);
      if (asks === null)
        say('varForeign', { type: typeName(sourceType([own(v.raw, 'datasource')], this.sources)) });
      else if (asks.secret) say('queryCredentials');
      raw = { ...raw, query: asks?.text ?? '', definition: '', lang };
    }
    const type = text(raw, 'type');
    const done = (
      def: BoardVariable | null,
      uses: readonly string[] = [],
      typed: readonly TextUse[] = [],
    ): void => {
      this.variables.push({ source: name, at, def, notes, uses, typed });
    };
    const asText = (value: string | null, fixed: boolean, said?: string, box?: true): void => {
      this.plans.set(name, {
        as: 'text',
        name,
        value,
        several: false,
        bare: false,
        empty: false,
        fixed,
        ...(box === undefined ? {} : { box }),
        ...(said === undefined ? {} : { said }),
      });
      done(null);
    };
    const open = (): void => {
      say('varUnresolved', { name });
      this.plans.set(name, {
        as: 'open',
        name,
        value: null,
        several: false,
        bare: false,
        empty: false,
        fixed: false,
      });
      done(null);
    };
    const cur = currentOf(raw);
    switch (type) {
      case 'datasource': {
        const type1 = text(raw, 'query');
        if (type1 !== '') this.sources.set(name, type1);
        say('varSource');
        asText(line(text(raw, 'current', 'text') || (cur.values[0] ?? ''), MAX_RUNES), false);
        return;
      }
      case 'adhoc': {
        // The base ones are there too, though the source doesn't show them.
        const n = list(raw, 'filters').length + list(raw, 'baseFilters').length;
        if (n > 0) say('varAdhocSet', { count: n });
        else say('varAdhoc');
        done(null);
        return;
      }
      case 'groupby':
        if (cur.values.length > 0) say('varKind', { kind: type });
        else say('varGroupBy');
        done(null);
        return;
      case 'textbox': {
        const value = cur.values[0] ?? text(raw, 'query');
        const force = this.forced.get(name) ?? (this.inPattern.has(name) ? 'pattern' : 'plain');
        if ((force !== 'plain' && force !== 'pattern') || !holdsText(value)) {
          say('varText', { value });
          asText(value, false, undefined, true);
          return;
        }
        const ours = this.name(name, notes, at);
        if (number(raw, 'hide') === 2) say('varHidden');
        this.plans.set(name, {
          as: 'variable',
          name: ours,
          value,
          several: false,
          bare: BARE.test(value),
          empty: false,
          fixed: false,
          typed: force,
        });
        done({
          name: ours,
          label: this.label(raw, name),
          kind: 'text',
          ...(value === '' ? {} : { default: [encoded(value)] }),
          ...(force === 'pattern' ? { pattern: true } : {}),
        });
        return;
      }
    }
    const force = this.forced.get(name);
    if (force === 'open') {
      open();
      return;
    }
    if (type === 'constant') {
      const value = text(raw, 'query') || (cur.values[0] ?? '');
      if (force === 'text' || !usable(value) || REGEX_CHARS.test(value)) {
        asText(value, true);
        return;
      }
      const ours = this.name(name, notes, at);
      this.plans.set(name, {
        as: 'variable',
        name: ours,
        value,
        several: false,
        bare: BARE.test(value),
        empty: false,
        fixed: true,
      });
      done({ name: ours, label: this.label(raw, name), kind: 'constant', values: [value] });
      return;
    }
    const chosen = { cur, multi: own(raw, 'multi') === true, all: own(raw, 'includeAll') === true };
    if (type === 'interval' || type === 'custom' || type === 'switch') {
      this.listed(raw, at, name, type, chosen, notes, force === 'text', {
        asText,
        open,
        done,
        say,
      });
      return;
    }
    if (type !== 'query') {
      say('varKind', { kind: type });
      open();
      return;
    }
    this.query(raw, at, name, chosen, notes, cyclic, force === 'text', { asText, open, done, say });
  }

  private label(raw: Rec, name: string): string {
    return line(text(raw, 'label'), 100) || line(name, 100);
  }

  /** A variable whose values stand in the file. */
  private listed(
    raw: Rec,
    at: string,
    name: string,
    type: string,
    chosen: Chosen,
    notes: Note[],
    inline: boolean,
    to: Ways,
  ): void {
    let values: string[];
    if (type === 'switch') {
      values = [text(raw, 'enabledValue') || 'true', text(raw, 'disabledValue') || 'false'];
      to.say('varNames');
    } else {
      const q = text(raw, 'query');
      const json = text(raw, 'valuesFormat') === 'json';
      const entries = json ? [] : customEntries(q);
      values = entries.length > 0 ? entries.map((e) => e.value) : savedOptions(raw);
      if (entries.some((e) => e.named) || json) to.say('varNames');
    }
    let cur = chosen.cur;
    if (type === 'interval') {
      const auto = cur.values.some((v) => v === 'auto' || v.startsWith('$__auto'));
      values = values.filter((v) => durationMs(v) !== null);
      if (auto) cur = { all: false, values: [] };
      if (auto || flag(raw, 'auto')) to.say('varAuto', { value: values[0] ?? '' });
    }
    values = [...new Set(values)].filter(usable);
    if (values.length > MAX_VALUES) {
      to.say('varCut', { count: values.length, max: MAX_VALUES });
      const kept = values.slice(0, MAX_VALUES);
      values = [
        ...kept,
        ...cur.values.filter((v) => values.includes(v) && !kept.includes(v)).slice(0, 1),
      ].slice(-MAX_VALUES);
    }
    if (values.length === 0) {
      if (cur.values.length > 0) values = cur.values.filter(usable);
      if (values.length === 0) {
        to.open();
        return;
      }
    }
    const hidden = number(raw, 'hide') === 2;
    const odd = values.some((v) => REGEX_CHARS.test(v));
    if (inline || (odd && (hidden || values.length === 1))) {
      // The source writes such a text into a regular expression as it is.
      const none = cur.values.length === 0;
      const whole = cur.all || (chosen.all && none);
      const picked = whole ? values : none ? values.slice(0, 1) : cur.values;
      if (inline) to.say('varTooMany', { value: picked.join(' | ') });
      else to.say('varRegexWritten', { value: picked.join(' | ') });
      to.asText(
        picked.length === 1 ? (picked[0] ?? '') : `(${picked.join('|')})`,
        !inline,
        saidOf(whole, picked),
      );
      return;
    }
    if (odd) to.say('varRegexValues');
    this.keep(
      raw,
      at,
      name,
      { ...chosen, cur },
      notes,
      { kind: 'custom', values },
      values,
      values[0] ?? null,
      to,
      [],
    );
  }

  private query(
    raw: Rec,
    at: string,
    name: string,
    chosen: Chosen,
    notes: Note[],
    cyclic: boolean,
    inline: boolean,
    to: Ways,
  ): void {
    const lang: QueryLang = own(raw, 'lang') === 'logql' ? 'logql' : 'promql';
    const got = this.selector(raw, lang, name, at);
    notes.push(...got.notes);
    const answer = got.query === null || cyclic ? null : this.ask(name, lang, got.query, got.uses);
    if (answer === 'pending') {
      this.wait(name);
      return;
    }
    const taken = answer === null || got.part === null ? answer : this.parts(answer, got.part);
    // A list that the source never asks for again is the saved one.
    const saved = savedOptions(raw);
    const frozen = number(raw, 'refresh') === 0 && saved.length > 0;
    if (got.query === null || got.part !== null || cyclic || frozen) {
      const lists = frozen
        ? [saved, taken ?? [], chosen.cur.values]
        : [taken ?? [], saved, chosen.cur.values];
      let values = lists.find((xs) => xs.some(usable))?.filter(usable) ?? [];
      if (values.length === 0) {
        to.open();
        return;
      }
      const all = values.length;
      values = values.slice(0, MAX_VALUES);
      to.say('varFixedList', { count: all });
      if (all > MAX_VALUES) to.say('varCut', { count: all, max: MAX_VALUES });
      if (inline) {
        this.inline(raw, chosen, values, to);
        return;
      }
      this.keep(
        raw,
        at,
        name,
        chosen,
        notes,
        { kind: 'custom', values },
        values,
        firstOf(values, raw),
        to,
        [],
      );
      return;
    }
    if (inline) {
      this.inline(raw, chosen, taken ?? [], to);
      return;
    }
    const query = { lang, text: got.query };
    if (taken?.length === 0) {
      const own1 = text(raw, 'allValue');
      const opensAll =
        chosen.all && (chosen.cur.all || chosen.cur.values.length === 0 || own1 !== '');
      // All with a value of its own is that value, whatever is listed. Else the source has an empty text, which
      // finds the series without the label: so does any value while no series has the label.
      const custom = opensAll && own1 !== '' && bytes(own1) <= MAX_ALL_BYTES ? own1 : null;
      const free =
        custom !== null
          ? []
          : got.label === '' || got.label === '__name__'
            ? null
            : got.query === `label_values(${got.label})`
              ? []
              : this.ask(`${name} (label)`, lang, `label_values(${got.label})`, []);
      if (free === 'pending') {
        this.wait(name);
        return;
      }
      if (custom === null) to.say(free?.length === 0 ? 'varNoLabel' : 'varEmpty');
      const ours = this.name(name, notes, at);
      this.plans.set(name, {
        as: 'variable',
        name: ours,
        value: null,
        several: true,
        bare: false,
        empty: custom === null,
        fixed: false,
        said: 'All',
        ...(got.label === '' ? {} : { label: got.label }),
      });
      to.done(
        {
          name: ours,
          label: this.label(raw, name),
          kind: 'query',
          query,
          multi: chosen.multi,
          includeAll: true,
          allValue: custom ?? '.*',
          default: [ALL],
          sort: sortOf(raw),
          refresh: refreshOf(raw),
        },
        got.uses,
        got.typed,
      );
      return;
    }
    if (taken === null) to.say('varUnchecked');
    this.keep(
      raw,
      at,
      name,
      chosen,
      notes,
      { kind: 'query', query, filter: got.filter },
      taken,
      taken === null ? null : firstOf(taken, raw),
      to,
      got.uses,
      got.typed,
    );
  }

  /** A variable whose question has no answer yet. */
  private wait(name: string): void {
    this.pending.add(name);
    this.plans.set(name, {
      as: 'variable',
      name,
      value: null,
      several: true,
      bare: false,
      empty: false,
      fixed: false,
    });
  }

  /** The variable as what it has picked now, written as the source writes it: one value, or a group of them. */
  private inline(raw: Rec, chosen: Chosen, values: readonly string[], to: Ways): void {
    const { cur, all, multi } = chosen;
    const whole = all && (cur.all || cur.values.length === 0);
    const picked = whole ? values : cur.values.length > 0 ? cur.values : values.slice(0, 1);
    to.say('varTooMany', { value: picked.join(' | ') });
    const own1 = text(raw, 'allValue');
    const said = saidOf(whole, picked);
    if (whole && own1 !== '') to.asText(own1, false, said);
    else if (picked.length === 0) to.asText(null, false);
    else if (!multi && !all) to.asText(picked[0] ?? null, false);
    else {
      const joined = picked.map(quoteRegex).join('|');
      const group = picked.length === 1 ? joined : `(${joined})`;
      if (bytes(group) <= MAX_ALL_BYTES) to.asText(group, false, said);
      else {
        to.say('varAllWide');
        to.asText('.+', false, said);
      }
    }
  }

  /** The language a variable asks in; null when its source speaks none that runs here. */
  private langOf(raw: Rec): QueryLang | null {
    const lang = sourceLang([own(raw, 'datasource')], this.sources);
    if (lang !== null) return runsHere(lang) ? lang : null;
    return typeof own(rec(raw, 'query'), 'stream') === 'string' ? 'logql' : 'promql';
  }

  private parts(values: readonly string[], part: (v: string) => string | null): string[] {
    return [...new Set(values.flatMap((v) => part(v) ?? []))].filter((v) => v !== '');
  }

  /** `label_values(…)` that lists what the source's query does; `query` null when there is none. */
  private selector(raw: Rec, lang: QueryLang, name: string, at: string): Selector {
    const notes: Note[] = [];
    const none: Selector = {
      query: null,
      label: '',
      filter: null,
      part: null,
      uses: [],
      typed: [],
      notes,
    };
    const source = queryOf(raw, lang);
    if (bytes(source) > MAX_QUERY_BYTES) return none;
    const got = convertRefs(source, lang, this.plans, at);
    // Only what a reference in a matcher becomes is of interest: the rest is said once, below.
    notes.push(...got.notes.filter((n) => n.code !== 'valueFixed'));
    if (got.missing !== null) return none;
    const regex = text(raw, 'regex');
    // A filter that names a variable is another one with each of its values.
    const named = scan(`"${oneForm(regex, (n) => this.plans.has(n)).text}"`, 'promql').refs;
    const moves = named.some((r) => this.plans.has(r.name)) || /\[\[\w+\]\]/.test(regex);
    const filter = moves ? { pattern: null, part: null } : filterOf(regex);
    const metrics = /^metrics\s*\((.*)\)$/s.exec(got.text);
    let q: { label: string; selector: string } | null = parseVariableQuery(lang, got.text);
    let part = filter?.part ?? null;
    let pattern = part === null ? (filter?.pattern ?? null) : null;
    if (q === null && metrics !== null && lang === 'promql') {
      // Found anywhere in the name, unlike a filter.
      const p = portable(`/${(metrics[1] ?? '').trim()}/`);
      if (p !== null) q = { label: '__name__', selector: `{__name__=~"${quoteBody(p, true)}"}` };
    }
    const result = /^query_result\s*\((.*)\)$/s.exec(got.text)?.[1]?.trim();
    if (
      q === null &&
      result !== undefined &&
      /^[A-Za-z0-9_:]*\s*(\{[^{}]*\})?$/.test(result) &&
      result !== ''
    ) {
      const label = takenLabel(text(raw, 'regex'));
      if (label !== null) {
        q = { label, selector: result };
        part = null;
        pattern = null;
        notes.push(note('varQuery', at, { query: source }));
      }
    }
    // The store of logs lists the values of streams only: a metric's name there is an error in the source too.
    if (q === null || (lang === 'logql' && q.selector !== '' && !q.selector.startsWith('{')))
      return none;
    if (filter !== null && filter.part === null && filter.pattern === null) {
      notes.push(note('varFilterDropped', at, { regex: text(raw, 'regex') }));
    }
    let selector = q.selector;
    if (pattern !== null && pattern !== '.*') {
      const next = withMatcher(selector, `${q.label}=~"${quoteBody(pattern, true)}"`);
      if (next === null) {
        notes.push(note('varFilterDropped', at, { regex: text(raw, 'regex') }));
        pattern = null;
      } else {
        selector = next;
        notes.push(note('varFilter', at, { regex: text(raw, 'regex') }));
      }
    }
    const query =
      selector === '' ? `label_values(${q.label})` : `label_values(${selector}, ${q.label})`;
    if (bytes(query) > 4096 || parseVariableQuery(lang, query) === null || got.uses.includes(name))
      return none;
    return {
      query,
      label: q.label,
      filter: pattern,
      part,
      uses: got.uses,
      typed: got.typed,
      notes,
    };
  }

  /** The answer to a variable's question; `pending` when it is still to be asked, or waits for another's. */
  private ask(
    name: string,
    lang: QueryLang,
    query: string,
    uses: readonly string[],
  ): readonly string[] | null | 'pending' {
    if (this.answers.has(name)) return this.answers.get(name) ?? null;
    if (uses.some((u) => this.pending.has(u))) return 'pending';
    const vars: Record<string, VarValue> = {};
    for (const u of uses) {
      const v = this.selection(u);
      if (v === null) continue;
      if (v.value === null) return null;
      vars[this.plans.get(u)?.name ?? u] = v.value;
    }
    this.questions.push({ name, lang, query, vars });
    return 'pending';
  }

  /** What a variable has picked when the board opens, null when that isn't known; no answer for no variable. */
  private selection(source: string): { readonly value: VarValue | null } | null {
    const p = this.variables.find((v) => v.source === source);
    const plan = this.plans.get(source);
    if (p?.def == null || plan?.as !== 'variable') return null;
    if (plan.typed !== undefined)
      return { value: textValue(plan.value ?? '', plan.typed === 'pattern') };
    const d = p.def.default ?? [];
    if (d.includes(ALL)) {
      if (p.def.allMode !== 'listed') return { value: { all: p.def.allValue ?? '.*' } };
      const values = this.lists.get(source) ?? [];
      // An unknown list asks as widely as it can be.
      const known = values.length > 0 && sendable(values);
      return { value: known ? { values: [...values].sort() } : { all: '.+' } };
    }
    if (d.length > 0)
      return { value: { values: d.map((x) => (x.startsWith('$') ? x.slice(1) : x)) } };
    return { value: plan.value === null ? null : { values: [plan.value] } };
  }

  /** A board variable with its selection. `values`: what it lists, null when that isn't known. */
  private keep(
    raw: Rec,
    at: string,
    name: string,
    chosen: Chosen,
    notes: Note[],
    body: Body,
    values: readonly string[] | null,
    first: string | null,
    to: Ways,
    uses: readonly string[],
    typed: readonly TextUse[] = [],
  ): void {
    const { cur, multi, all } = chosen;
    const ours = this.name(name, notes, at);
    const own1 = text(raw, 'allValue');
    let allValue: string | undefined;
    if (all) {
      if (own1 !== '' && bytes(own1) <= MAX_ALL_BYTES) allValue = own1;
      else if (body.kind === 'query' && body.filter !== null) allValue = body.filter;
      else if (own1 !== '') {
        allValue = '.+';
        to.say('varAllWide');
      } else {
        this.lists.set(name, values);
        // The board takes every value of the label then, or says that they are too many.
        if (values !== null && !sendable(values)) to.say('varAllWide');
      }
    }
    const listed = all && allValue === undefined;
    if (this.forced.get(name) === 'label' && EMPTY_TOO.test(allValue ?? '-')) {
      allValue = '.+';
      to.say('varAllWide');
    }
    const picked = cur.values.filter((v) => usable(v) && (values === null || values.includes(v)));
    // With All the source opens on it unless a listed value was saved.
    const chosenAll = all && (cur.all || picked.length === 0);
    const some = multi ? [...new Set(picked)].slice(0, MAX_VALUES) : picked.slice(0, 1);
    const def: BoardVariable = {
      name: ours,
      label: this.label(raw, name),
      kind: body.kind,
      ...(body.kind === 'custom' ? { values: [...body.values] } : { query: { ...body.query } }),
      multi,
      includeAll: all,
      ...(allValue === undefined ? {} : { allValue }),
      ...(listed ? { allMode: 'listed' as const } : {}),
      ...(chosenAll ? { default: [ALL] } : some.length > 0 ? { default: some.map(encoded) } : {}),
      sort: body.kind === 'custom' ? 'none' : sortOf(raw),
      ...(body.kind === 'query' ? { refresh: refreshOf(raw) } : {}),
    };
    if (def.default === undefined && first !== null && (number(raw, 'sort') ?? 0) >= 3)
      def.default = [encoded(first)];
    if (number(raw, 'hide') === 2) to.say('varHidden');
    this.plans.set(name, {
      as: 'variable',
      name: ours,
      value: chosenAll ? first : (some[0] ?? first),
      several: multi || all,
      bare: values !== null && values.length > 0 && values.every((v) => BARE.test(v)),
      empty: false,
      fixed: false,
      ...(chosenAll || some.length > 0 ? { said: saidOf(chosenAll, some) } : {}),
      ...(chosenAll && EMPTY_TOO.test(allValue ?? '-') ? { wide: true } : {}),
    });
    to.done(def, uses, typed);
  }
}

interface Chosen {
  readonly cur: Current;
  readonly multi: boolean;
  readonly all: boolean;
}
interface Selector {
  readonly query: string | null;
  /** The label it lists, '' for none. */
  readonly label: string;
  readonly filter: string | null;
  readonly part: ((v: string) => string | null) | null;
  readonly uses: readonly string[];
  readonly typed: readonly TextUse[];
  readonly notes: Note[];
}
type Body =
  | { readonly kind: 'custom'; readonly values: readonly string[] }
  | {
      readonly kind: 'query';
      readonly query: { readonly lang: QueryLang; readonly text: string };
      readonly filter: string | null;
    };
interface Ways {
  readonly asText: (value: string | null, fixed: boolean, said?: string) => void;
  readonly open: () => void;
  readonly done: (
    def: BoardVariable | null,
    uses?: readonly string[],
    typed?: readonly TextUse[],
  ) => void;
  readonly say: (code: NoteCode, args?: Record<string, string | number>) => void;
}

const refreshOf = (raw: Rec): 'load' | 'timeChange' =>
  number(raw, 'refresh') === 2 ? 'timeChange' : 'load';

/** The references of a variable's own query to `names`, and whether one is a pattern there. */
function ownRefs(
  raw: Rec,
  names: ReadonlySet<string>,
): readonly { readonly name: string; readonly pattern: boolean }[] {
  if (text(raw, 'type') !== 'query') return [];
  const q = own(raw, 'query');
  const s =
    typeof q === 'string' ? q : [text(q, 'query'), text(q, 'stream'), text(q, 'label')].join(' ');
  const one = oneForm(s, (n) => names.has(n));
  return scan(one.text, 'promql').refs.flatMap((r) =>
    names.has(r.name)
      ? [{ name: r.name, pattern: r.place === 're' && !one.escaped.has(r.from) }]
      : [],
  );
}

interface Ordered {
  readonly name: string;
  readonly v: SourceVariable;
  /** It uses itself, maybe through others. */
  readonly cyclic: boolean;
}
const orders = new WeakMap<readonly SourceVariable[], readonly Ordered[]>();

/** The variables with a name, each after those that it uses. The same for every plan of a board. */
function inOrder(vs: readonly SourceVariable[]): readonly Ordered[] {
  const have = orders.get(vs);
  if (have !== undefined) return have;
  const named = new Map<string, SourceVariable>();
  for (const v of vs) {
    const name = text(v.raw, 'name');
    if (name !== '' && !named.has(name)) named.set(name, v);
  }
  const names = new Set(named.keys());
  const left = new Map(
    [...named].map(([name, v]) => [name, { v, uses: ownRefs(v.raw, names).map((r) => r.name) }]),
  );
  const out: Ordered[] = [];
  while (left.size > 0) {
    const free = [...left].find(([name, x]) => x.uses.every((d) => d === name || !left.has(d)));
    const next = free ?? [...left][0];
    if (next === undefined) break;
    const [name, { v, uses }] = next;
    left.delete(name);
    out.push({ name, v, cyclic: free === undefined || uses.includes(name) });
  }
  orders.set(vs, out);
  return out;
}

/** Every variable in the order of their use, with what is still to be asked. */
export function planVariables(
  vs: readonly SourceVariable[],
  answers: Answers,
  forced: Forced,
): VariablePlan {
  const boxes = new Set(
    vs.filter((v) => text(v.raw, 'type') === 'textbox').map((v) => text(v.raw, 'name')),
  );
  const inPattern = vs.flatMap((v) => ownRefs(v.raw, boxes)).filter((r) => r.pattern);
  const p = new Planner(answers, forced, new Set(inPattern.map((r) => r.name)));
  for (const { v, name, cyclic } of inOrder(vs)) p.add(v, name, cyclic);
  return { plans: p.plans, variables: p.variables, questions: p.questions, sources: p.sources };
}
