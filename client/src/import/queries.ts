/**
 * A source's query texts (#888 M5): macros, minimum steps and variables written so that the server plans them, and
 * the source's answer stays the same. What can't be carried is written in as its value now, with a note. Pure.
 */
import type { QueryLang } from '../api/types';
import { mayRank } from '../boards/rank';
import { MAX_TITLE } from '../boards/spec';
import { line } from './json';
import { note, type Note, type NoteCode } from './report';
import { functionsAround, promShape } from './promShape';
import {
  blanked,
  closedToValues,
  quoteBody,
  referenceAt,
  scan,
  unquote,
  type QuotedText,
  type Ref,
} from './refs';
import { quoteRegex } from './regex';

/** What became of a source variable, as a query text needs to know it. */
export interface VarPlan {
  /**
   * `variable`: a board variable, a reference stays one. `text`: no variable, its value is written in. `open`:
   * nobody knows its values, so a matcher takes any and every other use has no answer.
   */
  readonly as: 'variable' | 'text' | 'open';
  /** Its name on the board. */
  readonly name: string;
  /** Its value now, the first listed for All; null when none is known. */
  readonly value: string | null;
  /** It can hold several values or All. */
  readonly several: boolean;
  /** Every value is a number or a duration, which may stand outside strings. */
  readonly bare: boolean;
  /** It lists nothing: a negative matcher compares with the empty text. */
  readonly empty: boolean;
  /** It opens on All, and its All takes the empty text too. */
  readonly wide?: boolean;
  /** The label whose values it lists; elsewhere nobody has asked for what an empty one finds. */
  readonly label?: string;
  /** Writing the value in loses nothing: a constant. */
  readonly fixed: boolean;
  /** What a title says instead of `value`, which can be a pattern or the first of several. */
  readonly said?: string;
}

export type VarPlans = ReadonlyMap<string, VarPlan>;

export interface ConvertedText {
  readonly text: string;
  readonly notes: readonly Note[];
  /** The source variable without which the text can't be written; null when it can. */
  readonly missing: string | null;
  /** The source variables it uses. */
  readonly uses: readonly string[];
}

const MACROS = new Set(['__interval', '__rate_interval', '__range', '__range_s', '__range_ms']);
/** Formats that write a value as it stands in a matcher. */
const PLAIN_FORMATS = new Set(['', 'regex', 'pipe', 'raw', 'glob']);
const LONG_FORM =
  /\$\{([A-Za-z_][A-Za-z0-9_]*)(?:\.([A-Za-z_][A-Za-z0-9_.]*))?(?::([a-z]+(?::[^{}]*)?))?\}/g;
const SQUARE_FORM = /\[\[([A-Za-z_][A-Za-z0-9_]*)(?::([a-z]+))?\]\]/g;

/** Every way to write a reference as `${name}`, and the formats that do more than write the value. */
export function oneForm(
  text: string,
  known: (name: string) => boolean,
): { text: string; formats: string[] } {
  const formats: string[] = [];
  const as = (whole: string, name: string, format: string | undefined): string => {
    if (!PLAIN_FORMATS.has(format ?? '')) formats.push(`${name}:${format ?? ''}`);
    return whole === `\${${name}}` ? whole : `\${${name}}`;
  };
  return {
    text: text
      .replace(SQUARE_FORM, (w, name: string, f?: string) => (known(name) ? as(w, name, f) : w))
      .replace(LONG_FORM, (w, name: string, field?: string, f?: string) => {
        // The text of a value is another one than the value.
        if (field !== undefined && field !== 'value') formats.push(`${name}.${field}`);
        return as(w, name, f);
      }),
    formats,
  };
}

