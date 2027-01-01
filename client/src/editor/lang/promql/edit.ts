/**
 * The edits behind the lists of the PromQL page (T09 §4.9). Each changes one stretch of the text and keeps the rest to the
 * letter, or is refused with a reason; nothing is written on a guess. The rules are T09-020.
 */
import type { Splice } from '../change';
import {
  clearLabel,
  turnCondition,
  type TurnEdit,
  dropCondition,
  editPattern,
  editValue,
  type ClearEdit,
  type ConditionEdit,
  type PatternEdit,
  type ValueEdit,
} from './values';
import { editGroup, type GroupEdit } from './group';
import { clearMetric, editMetric, type MetricEdit } from './metric';
import { checkSense } from './sense';
import { addStep, type AddEdit } from './steps';
import { dropStep, moveStep, setStep } from './arrange';
import type { FnArg } from './args';
import type { Facts } from './facts';
import { WouldChange, type AutoStep } from './rewrite';
import { Refused, Work, type EditOptions, type Refusal, type Said } from './work';

export type { Splice } from '../change';
export type { Facts, MetricKind, Shared } from './facts';
export type { AutoStep } from './rewrite';
export type { FnArg, Join } from './args';
export type { EditOptions, FitReason, Refusal, Said, SaidKey } from './work';

export type PromEdit =
  | MetricEdit
  | { readonly do: 'noMetric' }
  | ValueEdit
  | PatternEdit
  | ClearEdit
  | ConditionEdit
  | TurnEdit
  | GroupEdit
  | AddEdit
  | { readonly do: 'drop'; readonly step: number }
  /** Later (1) or earlier (-1). */
  | { readonly do: 'move'; readonly step: number; readonly by: 1 | -1 }
  | { readonly do: 'set'; readonly step: number; readonly arg: FnArg };

export type PromEdited =
  | {
      readonly ok: true;
      readonly text: string;
      /** What to replace in the text before. */
      readonly splices: readonly Splice[];
      /** The steps of the new text that were set for the person. Give them to the next edit. */
      readonly auto: readonly AutoStep[];
      readonly said: readonly Said[];
    }
  | { readonly ok: false; readonly reason: Refusal };

/** Longer texts the server refuses. */
const MOST_BYTES = 64 * 1024;

function run(w: Work, e: PromEdit): void {
  switch (e.do) {
    case 'metric':
      editMetric(w, e);
      return;
    case 'noMetric':
      clearMetric(w);
      return;
    case 'value':
      editValue(w, e);
      return;
    case 'pattern':
      editPattern(w, e);
      return;
    case 'clearLabel':
      clearLabel(w, e);
      return;
    case 'turn':
      turnCondition(w, e);
      return;
    case 'condition':
      dropCondition(w, e);
      return;
    case 'group':
      w.begin();
      editGroup(w, e);
      return;
    case 'add':
      addStep(w, e);
      return;
    case 'drop':
      dropStep(w, e.step);
      return;
    case 'move':
      moveStep(w, e.step, e.by);
      return;
    case 'set':
      setStep(w, e.step, e.arg);
  }
}

/** Several edits are one press: all are made, or none. */
export function editProm(
  text: string,
  edits: readonly PromEdit[],
  facts: Facts,
  options: EditOptions = {},
): PromEdited {
  const isLong = (t: string) =>
    t.length > MOST_BYTES || new TextEncoder().encode(t).length > MOST_BYTES;
  if (isLong(text)) return { ok: false, reason: 'tooLong' };
  const w = new Work(text, facts, options);
  const before = w.reading;
  if (before.error !== null) return { ok: false, reason: 'error' };
  try {
    for (const e of edits) run(w, e);
    checkSense(before, w.reading, facts);
  } catch (e) {
    if (e instanceof Refused) return { ok: false, reason: e.reason };
    if (e instanceof WouldChange) return { ok: false, reason: 'wouldChange' };
    throw e;
  }
  if (w.text === text) return { ok: false, reason: 'same' };
  if (isLong(w.text)) return { ok: false, reason: 'tooLong' };
  return { ok: true, text: w.text, splices: w.splices(), auto: w.auto, said: w.said };
}
