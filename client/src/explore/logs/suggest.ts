/**
 * What the search box of the log page suggests (SRF-081): fields by a part of their name, then the values of the one that
 * is typed, with how many lines have each. It only writes text into the box, so what is chosen reads as if typed.
 */
import type { KnownField, KnownFields } from '../../editor/lang/logql/box';
import type { LogFieldValue } from '../../api/logFields';

const MOST_FIELDS = 8;
const MOST_VALUES = 8;
/** Values that begin with a plain word. */
const MOST_FOUND = 4;

export type Suggestion =
  | {
      readonly kind: 'field';
      readonly id: string;
      readonly name: string;
      readonly field: KnownField;
      /** What takes the place of the word. */
      readonly insert: string;
    }
  | {
      readonly kind: 'value';
      readonly id: string;
      readonly name: string;
      readonly value: string;
      readonly not: boolean;
      /** Lines of the sample that have it; null when nobody counted. */
      readonly lines: number | null;
      readonly insert: string;
    };

/** The word that is typed: where it is, and what of it is what. */
export interface Typed {
  readonly from: number;
  readonly to: number;
  readonly not: boolean;
  /** The field's name; null for a word without a colon. */
  readonly name: string | null;
  /** What was written before the value that is typed: `status:500,` of `status:500,50`. */
  readonly before: string;
  /** What to look for. */
  readonly needle: string;
}

/** The word at the caret; null inside a text in quotes that is no value, or in a whole query. */
export function typedAt(text: string, caret: number): Typed | null {
  if (text.trimStart().startsWith('{')) return null;
  let from = 0;
  let quoted = false;
  for (let i = 0; i < caret; i++) {
    const c = text.charAt(i);
    if (c === '\\' && quoted) i++;
    else if (c === '"') quoted = !quoted;
    else if (!quoted && /\s/.test(c)) from = i + 1;
  }
  // To the end of the value: that of the quotes the caret is in, else before a space or the next value.
  let to = caret;
  for (; to < text.length; to++) {
    const c = text.charAt(to);
    if (c === '\\' && quoted) to++;
    else if (c === '"') quoted = !quoted;
    else if (!quoted && /[\s,]/.test(c)) break;
  }
  to = Math.min(to, text.length);
  // A slash that begins the box was meant for it (`readBox`): what is chosen takes its place too.
  const slash = /^\s*\/(?=[-\p{L}_])/u.exec(text)?.[0].length === from + 1;
  const word = text.slice(slash ? from + 1 : from, caret);
  const not = /^-["\p{L}_]/u.test(word);
  const plain = not ? word.slice(1) : word;
  const m = /^([\p{L}_][\p{L}\p{N}_.\-/@]*):/u.exec(plain);
  if (m === null) {
    return plain.startsWith('"') ? null : { from, to, not, name: null, before: '', needle: plain };
  }
  const rest = plain.slice(m[0].length);
  // The last of several values; a comma in quotes is part of one.
  let start = 0;
  quoted = false;
  for (let i = 0; i < rest.length; i++) {
    const c = rest.charAt(i);
    if (c === '\\' && quoted) i++;
    else if (c === '"') quoted = !quoted;
    else if (c === ',' && !quoted) start = i + 1;
  }
  return {
    from,
    to,
    not,
    name: m[1] ?? '',
    before: word.slice(0, word.length - rest.length + start),
    needle: rest.slice(start).replace(/^"/, ''),
  };
}

/** `v` as the box reads it back: in quotes when it has a space, comma or quote, or looks like a comparison. */
export const boxValue = (v: string): string =>
  v === '' || /[\s,"]|^[<>]/.test(v) ? `"${v.replace(/[\\"]/g, '\\$&')}"` : v;

const isLevel = (known: KnownFields, f: KnownField): boolean =>
  known.level?.field === f.name && known.level.source === f.source;

/** The known field that a name in the box stands for. */
export function fieldNamed(known: KnownFields, name: string): KnownField | null {
  if (known.level !== undefined && name.toLowerCase() === 'level') {
    return known.fields.find((f) => isLevel(known, f)) ?? null;
  }
  return known.fields.find((f) => f.name === name) ?? null;
}

/**
 * The suggestions for what is typed. `counted` are the values of the field in `typed`, when more than those of the sample
 * are known.
 */
export function suggest(
  typed: Typed,
  known: KnownFields,
  counted: readonly LogFieldValue[] | null,
): readonly Suggestion[] {
  const needle = typed.needle.toLowerCase();
  const sign = typed.not ? '-' : '';
  const nameOf = (f: KnownField) => (isLevel(known, f) ? 'level' : f.name);
  const valueOf = (name: string, v: LogFieldValue | { value: string }, before: string) => ({
    kind: 'value' as const,
    id: `${name}:${v.value}`,
    name,
    value: v.value,
    not: typed.not,
    lines: 'lines' in v ? v.lines : null,
    insert: `${before}${boxValue(v.value)} `,
  });
  if (typed.name !== null) {
    const f = fieldNamed(known, typed.name);
    if (f === null) return [];
    const { name } = typed;
    const values = counted ?? f.values;
    return byPlace(values, needle, (v) => v.value)
      .filter((v) => v.value !== '')
      .slice(0, MOST_VALUES)
      .map((v) => valueOf(name, v, typed.before));
  }
  // The level's own name is another field's as well: one of that name is enough.
  const seen = new Set<string>();
  const fields = [...known.fields]
    .sort((a, b) => Number(isLevel(known, b)) - Number(isLevel(known, a)))
    .filter((f) => !seen.has(nameOf(f)) && seen.add(nameOf(f)));
  const found = byPlace(fields, needle, nameOf)
    .slice(0, MOST_FIELDS)
    .map((field) => ({
      kind: 'field' as const,
      id: `${field.source} ${field.name}`,
      name: nameOf(field),
      field,
      insert: `${sign}${nameOf(field)}:`,
    }));
  const values =
    needle.length < 2
      ? []
      : fields
          .flatMap((f) =>
            f.values
              .filter((v) => v.value.toLowerCase().startsWith(needle))
              .map((v) => valueOf(nameOf(f), v, `${sign}${nameOf(f)}:`)),
          )
          .slice(0, MOST_FOUND);
  return [...values, ...found];
}

/** Those with `needle` in them, the ones that begin with it first; otherwise in their order. */
function byPlace<T>(all: readonly T[], needle: string, text: (x: T) => string): T[] {
  const at = (x: T) => text(x).toLowerCase().indexOf(needle);
  return all.filter((x) => at(x) >= 0).sort((a, b) => Number(at(a) > 0) - Number(at(b) > 0));
}
