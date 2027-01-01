/** What to know about Personal before trusting it (IA-029), as `shell/NotPrivate` says it of boards. */
import type { JSX } from 'react';
import { tsq } from '../../../i18n/messages.savedQueries';
import { cx } from '../../../kit/cx';
import { Icon } from '../../../kit/Icon';
import styles from './saved.module.css';

export const NotPrivate = (): JSX.Element => (
  <p className={cx(styles['notPrivate'])} data-not-private="">
    <Icon name="info" />
    <span>{tsq('notPrivate')}</span>
  </p>
);
