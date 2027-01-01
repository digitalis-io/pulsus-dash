/** What can be done with a query, in the same order on every query page (SRF-093): Undo, the columns, Clear, Saved, Save. */
import type { JSX, ReactNode } from 'react';
import { tw } from '../../../i18n/messages.queryFrame';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { Tooltip } from '../../../kit/Tooltip';
import styles from './frame.module.css';

/** Null: there is nothing to do, and the button is pale. */
export type Act = (() => void) | null;

export interface QueryActionsProps {
  readonly onUndo: Act;
  /** What opens the columns, or the fields. */
  readonly columns?: ReactNode;
  readonly onClear: Act;
  readonly saved?: ReactNode;
  readonly save?: ReactNode;
}

export function QueryActions(p: QueryActionsProps): JSX.Element {
  return (
    <div className={cx(styles['actions'])} role="group" aria-label={tw('actions')}>
      <Tooltip label={tw('undo')} placement="bottom end">
        <Button
          variant="ghost"
          className={cx(styles['icon'])}
          aria-label={tw('undo')}
          isDisabled={p.onUndo === null}
          onPress={() => p.onUndo?.()}
        >
          <span className={cx(styles['undoIcon'])} aria-hidden="true" />
        </Button>
      </Tooltip>
      {p.columns}
      <Button isDisabled={p.onClear === null} onPress={() => p.onClear?.()}>
        {tw('clear')}
      </Button>
      {p.saved}
      {p.save}
    </div>
  );
}