/** A duration in ms, `1m30s`, or a number of seconds; null for anything else. */
export function durationMs(s: string): number | null {
  const t = s.trim().replace(/^>=?\s*/, '');
  if (/^\d+(\.\d+)?$/.test(t)) return Number(t) * 1000;
  const units: Readonly<Record<string, number>> = {
    ms: 1,
    s: 1e3,
    m: 6e4,
    h: 36e5,
    d: 864e5,
    w: 6048e5,
    y: 31536e6,
  };
  if (!/^(\d+(ms|[smhdwy]))+$/.test(t)) return null;
  let ms = 0;
  for (const m of t.matchAll(/(\d+)(ms|[smhdwy])/g)) ms += Number(m[1]) * (units[m[2] ?? ''] ?? 0);
  return ms > 0 ? ms : null;
}

/** The largest of d, h, m, s that divides `ms`, as the server writes one. */
export function duration(ms: number): string {
  for (const [u, n] of [
    ['d', 864e5],
    ['h', 36e5],
    ['m', 6e4],
    ['s', 1e3],
  ] as const) {
    if (ms % n === 0) return `${String(ms / n)}${u}`;
  }
  return `${String(Math.round(ms))}ms`;
}

export interface MinStep {
  /** The query's own, in ms. */
  readonly query: number | null;
  /** The panel's, in ms. */
  readonly panel: number | null;
  /** The query's step factor. */
  readonly factor: number;
  /** One that is not a plain duration, as it is written. */
  readonly unsure?: string;
  /** A log query's own step or resolution is set. */
  readonly log?: boolean;
  /** The panel's most points, which give the source its step. */
  readonly points?: number | null;
}

export const NO_MIN_STEP: MinStep = { query: null, panel: null, factor: 1 };
const SCRAPE = 15_000;

interface Edit {
  readonly from: number;
  readonly to: number;
  readonly text: string;
}

function apply(s: string, edits: readonly Edit[]): string {
  let out = '';
  let from = 0;
  for (const e of [...edits].sort((a, b) => a.from - b.from)) {
    out += s.slice(from, e.from) + e.text;
    from = e.to;
  }
  return out + s.slice(from);
}

const refText = (s: string, name: string, next: string): string =>
  /[A-Za-z0-9_]/.test(next) || s.startsWith('${') ? `\${${name}}` : `$${name}`;

/** The step macros of a text with a minimum step (M5, and the addendum of the plan's second review). */
function steps(
  text: string,
  lang: QueryLang,
  min: MinStep,
  at: string,
): { text: string; notes: Note[] } {
  const notes: Note[] = [];
  const edits: Edit[] = [];
  const say = (code: NoteCode, args?: Record<string, string | number>): void => {
    notes.push(note(code, at, args));
  };
  const refs = scan(text, lang).refs;
  const windows = refs.filter((r) => r.name === '__rate_interval').map((r) => r.from);
  const around = new Map(
    lang === 'promql' && min.query === null && min.panel !== null && min.panel > SCRAPE
      ? functionsAround(text, windows).map((f, i) => [windows[i] ?? 0, f])
      : [],
  );
  const own = min.query ?? min.panel;
  let macro = false;
  for (const r of refs) {
    if (r.name === '__interval') {
      macro = true;
      if (own === null) continue;
      edits.push({ from: r.from, to: r.to, text: duration(own) });
      say('minStepInterval', { step: duration(own) });
    } else if (r.name === '__rate_interval' && lang === 'logql') {
      macro = true;
      say('logWindow');
    } else if (r.name === '__rate_interval') {
      macro = true;
      if (min.query !== null) {
        if (min.query > SCRAPE) {
          edits.push({ from: r.from, to: r.to, text: duration(4 * min.query) });
          say('minStepRate', { step: duration(min.query), window: duration(4 * min.query) });
        } else if (min.query < SCRAPE) say('minStepWindow', { step: duration(min.query) });
      } else if (min.panel !== null && min.panel > SCRAPE) {
        // The source's window grows with the step, as this macro's does; only while the step here is shorter
        // than the minimum there do they differ: 60 s against 75 s for a minimum of 1m.
        const f = around.get(r.from);
        const mild = (f === 'rate' || f === 'irate') && min.panel <= 60_000;
        say(mild ? 'minStepRateLeft' : 'minStepWindow', { step: duration(min.panel) });
      }
    }
  }
  if (min.factor > 1) say(macro ? 'stepFactor' : 'minStepDropped');
  else if (!macro && (own !== null || min.unsure !== undefined || min.log === true))
    say('minStepDropped');
  // `$__interval_ms` too is the step.
  if (macro || refs.some((r) => r.name === '__interval_ms')) {
    if (min.unsure !== undefined) say('minStepUnsure', { step: min.unsure });
    if (min.log === true) say('logStep');
    if (min.points != null) say('maxPoints', { points: min.points });
  }
  return { text: apply(text, edits), notes };
}

