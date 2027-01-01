/** The parts of a log query as chips (T09 §4.10): what each says, where it stands, and what a click may do to it. */
import { tq, type LogQueryMessageId } from '../../../i18n/messages.logQuery';
import {
  isPlainLine,
  readQuery,
  readsFields,
  unitsOf,
  type Filter,
  type LineFilter,
  type LogQuery,
  type Span,
  type Unit,
} from './read';

export type ChipAction = 'remove' | 'negate' | 'replace';

export interface Chip extends Span {
  readonly kind: 'label' | 'field' | 'text' | 'parser' | 'stage' | 'hand' | 'metric';
  /** In words, such as “status is 502”. */
  readonly words: string;
  /** Of a label or field, unless it is about several. */
  readonly field: string | null;
  readonly not: boolean;
  /** The values or texts asked for; null when it asks for something else, such as a pattern or a range. */
  readonly values: readonly string[] | null;
  /** The values stand for all their spellings in large and small letters. */
  readonly anyCase: boolean;
  /** The edits by place that it takes; none for what is kept as written. */
  readonly can: readonly ChipAction[];
}

const SHOWN = 3;
const ALL: readonly ChipAction[] = ['remove', 'negate', 'replace'];
const NO_VALUES: readonly ChipAction[] = ['remove', 'negate'];
const REMOVE: readonly ChipAction[] = ['remove'];
const PARSER_NAME: Readonly<Record<string, string>> = { json: 'JSON', logfmt: 'logfmt' };

/** “a, b or c”, the rest of many as a number. */
function anyOf(values: readonly string[]): string {
  const shown = values.slice(0, values.length > SHOWN + 1 ? SHOWN : SHOWN + 1);
  if (shown.length < values.length) shown.push(tq('more', { n: values.length - shown.length }));
  const last = shown.pop() ?? '';
  return shown.length === 0 ? last : tq('or', { a: shown.join(', '), b: last });
}

const COMPARED: Readonly<Record<string, LogQueryMessageId>> = {
  '>': 'above',
  '>=': 'atLeast',
  '<': 'below',
  '<=': 'atMost',
};

function unitWords(u: Unit): string {
  const c = u.condition;
  const say = (id: LogQueryMessageId, values = '') => tq(id, { field: u.name ?? '', values });
  if (u.values !== null) {
    if (u.values.length === 1 && u.values[0] === '') return say(u.not ? 'has' : 'hasNot');
    const words = say(
      u.not ? 'isNot' : 'is',
      anyOf(u.values.map((v) => (v === '' ? tq('empty') : v))),
    );
    return u.anyCase ? tq('anyCase', { words }) : words;
  }
  if (c === null) return eitherWords(u.node) ?? tq('either');
  const { op, value } = c;
  if (value.kind === 'ip') return say(u.not ? 'notInNet' : 'inNet', value.text);
  if (op === '=~' && value.text === '.+') return say('has');
  // A variable: what it stands for isn't known here.
  if (!op.includes('~') && value.kind === 'string') return say(u.not ? 'isNot' : 'is', value.text);
  return say(COMPARED[op] ?? (u.not ? 'matchesNot' : 'matches'), value.text);
}

/** A filter with `or` in words; null when it is long. */
function eitherWords(f: Filter): string | null {
  if (f.kind === 'condition' || f.join === 'and') {
    return unitsOf(f)
      .map(unitWords)
      .join(` ${tq('and')} `);
  }
  if (f.items.length > SHOWN + 1) return null;
  const words = f.items.map(eitherWords);
  return words.reduce((a, b) => (a === null || b === null ? null : tq('or', { a, b })));
}

function unitChip(u: Unit, kind: 'label' | 'field'): Chip {
  const { node, name, not, values } = u;
  const can = u.change === 'values' ? ALL : u.change === 'sign' ? NO_VALUES : REMOVE;
  const { anyCase } = u;
  const { from, to } = node;
  return { kind, words: unitWords(u), field: name, not, values, anyCase, can, from, to };
}

function lineChip(s: LineFilter): Chip {
  const not = s.op.startsWith('!');
  const plain = s.op === '|=' || s.op === '!=';
  const ip = s.values.every((v) => v.kind === 'ip');
  const id = ip
    ? (['lineInNet', 'lineNotInNet'] as const)
    : plain
      ? (['contains', 'containsNot'] as const)
      : (['lineMatches', 'lineMatchesNot'] as const);
  const texts = s.values.map((v) => v.text);
  const values = anyOf(ip ? texts : texts.map((text) => tq('quoted', { text })));
  return {
    kind: 'text',
    words: tq(id[not ? 1 : 0], { values }),
    field: null,
    not,
    values: isPlainLine(s) ? texts : null,
    anyCase: false,
    can: isPlainLine(s) ? ALL : s.values.some((v) => v.variable) ? REMOVE : NO_VALUES,
    from: s.from,
    to: s.to,
  };
}

/** The chips of a query, in the order of its text; none for an empty one. */
export function chipsOf(query: string | LogQuery): Chip[] {
  const q = typeof query === 'string' ? readQuery(query) : query;
  const kept = (
    kind: Chip['kind'],
    words: string,
    at: Span,
    can: readonly ChipAction[] = [],
  ): Chip => ({
    kind,
    words,
    field: null,
    not: false,
    values: null,
    anyCase: false,
    can,
    from: at.from,
    to: at.to,
  });
  const out: Chip[] = [];
  for (const m of q.selector?.items ?? []) {
    if (m.kind === 'hand') out.push(kept('hand', tq('hand'), m));
    else out.push(...unitsOf(m).map((u) => unitChip(u, 'label')));
  }
  const lastReader = q.stages.findLastIndex(readsFields);
  q.stages.forEach((s, k) => {
    if (s.kind === 'line') out.push(lineChip(s));
    else if (s.kind === 'filter') out.push(...unitsOf(s.filter).map((u) => unitChip(u, 'field')));
    else if (s.kind === 'other') out.push(kept('stage', s.name, s));
    else if (s.kind === 'hand') {
      const metric = q.kind === 'metric';
      out.push(kept(metric ? 'metric' : 'hand', tq(metric ? 'metric' : 'hand'), s));
    } else {
      const as = PARSER_NAME[s.name];
      const words =
        as === undefined ? tq('readBy', { parser: s.name }) : tq('readAs', { parser: as });
      // Not to be taken away as long as something after it may read its fields.
      out.push(kept('parser', words, s, k > lastReader ? REMOVE : []));
    }
  });
  return out;
}
