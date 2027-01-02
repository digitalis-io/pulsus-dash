/** What the views of Admin › Users share (#60): the bar above the list, and what stands there when there is no list. */
import type { JSX, ReactNode } from 'react';
import { Input, SearchField } from 'react-aria-components';
import { isApiError } from '../../api/types';
import { tk } from '../../i18n/messages.tokens';
import { tu } from '../../i18n/messages.users';
import { t } from '../../i18n/start';
import { Button } from '../../kit/Button';
import { cx } from '../../kit/cx';
import { EmptyState } from '../../kit/EmptyState';
import pages from '../pages.module.css';
import { signInOff } from './usersModel';
import styles from './Users.module.css';

/** The search, how many it has found, what has just been done, and the view's own button. */
export function Bar(p: {
  readonly label: string;
  readonly placeholder: string;
  readonly text: string;
  readonly onText: (text: string) => void;
  readonly count: string;
  readonly notice: string;
  readonly children?: ReactNode;
}): JSX.Element {
  return (
    <div className={cx(styles['toolbar'])}>
      <SearchField
        aria-label={p.label}
        value={p.text}
        onChange={p.onText}
        className={cx(styles['search'])}
      >
        <Input className={cx(styles['searchInput'])} placeholder={p.placeholder} />
      </SearchField>
      <span className={cx(styles['hint'])}>{p.count}</span>
      <span role="status" className={cx(styles['notice'])}>
        {p.notice}
      </span>
      {p.children}
    </div>
  );
}

export function Loading(): JSX.Element {
  return (
    <p className={cx(pages['muted'])} aria-busy="true">
      {t('app.loading')}
    </p>
  );
}

export function Failed(p: { readonly text: string; readonly retry: () => void }): JSX.Element {
  return (
    <div className={cx(styles['failed'])} role="alert">
      <p>{p.text}</p>
      <Button onPress={p.retry}>{tu('users.retry')}</Button>
    </div>
  );
}

/** Instead of a list that couldn't be read. While sign-in is off that is how it is, not a failure. */
export function NoList(p: {
  readonly error: Error | null;
  readonly failed: string;
  /** What to do while sign-in is off, and with which commands. */
  readonly off: string;
  readonly commands: readonly string[];
  readonly retry: () => void;
}): JSX.Element {
  if (signInOff(p.error)) {
    return (
      <EmptyState title={tk('off.title')}>
        <p className={cx(styles['offBody'])}>{p.off}</p>
        <div className={cx(styles['commands'])}>
          {p.commands.map((c) => (
            <code key={c} className={cx(styles['command'])}>
              {c}
            </code>
          ))}
        </div>
      </EmptyState>
    );
  }
  const forbidden = isApiError(p.error, 'forbidden');
  return <Failed text={forbidden ? tu('users.error.forbidden') : p.failed} retry={p.retry} />;
}

export const TOKEN_COMMANDS = [
  'pulsus-dash service-accounts add --name … --role …',
  'pulsus-dash tokens add --service-account … --name … --role …',
];