/** What a string of a query is made of: its own text (decoded), a value written in, or a reference that stays. */
type Piece =
  | { readonly kind: 'text'; readonly s: string }
  | { readonly kind: 'value'; readonly s: string }
  | { readonly kind: 'ref'; readonly s: string };

const NEGATIVE = new Set(['!=', '!~']);

/** The operator that takes a regular expression in place of `op`. */
const asRegex = (op: string): string =>
  op === '=' ? '=~' : op === '!=' ? '!~' : op === '|=' ? '|~' : op;

class Writer {
  readonly edits: Edit[] = [];
  readonly notes: Note[] = [];
  readonly uses = new Set<string>();
  missing: string | null = null;

  private readonly s: string;
  private readonly plans: VarPlans;
  private readonly at: string;

  constructor(s: string, plans: VarPlans, at: string) {
    this.s = s;
    this.plans = plans;
    this.at = at;
  }

  /** The value of `v` to write in; in a string, the empty text for a variable that lists nothing, as in the source. */
  private value(source: string, v: VarPlan, quoted: boolean): string {
    if (v.empty && quoted) return '';
    if (v.value === null) this.missing ??= source;
    else if (v.as === 'text' && !v.fixed)
      return v.value; // said once, at the variable
    else if (v.fixed) this.notes.push(note('valueFixed', this.at, { name: source }));
    else this.notes.push(note('valueWritten', this.at, { name: source, value: v.value }));
    return v.value ?? '';
  }

  /** A reference outside strings and comments. */
  top(r: Ref, lang: QueryLang): void {
    const v = this.plans.get(r.name);
    if (v === undefined) {
      this.notes.push(note('unknownVariable', this.at, { name: r.name }));
      return;
    }
    this.uses.add(r.name);
    const keep = v.as === 'variable' && v.bare && !v.several && lang === 'promql';
    const text = keep
      ? refText(this.s.slice(r.from), v.name, this.s.charAt(r.to))
      : this.value(r.name, v, false);
    this.edits.push({ from: r.from, to: r.to, text });
  }

  comment(r: Ref): void {
    this.edits.push({ from: r.from, to: r.to, text: r.name });
  }

  quoted(q: QuotedText): void {
    const refs = q.refs.filter((r) => !r.name.startsWith('__') || this.plans.has(r.name));
    if (refs.length === 0) return;
    const known = refs.map((r) => ({ r, v: this.plans.get(r.name) }));
    for (const { r, v } of known) {
      if (v === undefined) this.notes.push(note('unknownVariable', this.at, { name: r.name }));
      else this.uses.add(r.name);
    }
    const op = q.op?.text ?? '';
    const matcher = q.place === 'eq' || q.place === 're';
    for (const { r, v } of known) {
      if (v?.empty === true && !NEGATIVE.has(op) && matcher && q.label !== v.label)
        this.notes.push(note('emptyElsewhere', this.at, { name: r.name }));
    }
    const plans = known.flatMap((x) => (x.v === undefined ? [] : [x.v]));
    // Where the source compares with an empty text, so does a negative matcher here.
    const none = (v: VarPlan): boolean => NEGATIVE.has(op) && (v.as === 'open' || v.empty);
    const regex =
      q.place === 're' ||
      (q.place === 'eq' &&
        plans.some((v) => !none(v) && (v.as === 'open' || (v.as === 'variable' && v.several))));
    const pieces = this.pieces(q, known, matcher, regex, none);
    if (pieces === null) return;
    if (regex && q.place === 'eq' && q.op !== null) {
      this.edits.push({ from: q.op.from, to: q.op.from + q.op.text.length, text: asRegex(op) });
    }
    // A text that keeps every reference under its name, and its operator, stays as it is written.
    const same =
      regex === (q.place === 're') &&
      known.every(({ r, v }) => v?.as === 'variable' && v.name === r.name) &&
      pieces.every((p) => p.kind !== 'value');
    if (same) return;
    const literal = (s: string): string => (regex && q.place === 'eq' ? quoteRegex(s) : s);
    const body = pieces
      .map((p, i) => {
        if (p.kind === 'text') return quoteBody(literal(p.s), true);
        if (p.kind === 'value') return quoteBody(p.s, true);
        // In braces before a letter, or before an empty value, since what comes after that must not join the name.
        const next = pieces[i + 1];
        const after = next === undefined ? '' : next.kind === 'ref' ? '$' : next.s.charAt(0) || '_';
        return refText('', p.s, after);
      })
      .join('');
    this.edits.push({ from: q.from, to: q.to, text: `"${body}"` });
  }

