/** What a page of traces shows until it is built: its title, and that there is nothing yet. */
import type { JSX } from 'react';
import { tr, type TracesMessageId } from '../../i18n/messages.traces';
import { cx } from '../../kit/cx';
import { usePageTitle } from '../../shell/PageTitle';
import styles from '../pages.module.css';

export function NotBuilt({ title }: { title: TracesMessageId }): JSX.Element {
  usePageTitle(tr(title));
  return <p className={cx(styles['muted'])}>{tr('notBuilt')}</p>;
}
