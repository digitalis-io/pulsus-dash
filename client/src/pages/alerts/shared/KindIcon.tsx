/** An integration kind's icon on a tile in its hue (#763 §3.4); a kind without a form is a plain box. */
import type { JSX } from 'react';
import { kindOf } from '../../../alerts/contacts/kinds';
import { cx } from '../../../kit/cx';
import { Icon } from '../../../kit/Icon';
import styles from './KindIcon.module.css';

const hueOf = (kind: string): number => kindOf(kind)?.hue ?? 0;

export function KindIcon(p: {
  readonly kind: string;
  readonly small?: boolean;
  /** A larger key, for a kind offered as a choice. */
  readonly large?: boolean;
  readonly off?: boolean;
}): JSX.Element {
  const icon = kindOf(p.kind)?.icon;
  return (
    <span
      className={cx(
        styles['hue'],
        styles['tile'],
        p.small === true && styles['small'],
        p.large === true && styles['large'],
        p.off === true && styles['off'],
      )}
      data-hue={p.off === true ? 0 : hueOf(p.kind)}
      aria-hidden="true"
    >
      {icon === undefined ? (
        <Icon name="box" />
      ) : (
        <span className={cx(styles['icon'], styles[icon])} />
      )}
    </span>
  );
}