  private pieces(
    q: QuotedText,
    known: readonly { r: Ref; v: VarPlan | undefined }[],
    matcher: boolean,
    regex: boolean,
    none: (v: VarPlan) => boolean,
  ): Piece[] | null {
    const out: Piece[] = [];
    const end = q.to - (this.s[q.to - 1] === q.quote && q.to - 1 > q.from ? 1 : 0);
    let from = q.from + 1;
    let before = '';
    const own = (to: number): boolean => {
      if (to === from) return true;
      const s = unquote(this.s.slice(from, to), q.quote);
      if (s === null) return false;
      out.push({ kind: 'text', s });
      before += s;
      return true;
    };
    for (const { r, v } of known) {
      if (!own(r.from)) return this.unreadable(known);
      from = r.to;
      if (v === undefined) {
        // The source has no such variable: there it is plain text.
        const s = this.s.slice(r.from, r.to);
        out.push({ kind: 'text', s });
        before += s;
      } else if (matcher && none(v)) {
        out.push({ kind: 'value', s: '' });
      } else if (v.as === 'open' && matcher) {
        out.push({ kind: 'value', s: '.*' });
        before += '.*';
      } else if (
        v.as === 'variable' &&
        matcher &&
        !(regex && q.place === 're' && closedToValues(before))
      ) {
        out.push({ kind: 'ref', s: v.name });
        before += 'x';
      } else {
        const value = this.value(r.name, v, true);
        // In a matcher's own regular expression the source writes a value as it is.
        const s = regex && q.place === 'eq' ? quoteRegex(value) : value;
        out.push({ kind: 'value', s });
        before += s;
      }
    }
    return own(end) ? out : this.unreadable(known);
  }

  /** A string with an escape that isn't one: it stays, and the variables in it are said to be unsafe. */
  private unreadable(known: readonly { r: Ref; v: VarPlan | undefined }[]): null {
    this.missing ??= known[0]?.r.name ?? '';
    return null;
  }
}

/** `text` with its variables as the board has them; nothing else of it changes. */
export function convertRefs(
  text: string,
  lang: QueryLang,
  plans: VarPlans,
  at: string,
): ConvertedText {
  const one = oneForm(text, (n) => plans.has(n));
  const notes: Note[] = one.formats.map((f) => note('format', at, { format: f }));
  if (lang === 'logql') {
    // The server refuses a comment in a log query (T09-002).
    one.text = apply(
      one.text,
      scan(one.text, lang).comments.map(([from, to]) => ({ from, to, text: '' })),
    );
  }
  const s = scan(one.text, lang);
  const w = new Writer(one.text, plans, at);
  for (const r of s.refs) {
    if (r.place === 'comment') w.comment(r);
    else if (r.name.startsWith('__') && !plans.has(r.name)) {
      if (!MACROS.has(r.name)) notes.push(note('macro', at, { name: `$${r.name}` }));
    } else if (r.place === 'top') w.top(r, lang);
  }
  for (const q of s.strings) w.quoted(q);
  return {
    text: apply(one.text, w.edits),
    notes: [...notes, ...w.notes],
    missing: w.missing,
    uses: [...w.uses],
  };
}

