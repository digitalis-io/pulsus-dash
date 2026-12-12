/** The alert core's state machine (T16 §4.4; #578 §3.1): the TS twin of `step.go`. */
import type { CoreRule, InstanceState, TickInput, Transition } from './types';

/** A new instance: Normal, nothing notified. */
export function newInstance(): InstanceState {
  return {
    state: 'normal',
    since: 0,
    lastEval: 0,
    activeAt: 0,
    firedAt: 0,
    resolvedAt: 0,
    keepFiringSince: 0,
    absentSince: 0,
    errors: 0,
    flags: 0,
    data: 'ok',
    flaps: [],
    notified: 'normal',
    notifiedFlags: 0,
    notifiedData: 'ok',
  };
}

/** One tick of one instance. */
export function step(
  prev: InstanceState,
  _input: TickInput,
  _rule: CoreRule,
): [InstanceState, Transition[]] {
  return [prev, []];
}
