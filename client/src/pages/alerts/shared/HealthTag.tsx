/** A contact point's delivery health in the last hour (T16-016): glyph, words and state colour. */
import type { JSX } from 'react';
import { tc } from '../../../alerts/contacts/t';
import { cx } from '../../../kit/cx';
import { StateEncoding, type State } from '../../../theme/stateEncoding';
import styles from './Shared.module.css';

const STATE = {
  healthy: 'ok',
  degraded: 'degraded',
  failing: 'failing',
  unknown: 'unknown',
} as const satisfies Readonly<Record<string, State>>;

export type Health = keyof typeof STATE;

/** `null`: the state could not be read. */
export function HealthTag({ health }: { readonly health: Health | null }): JSX.Element {
  if (health === null) return <span title={tc('contacts.health.unavailable')}>—</span>;
  const e = StateEncoding[STATE[health]];
  return (
    <span className={cx(styles['health'], e.className)} data-health={health}>
      <span aria-hidden="true">{e.glyph}</span>
      {tc(`contacts.health.${health}`)}
    </span>
  );
}
