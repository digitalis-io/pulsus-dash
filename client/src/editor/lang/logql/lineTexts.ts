/**
 * The filters of the line as rows (T09-029): each is read from the query's text as a choice and its texts, and written back
 * with only what was changed. What no choice says exactly stays as written, with the reason.
 */
import { ANY_CASE, listOf, listPattern, quote } from './literals';
import { changesLine, type LineFilter, type LogQuery, type Span, type Stage } from './read';

export type LineKind = 'text' | 'pattern' | 'address';

export interface LineText {
  readonly text: string;
  /** Which of the filter's values it was; none for a new one. */
  readonly was?: number;
}

/** What a filter asks of the line: one of the texts is in it, or with `not` none. */
export interface LineAsk {
  readonly kind: LineKind;
  readonly not: boolean;
  /** Large and small letters are the same. Of an address it says nothing. */
  readonly anyCase: boolean;
  readonly texts: readonly LineText[];
}

/**
 * Why a filter stays as written: a sign the source doesn't know, a variable, `word(…)`, texts and addresses in one filter, or
 * large and small letters that are the same in some of its texts only.
 */
export type ByHand = 'sign' | 'variable' | 'words' | 'mixed' | 'case';

export interface LineRow extends Span {
  readonly source: string;
  /** Equal for filters that let the same lines through by the same sign and values. */
  readonly meaning: string;
  /** Null when it is written by hand. */
  readonly ask: LineAsk | null;
  readonly hand: ByHand | null;
  readonly not: boolean;
  /** A stage before it changes the line, and it looks at that one. */
  readonly changed: boolean;
}

const NO_PATTERNS: ReadonlySet<string> = new Set();

const meaning = (op: string, kind: string, texts: readonly string[]): string =>
  JSON.stringify([op, kind, ...texts]);

/** The index of the stage before which a new filter goes: behind the texts that are there, where the line is what shows. */
export function slotOf(stages: readonly Stage[]): number {
  let k = stages.findLastIndex(changesLine) + 1;
  while (stages[k]?.kind === 'line') k++;
  return k;
}

function read(s: LineFilter, patterns: ReadonlySet<string>): LineAsk | ByHand {
  const { op, values } = s;
  const all = (kind: string) => values.every((v) => v.kind === kind);
  const not = op.startsWith('!');
  const loose = op.endsWith('~');
  if (op.endsWith('>') || (loose && !all('string'))) return 'sign';
  if (values.some((v) => v.variable)) return 'variable';
  if (values.some((v) => v.kind === 'words')) return 'words';
  const ask = (kind: LineKind, anyCase: boolean, text = (t: string) => t): LineAsk => ({
    kind,
    not,
    anyCase,
    texts: values.map((v, was) => ({ text: text(v.text), was })),
  });
  if (all('ip')) return ask('address', false);
  if (!all('string')) return 'mixed';
  if (!loose) return ask('text', false);
  const any = values.filter((v) => v.text.startsWith(ANY_CASE)).length;
  if (any === 0) return ask('pattern', false);
  if (any < values.length) return 'case';
  const rest = (t: string) => t.slice(ANY_CASE.length);
  const plain = (t: string) => {
    const list = listOf(rest(t));
    return list?.length === 1 ? (list[0] ?? null) : null;
  };
  return values.some((v) => plain(v.text) === null) || patterns.has(meaningOf(s))
    ? ask('pattern', true, rest)
    : ask('text', true, (t) => plain(t) ?? t);
}

const meaningOf = ({ op, values }: LineFilter): string =>
  meaning(
    op,
    values.every((v) => v.kind === 'string') ? 'string' : values.map((v) => v.kind).join(),
    values.map((v) => v.text),
  );

/** The rows of a query, in its order. `patterns`: what was chosen as a pattern though it reads like a text too, by its meaning. */
export function lineRows(q: LogQuery, patterns = NO_PATTERNS): LineRow[] {
  const out: LineRow[] = [];
  let changed = false;
  for (const s of q.stages) {
    changed ||= changesLine(s);
    if (s.kind !== 'line') continue;
    const r = read(s, patterns);
    const hand = typeof r === 'string' ? r : null;
    out.push({
      source: q.text.slice(s.from, s.to),
      meaning: meaningOf(s),
      ask: typeof r === 'string' ? null : r,
      hand,
      not: s.op.startsWith('!'),
      changed,
      from: s.from,
      to: s.to,
    });
  }
  return out;
}

const isLoose = (a: LineAsk) => a.kind === 'pattern' || (a.kind === 'text' && a.anyCase);
const opOf = (a: LineAsk) => (a.not ? '!' : '|') + (isLoose(a) ? '~' : '=');

/** A text as the string of the query says it. */
function said(a: LineAsk, text: string): string {
  if (a.kind === 'address' || !a.anyCase) return text;
  return ANY_CASE + (a.kind === 'text' ? listPattern([text]) : text);
}

/** The `meaning` of the row that is read from what is written of this. */
export const meaningOfAsk = (a: LineAsk): string =>
  meaning(
    opOf(a),
    a.kind === 'address' ? a.texts.map(() => 'ip').join() : 'string',
    a.texts.map((t) => said(a, t.text)),
  );

/** What a string between backticks can't hold, or the server would take for a variable. */
const NOT_RAW = /[`\r]|\$[A-Za-z_{]/;
const isRaw = (source: string) => /["`]/.exec(source)?.[0] === '`';

/** The sign and the values of a filter, those of `old` as written where they stay, and others in its kind of quotes. */
export function writeLine(
  source: string,
  old: LineFilter | null,
  a: LineAsk,
): { op: string; values: string } {
  const kind = a.kind === 'address' ? 'ip' : 'string';
  const first = old?.values[0];
  let values = '';
  a.texts.forEach(({ text, was }, k) => {
    const before = a.texts[k - 1]?.was;
    const last = before === undefined ? undefined : old?.values[before];
    const own = was === undefined ? undefined : old?.values[was];
    const next = own !== undefined && last !== undefined && was === (before ?? 0) + 1;
    if (k > 0) values += next ? source.slice(last.to, own.from) : ' or ';
    const t = said(a, text);
    if (own?.kind === kind && own.text === t) {
      values += source.slice(own.from, own.to);
      return;
    }
    const like = own ?? first;
    const raw =
      like === undefined ? isLoose(a) && t.includes('\\') : isRaw(source.slice(like.from, like.to));
    const string = raw && !NOT_RAW.test(t) ? `\`${t}\`` : quote(t);
    values += kind === 'ip' ? `ip(${string})` : string;
  });
  return { op: opOf(a), values };
}