/** One query text for the board. */
export function convertText(
  source: string,
  lang: QueryLang,
  plans: VarPlans,
  min: MinStep,
  at: string,
): ConvertedText {
  let text = source.replaceAll('${__auto}', '$__auto');
  const notes: Note[] = [];
  const auto = scan(text, lang).refs.filter((r) => r.name === '__auto');
  if (auto.length > 0) {
    text = apply(
      text,
      auto.map((r) => ({ from: r.from, to: r.to, text: '$__interval' })),
    );
    notes.push(note('macroAuto', at));
  }
  const stepped = steps(text, lang, min, at);
  const got = convertRefs(stepped.text, lang, plans, at);
  notes.push(...stepped.notes, ...got.notes);
  if (lang === 'promql' && got.missing === null && promShape(got.text).bare) {
    // The server shows a bare counter as a rate, and knows counters by metadata that isn't here to see.
    notes.push(note('bareSelector', at));
    return { ...got, text: `(${got.text}\n)`, notes };
  }
  return { ...got, notes };
}

/** `rankBy` of a text: the source ranks a top-k at each step. */
export function rankOf(text: string, lang: QueryLang): { rankBy?: 'step' } {
  return lang === 'promql' && mayRank(text) ? { rankBy: 'step' } : {};
}

/** A plain text with each reference as `write` has it, by its name in the source; null: it stays as written. */
function written(
  s: string,
  plans: VarPlans,
  write: (name: string, braced: boolean) => string | null,
): { readonly text: string; readonly left: readonly string[] } {
  const src = oneForm(s, (n) => plans.has(n)).text;
  const left: string[] = [];
  let out = '';
  for (let i = 0; i < src.length;) {
    const r = src[i] === '$' ? referenceAt(src, i) : null;
    if (r === null) {
      out += src.charAt(i++);
      continue;
    }
    const text = write(r.name, src[i + 1] === '{');
    if (text === null) left.push(r.name);
    out += text ?? src.slice(i, r.to);
    i = r.to;
  }
  return { text: out, left };
}

/** A legend or other plain text with the values its variables have now. */
export function fillIn(
  s: string,
  plans: VarPlans,
): { readonly text: string; readonly filled: readonly string[]; readonly left: readonly string[] } {
  const filled: string[] = [];
  const got = written(s, plans, (name) => {
    const v = plans.get(name);
    if (v === undefined || v.value === null) return null;
    if (!v.fixed) filled.push(name);
    return v.value;
  });
  return { ...got, filled };
}

/** What a title says of the variables of a board. */
export interface TitleVariables {
  readonly plans: VarPlans;
  /** The variables that the board has, by their names in the source: a title follows them (SRF-080). */
  readonly kept: ReadonlySet<string>;
}

/** How many of several values a title names, as the board does (`shownTitle`). */
const NAMED = 3;

/** What a title says of a pick that is written into it: "All", or the first values and the count of the rest. */
export function saidOf(all: boolean, values: readonly string[]): string {
  if (all) return 'All';
  const more = values.length - NAMED;
  return values.slice(0, NAMED).join(', ') + (more > 0 ? ` +${String(more)}` : '');
}

/**
 * The title of a panel or section: a variable that the board has stays one, by its name here; any other is what it has
 * picked. `pinned`: those whose value the panel's queries have for good, so that its title has it too.
 */
