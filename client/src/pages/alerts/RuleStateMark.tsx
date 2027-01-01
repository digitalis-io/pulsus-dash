/** A rule's state as a glyph and its name (`■ firing · 3`), in its colour: in the list of rules and where a dialog names some. */
import type { JSX } from 'react';
import { ta } from '../../alerts/t';
import type { RuleState } from '../../api/types';
import { cx } from '../../kit/cx';
import { StateEncoding, type State } from '../../theme/stateEncoding';
import styles from './Alerts.module.css';

/** The health encoding of a rule state (T02-004): its glyph and colour, never colour alone. */
export const RULE_STATE_HEALTH: Readonly<Record<RuleState, State>> = {
  normal: 'ok',
  pending: 'watch',
  firing: 'failing',
  resolved: 'ok',
  nodata: 'unknown',
  nolines: 'unknown',
  error: 'degraded',
  paused: 'unknown',
};

/** `n`: so many of its alerts are in it; 0: nothing is said of them. */
export function RuleStateMark({
  state,
  n = 0,
}: {
  readonly state: RuleState;
  readonly n?: number;
}): JSX.Element {
  const e = StateEncoding[RULE_STATE_HEALTH[state]];
  const name = ta(`alerts.state.${state}`);
  return (
    <span className={cx(styles['stateTag'], e.className)} data-rule-state={state}>
      <span aria-hidden="true">{e.glyph}</span>
      {n > 0 ? ta('alerts.rules.stateCount', { name, n }) : name}
    </span>
  );
}
