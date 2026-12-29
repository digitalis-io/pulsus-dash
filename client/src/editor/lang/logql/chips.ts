/** The parts of a log query as chips (T09 §4.10): what each says, where it stands, and what a click may do to it. */
import { tq, type LogQueryMessageId } from '../../../i18n/messages.logQuery';
import { readQuery, unitsOf, type LineFilter, type LogQuery, type Span, type Unit } from './read';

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
  /** The edits by place that it takes; none for what is kept as written. */
  readonly can: readonly ChipAction[];
}

const SHOWN = 3;
const ALL: readonly ChipAction[] = ['remove', 'negate', 'replace'];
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
  if (u.name === null) return tq('either');
  const say = (id: LogQueryMessageId, values = '') => tq(id, { field: u.name ?? '', values });
  if (u.values !== null) {
    if (u.values.length === 1 && u.values[0] === '') return say(u.not ? 'has' : 'hasNot');
    return say(u.not ? 'isNot' : 'is', anyOf(u.values.map((v) => (v === '' ? tq('empty') : v))));
  }
  const text = c?.value.text ?? '';
  if (c?.value.kind === 'ip') return say(u.not ? 'notInNet' : 'inNet', text);
  return say(COMPARED[c?.op ?? ''] ?? (u.not ? 'matchesNot' : 'matches'), text);
}

function unitChip(u: Unit, kind: 'label' | 'field'): Chip {
  const { node, name, not, values } = u;
  const can = name === null ? ALL.slice(0, 1) : ALL;
  return { kind, words: unitWords(u), field: name, not, values, can, from: node.from, to: node.to };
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
    values: plain && s.values.every((v) => v.kind === 'string') ? texts : null,
    can: ALL,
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
    can,
    from: at.from,
    to: at.to,
  });
  const out: Chip[] = [];
  for (const m of q.selector?.items ?? []) {
    if (m.kind === 'hand') out.push(kept('hand', tq('hand'), m));
    else out.push(...unitsOf(m).map((u) => unitChip(u, 'label')));
  }
  const lastReader = q.stages.findLastIndex((s) => s.kind !== 'line');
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
      out.push(kept('parser', words, s, k === lastReader ? ['remove'] : []));
    }
  });
  return out;
}
