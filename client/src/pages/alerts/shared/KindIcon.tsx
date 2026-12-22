/** An integration kind's icon on a tile in its hue (#763 §3.4); a kind without a form is a plain box. */
import type { JSX } from 'react';
import { kindOf } from '../../../alerts/contacts/kinds';
import { cx } from '../../../kit/cx';
import { Icon } from '../../../kit/Icon';
import styles from './KindIcon.module.css';

/** The class that sets `--kind-hue` with `data-hue`. */
export const HUE_CLASS = cx(styles['hue']);

export function hueOf(kind: string): number {
  return kindOf(kind)?.hue ?? 0;
}

/** The kind's icon large and faint, behind a card's text: decoration only. */
export function KindMark(p: { readonly kind: string }): JSX.Element | null {
  const icon = kindOf(p.kind)?.icon;
  return icon === undefined ? null : (
    <span className={cx(styles['mark'], styles[icon])} aria-hidden="true" />
  );
}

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
        HUE_CLASS,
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
