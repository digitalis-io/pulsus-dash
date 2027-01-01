/** The conditions of a PromQL text as rows on top of a column: each once, with what turns it and what takes it out (T09-026). */
import type { PromEdit } from '../../editor/lang/promql/edit';
import type { MatchOp, Matcher, Selector } from '../../editor/lang/promql/read';
import { patternWords, type PatternHow } from '../../editor/lang/patternWords';

export interface ConditionRow {
  readonly key: string;
  readonly label: string;
  readonly how: 'is' | PatternHow | 'exists';
  readonly values: readonly string[];
  readonly not: boolean;
  /** Plain values, of which each can go by itself. */
  readonly isList: boolean;
  /** A pattern that the form can change. */
  readonly pattern: Matcher | null;
  readonly turn: readonly PromEdit[];
  readonly out: readonly PromEdit[];
}

const isNot = (op: MatchOp) => op.startsWith('!');
type Says = Pick<ConditionRow, 'how' | 'values' | 'not' | 'isList' | 'pattern'>;

function saysOf(m: Matcher, value: string): Says {
  const not = isNot(m.op);
  const plain = { not, isList: false, pattern: null };
  if (m.values?.length === 1 && m.values[0] === '')
    return { ...plain, how: 'exists', values: [], not: !not };
  if (m.values !== null)
    return { ...plain, how: 'is', values: m.values, isList: !m.values.includes('') };
  // Nobody knows here what a variable stands for, so it is shown as it is written.
  if (m.variable) return { ...plain, how: m.op.endsWith('~') ? 'matches' : 'is', values: [value] };
  const { how, text } = patternWords(value);
  return { ...plain, how, values: [text], pattern: m };
}

/** `at`: the side that the selectors are of; null: all. Conditions on the name of the metric belong to the metrics. */
export function conditionRows(
  all: readonly Selector[],
  at: number | null,
): readonly ConditionRow[] {
  const side = at === null ? {} : { at };
  const rows = new Map<string, ConditionRow>();
  const seen = new Set<string>();
  for (const m of all.flatMap((s) => s.matchers)) {
    const { label, op, value } = m;
    if (label === '__name__' || value === null) continue;
    const says = saysOf(m, value);
    const key = JSON.stringify([label, says.how, says.not, says.values.toSorted()]);
    const old = rows.get(key);
    const written = JSON.stringify([label, op, value]);
    if (seen.has(written)) continue;
    seen.add(written);
    const edits = (what: 'turn' | 'condition') => [
      ...(old?.[what === 'turn' ? 'turn' : 'out'] ?? []),
      { do: what, label, op, value, ...side } as const,
    ];
    rows.set(key, {
      ...(old ?? { key, label, ...says }),
      turn: edits('turn'),
      out: edits('condition'),
    });
  }
  return [...rows.values()];
}

/** Conditions on the metric's own name, and strings that can't be read: they stay as they are written. */
export const handWritten = (text: string, all: readonly Selector[]): readonly string[] => [
  ...new Set(
    all
      .flatMap((s) => s.matchers.filter((m) => m.label === '__name__' && s.metric === null))
      .map((m) => text.slice(m.from, m.to)),
  ),
];
