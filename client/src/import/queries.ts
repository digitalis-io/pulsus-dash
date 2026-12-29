/**
 * A source's query texts (#888 M5): macros and variables written so that the server plans them, and
 * the source's answer stays the same. What can't be carried is written in as its value now, with a note. Pure.
 */
import type { QueryLang } from '../api/types';
import { mayRank } from '../boards/rank';
import { MAX_TITLE } from '../boards/spec';
import { line } from './json';
import { note, type Note, type NoteCode } from './report';
import { promShape } from './promShape';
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
import { sourceText, textPlace, type TextUse } from './texts';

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
  /** It was a text box, and is a text variable of this kind: how it is used decides (`texts.ts`). */
  readonly typed?: 'plain' | 'pattern';
  /** It is a text box whose text is written in. */
  readonly box?: true;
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
  /** Where it uses those that are text variables. */
  readonly typed: readonly TextUse[];
}

const MACROS = new Set(['__interval', '__rate_interval', '__range', '__range_s', '__range_ms']);
/** Formats that write a value as it stands in a matcher; `regex` does for a picked value, and escapes a text box. */
const PLAIN_FORMATS = new Set(['', 'regex', 'pipe', 'raw', 'glob']);
/** `[[name:format]]` and `${name.field:format}`. */
const FORMS =
  /\[\[([A-Za-z_][A-Za-z0-9_]*)(?::([a-z]+))?\]\]|\$\{([A-Za-z_][A-Za-z0-9_]*)(?:\.([A-Za-z_][A-Za-z0-9_.]*))?(?::([a-z]+(?::[^{}]*)?))?\}/g;

/** Every way to write a reference as `${name}`, and the formats that do more than write the value. */
export function oneForm(
  text: string,
  known: (name: string) => boolean,
): {
  readonly text: string;
  readonly formats: readonly string[];
  /** Where in `text` the references are that the source escapes for a regular expression. */
  readonly escaped: ReadonlySet<number>;
} {
  // Those in square brackets first, as they are noted.
  const square: string[] = [];
  const long: string[] = [];
  const escaped = new Set<number>();
  let out = '';
  let from = 0;
  for (const m of text.matchAll(FORMS)) {
    const name = m[1] ?? m[3] ?? '';
    // Brackets are only a reference where there is such a variable.
    if (m[1] !== undefined && !known(name)) continue;
    const formats = m[1] === undefined ? long : square;
    const [field, format = ''] = [m[4], m[2] ?? m[5]];
    // The text of a value is another one than the value.
    if (field !== undefined && field !== 'value') formats.push(`${name}.${field}`);
    if (!PLAIN_FORMATS.has(format)) formats.push(`${name}:${format}`);
    out += text.slice(from, m.index);
    if (format === 'regex') escaped.add(out.length);
    out += `\${${name}}`;
    from = m.index + m[0].length;
  }
  return { text: out + text.slice(from), formats: [...square, ...long], escaped };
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

/** What of a query's step has no setting here. The minimum steps themselves are the panel's (`panels.ts`). */
export interface StepExtras {
  /** The query's step factor. */
  readonly factor: number;
  /** A minimum step that can't be kept as it is written. */
  readonly unsure?: string;
  /** A log query's own step or resolution is set. */
  readonly log?: boolean;
  /** The panel's most points, which give the source its step. */
  readonly points?: number | null;
}

export const NO_EXTRAS: StepExtras = { factor: 1 };

/** The macros of the step that a text uses: the step itself, and the window of a rate. */
export function stepMacros(s: string, lang: QueryLang): { step: boolean; window: boolean } {
  const names = new Set(scan(s, lang).refs.map((r) => r.name));
  return {
    step: names.has('__interval') || names.has('__interval_ms'),
    window: names.has('__rate_interval'),
  };
}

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

/** What is said of a query's step beside its minimum. */
function stepNotes(text: string, lang: QueryLang, x: StepExtras, at: string): Note[] {
  const notes: Note[] = [];
  const say = (code: NoteCode, args?: Record<string, string | number>): void => {
    notes.push(note(code, at, args));
  };
  const { step, window } = stepMacros(text, lang);
  const macro = step || window;
  if (window && lang === 'logql') say('logWindow');
  if (x.factor > 1) say(macro ? 'stepFactor' : 'minStepDropped');
  else if (!macro && (x.unsure !== undefined || x.log === true)) say('minStepDropped');
  if (macro) {
    if (x.unsure !== undefined) say('minStepUnsure', { step: x.unsure });
    if (x.log === true) say('logStep');
    if (x.points != null) say('maxPoints', { points: x.points });
  }
  return notes;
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
  readonly typed: TextUse[] = [];
  missing: string | null = null;

  private readonly s: string;
  private readonly plans: VarPlans;
  private readonly at: string;
  private readonly escaped: ReadonlySet<number>;

  constructor(s: string, escaped: ReadonlySet<number>, plans: VarPlans, at: string) {
    this.s = s;
    this.escaped = escaped;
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
    if (v.typed !== undefined)
      this.typed.push({ name: r.name, place: lang === 'promql' ? 'top' : 'other' });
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
    /** The text boxes that stay a reference, each with its piece and what is before it. */
    const boxes: { name: string; value: string; regex: boolean; at: number; before: string }[] = [];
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
        if (v.typed !== undefined) {
          const regex = this.escaped.has(r.from);
          boxes.push({ name: r.name, value: v.value ?? '', regex, at: out.length, before });
        }
        out.push({ kind: 'ref', s: v.name });
        before += 'x';
      } else {
        if (v.typed !== undefined) this.typed.push({ name: r.name, place: 'other' });
        const value1 = this.value(r.name, v, true);
        const value =
          v.box === true ? sourceText(value1, q.quote, this.escaped.has(r.from)) : value1;
        // In a matcher's own regular expression the source writes a value as it is.
        const s = regex && q.place === 'eq' ? quoteRegex(value) : value;
        out.push({ kind: 'value', s });
        before += s;
      }
    }
    if (!own(end)) return this.unreadable(known);
    for (const b of boxes) {
      const rest = out.slice(b.at + 1).map((p) => (p.kind === 'ref' ? 'x' : p.s));
      const place = q.place === 're' ? ('re' as const) : ('eq' as const);
      const at = { quote: q.quote, place, before: b.before, after: rest.join(''), regex: b.regex };
      this.typed.push({ name: b.name, place: textPlace(b.value, at) });
    }
    return out;
  }

  /** A string with an escape that isn't one: it stays, and the variables in it are said to be unsafe. */
  private unreadable(known: readonly { r: Ref; v: VarPlan | undefined }[]): null {
    this.missing ??= known[0]?.r.name ?? '';
    return null;
  }
}