export function titleText(
  s: string,
  v: TitleVariables,
  pinned: ReadonlySet<string> = new Set(),
): {
  readonly text: string;
  /** The names that stay as written: nobody knows a value of them. */
  readonly left: readonly string[];
  /** The variables whose pick is written in, constants apart. */
  readonly filled: readonly string[];
} {
  const filled = new Set<string>();
  const got = written(s, v.plans, (name, braced) => {
    const plan = v.plans.get(name);
    if (plan === undefined) return null;
    if (v.kept.has(name) && !(pinned.has(name) && plan.value !== null))
      return braced ? `\${${plan.name}}` : `$${plan.name}`;
    const text = plan.said ?? plan.value;
    if (text !== null && !plan.fixed) filled.add(name);
    return text;
  });
  return { text: line(got.text, MAX_TITLE), left: [...new Set(got.left)], filled: [...filled] };
}

/**
 * Whether a text of a query without a stated language is a log query: a selector alone, or one with a pipeline. A
 * comparison with a number is none. `sure` false when the text can be of either language.
 */
export function looksLikeLogs(text: string): { readonly logs: boolean; readonly sure: boolean } {
  const x = scan(text, 'logql');
  const plain = blanked(text, x);
  // PromQL has no `|` outside strings.
  if (plain.includes('|')) return { logs: true, sure: true };
  if (/\b(bytes_rate|bytes_over_time)\s*\(\s*\{/.test(plain)) return { logs: true, sure: true };
  // A selector, then `!=` or `!~` and a string: PromQL compares with numbers only.
  let before = '';
  let from = 0;
  for (const [a, b] of x.skipped) {
    const gap = `${before}${plain.slice(from, a)}`.trimEnd();
    if (text[a] !== '#' && /[)}]\s*!(=|~)$/.test(gap.slice(-200)))
      return { logs: true, sure: true };
    before = gap.slice(-200);
    from = b;
  }
  // `{a="b"}` without a metric's name: PromQL takes it, but hardly anybody writes it.
  const nameless = /(^|[^A-Za-z0-9_:\s])\s*\{/.test(plain) && !text.includes('__name__');
  return nameless ? { logs: true, sure: false } : { logs: false, sure: true };
}

/** A string literal of PromQL whose `$` are not read as references by the server. */
const promString = (s: string): string => `"${quoteBody(s, true)}"`;
/** A text as the replacement of `label_replace`, which reads `$1` and `${name}` itself, and `$$` as `$`. */
const replacement = (s: string): string => s.replaceAll('$', '$$$$');

/** The label that a packed query names its series by, and the one that keeps its queries apart. */
export const PACK_NAME = 'import_name';
export const PACK_REF = 'import_ref';
export const PACK_LEGEND = `{{${PACK_NAME}}}`;

type LegendPart = { readonly text: string } | { readonly label: string };

export function legendParts(legend: string): LegendPart[] {
  const out: LegendPart[] = [];
  let from = 0;
  for (const m of legend.matchAll(/\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g)) {
    if (m.index > from) out.push({ text: legend.slice(from, m.index) });
    out.push({ label: m[1] ?? '' });
    from = m.index + m[0].length;
  }
  if (from < legend.length) out.push({ text: legend.slice(from) });
  return out;
}

/** The most parts of a legend that a packed query builds. */
export const MAX_LEGEND_PARTS = 9;

/** A query of a packed ref: its series carry their legend and their source's ref as labels. */
export function packed(text: string, legend: string, ref: string): string {
  const scalar = promShape(text).scalar;
  let q = scalar ? `vector(${text}\n)` : `(${text}\n)`;
  const parts = legendParts(legend);
  const first = parts[0];
  const start = first !== undefined && 'text' in first ? first.text : '';
  if (start !== '') {
    q = `label_replace(${q}, ${promString(PACK_NAME)}, ${promString(replacement(start))}, "", "")`;
  }
  for (const p of start === '' ? parts : parts.slice(1)) {
    q =
      'label' in p
        ? `label_join(${q}, ${promString(PACK_NAME)}, "", ${promString(PACK_NAME)}, ${promString(p.label)})`
        : `label_replace(${q}, ${promString(PACK_NAME)}, ${promString(`\${1}${replacement(p.text)}`)}, ${promString(PACK_NAME)}, "(.*)")`;
  }
  return `label_replace(${q}, ${promString(PACK_REF)}, ${promString(ref)}, "", "")`;
}
