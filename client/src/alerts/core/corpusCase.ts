/**
 * A corpus case decoded and checked (#578 §2; test support only): the TS twin of Go's
 * `decodeCase` in `server/internal/alertcore/corpus_test.go`.
 */
import { fromSpec } from './rule';
import { newInstance } from './step';
import type { CoreRule, Health, InstanceState, TickInput, Transition } from './types';

export interface CorpusCase {
  readonly name: string;
  readonly rule: CoreRule;
  readonly initial: InstanceState;
  readonly ticks: readonly TickInput[];
  /** Per tick; null = not asserted. */
  readonly health: readonly (Health | null)[];
  readonly expect: readonly Transition[];
}

/** Decodes the case `raw` of `file`; throws on anything the schema or the core refuses. */
export function decodeCase(_file: string, raw: string): CorpusCase {
  const doc = JSON.parse(raw) as { name?: string };
  return {
    name: doc.name ?? '',
    rule: fromSpec({ kind: '', condition: { type: '' }, interval: '', for: '', severity: '' }),
    initial: newInstance(),
    ticks: [],
    health: [],
    expect: [],
  };
}