/** A log query without its comments, which the server refuses there (T09-002). */
function withoutComments(one: ReturnType<typeof oneForm>, lang: QueryLang): typeof one {
  const comments = lang === 'logql' ? scan(one.text, lang).comments : [];
  if (comments.length === 0) return one;
  const cut = (i: number): number =>
    comments.reduce((n, [from, to]) => (to <= i ? n + to - from : n), 0);
  return {
    ...one,
    text: apply(
      one.text,
      comments.map(([from, to]) => ({ from, to, text: '' })),
    ),
    escaped: new Set(
      [...one.escaped]
        .filter((i) => !comments.some(([from, to]) => from <= i && i < to))
        .map((i) => i - cut(i)),
    ),
  };
}

/**
 * The text boxes after a backslash of a string's own, `"\\$q"`: the source writes them in as anywhere, and here the string
 * would have a `$` that is none.
 */
function slashedBoxes(
  s: string,
  lang: QueryLang,
  plans: VarPlans,
): { readonly name: string; readonly from: number; readonly to: number }[] {
  const out: { name: string; from: number; to: number }[] = [];
  for (const q of scan(s, lang).strings) {
    if (q.quote === '`') continue;
    for (let i = q.from + 1; i < q.to; i++) {
      if (s[i] !== '\\') continue;
      const r = s[++i] === '$' ? referenceAt(s, i) : null;
      const v = r === null ? undefined : plans.get(r.name);
      if (r !== null && (v?.typed !== undefined || v?.box === true))
        out.push({ name: r.name, from: i, to: r.to });
    }
  }
  return out;
}

/** `text` with its variables as the board has them; nothing else of it changes. */
export function convertRefs(
  text: string,
  lang: QueryLang,
  plans: VarPlans,
  at: string,
  /** What a text box held is in the text already, and isn't read for references to write in. */
  filled = false,
): ConvertedText {
  const one = withoutComments(
    oneForm(text, (n) => plans.has(n)),
    lang,
  );
  const notes: Note[] = one.formats.map((f) => note('format', at, { format: f }));
  const slashed = filled ? [] : slashedBoxes(one.text, lang, plans);
  if (slashed.length > 0 && slashed.every((r) => plans.get(r.name)?.box === true)) {
    // The whole text again: what is written in can end the string, or be an escape of it.
    const edits = slashed.map((r) => ({ ...r, text: plans.get(r.name)?.value ?? '' }));
    const got = convertRefs(apply(one.text, edits), lang, plans, at, true);
    const uses = [...new Set([...got.uses, ...slashed.map((r) => r.name)])];
    return { ...got, notes: [...notes, ...got.notes], uses };
  }
  const s = scan(one.text, lang);
  const w = new Writer(one.text, one.escaped, plans, at);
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
    uses: [...new Set([...w.uses, ...slashed.map((r) => r.name)])],
    typed: [...w.typed, ...slashed.map((r) => ({ name: r.name, place: 'other' as const }))],
  };
}

/** One query text for the board. */
export function convertText(
  source: string,
  lang: QueryLang,
  plans: VarPlans,
  extras: StepExtras,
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
  const got = convertRefs(text, lang, plans, at);
  notes.push(...stepNotes(text, lang, extras, at), ...got.notes);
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
 * A text that people read beside a panel, such as its description: a variable that the board has stays one, by its
 * name here; any other is what it has picked. `pinned`: those whose value the panel's queries have for good, so that
 * its texts have it too.
 */
export function proseText(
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
  return { text: got.text, left: [...new Set(got.left)], filled: [...filled] };
}

/** The title of a panel or section, in one line (`proseText`). */
export function titleText(
  s: string,
  v: TitleVariables,
  pinned?: ReadonlySet<string>,
): ReturnType<typeof proseText> {
  const got = proseText(s, v, pinned);
  return { ...got, text: line(got.text, MAX_TITLE) };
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
