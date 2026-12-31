/** The type of a metric as a shape in its colour; its name and what it is good for show at once on pointing at it. */
import type { JSX } from 'react';
import type { MetricKind } from '../../../editor/lang/promql/edit';
import { typeWords } from '../../../i18n/messages.promPage';
import { cx } from '../../../kit/cx';
import styles from '../browse/browse.module.css';

export function TypeIcon({ type }: { readonly type: MetricKind }): JSX.Element {
  const { name, about } = typeWords(type);
  return (
    <span
      className={cx(styles['type'])}
      data-type={type}
      data-tip={about}
      data-tip-title={name}
      aria-hidden="true"
    />
  );
}
