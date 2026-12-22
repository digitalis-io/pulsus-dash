/** A contact point's delivery health (T16-016, #765): glyph, words and state colour. */
import type { JSX } from 'react';
import { tc } from '../../../alerts/contacts/t';
import type { HealthMark } from '../../../alerts/contacts/week';
import { cx } from '../../../kit/cx';
import { StateEncoding, type State } from '../../../theme/stateEncoding';
import styles from './Shared.module.css';

const STATE: Readonly<Record<HealthMark, State>> = {
  lastFailed: 'failing',
  everyTry: 'failing',
  noneSent: 'failing',
  someTries: 'degraded',
  someUnsent: 'degraded',
  healthy: 'ok',
  unknown: 'unknown',
};

/**
 * `mark` null: the state could not be read. `kinds` are the ones whose last message failed, when
 * others' did not: the first is shown with the number of the rest, all of them are in the tooltip
 * and read aloud.
 */
export function HealthTag({
  mark,
  kinds = [],
}: {
  readonly mark: HealthMark | null;
  readonly kinds?: readonly string[];
}): JSX.Element {
  if (mark === null) return <span title={tc('contacts.health.unavailable')}>—</span>;
  const e = StateEncoding[STATE[mark]];
  const all = kinds.join(', ');
  const [text, tail] = tc('contacts.health.lastFailedKinds', { kinds: '\n' }).split('\n');
  return (
    <span
      className={cx(styles['health'], e.className)}
      data-health={mark}
      {...(kinds.length > 1
        ? { title: tc('contacts.health.lastFailedKinds', { kinds: all }) }
        : {})}
    >
      <span aria-hidden="true">{e.glyph}</span>
      {kinds.length < 2 ? (
        <span>
          {all === ''
            ? tc(`contacts.health.${mark}`)
            : tc('contacts.health.lastFailedKinds', { kinds: all })}
        </span>
      ) : (
        <span>
          {text}
          <span aria-hidden="true">{`${kinds[0] ?? ''} +${String(kinds.length - 1)}`}</span>
          <span className={cx(styles['srOnly'])}>{all}</span>
          {tail}
        </span>
      )}
    </span>
  );
}
