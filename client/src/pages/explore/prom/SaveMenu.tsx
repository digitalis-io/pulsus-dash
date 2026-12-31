/** What to do with the query: an alert on it, a panel of a board, or its link. */
import type { JSX, Ref } from 'react';
import { MenuTrigger } from 'react-aria-components';
import { tb } from '../../../i18n/messages.addToBoard';
import { tq } from '../../../i18n/messages.promPage';
import { tsq } from '../../../i18n/messages.savedQueries';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { Icon } from '../../../kit/Icon';
import { Menu, MenuItem } from '../../../kit/Menu';
import { Popover } from '../../../kit/Popover';
import styles from './PromPage.module.css';

export interface SaveMenuProps {
  readonly buttonRef: Ref<HTMLButtonElement>;
  /** There is a query, if only typed. */
  readonly isEnabled: boolean;
  /** One that ran, or is of several. */
  readonly hasRun: boolean;
  /** Saves it under a name; null: this person may not. */
  readonly onQuery: (() => void) | null;
  /** Null: this person may not. */
  readonly onAlert: (() => void) | null;
  /** Null: this person may not. */
  readonly onBoard: (() => void) | null;
  /** The query runs, so that there is something to put on a board. */
  readonly runs: boolean;
  /** Why what is there can't be put on a board; null: it can. */
  readonly noBoard: string | null;
  /** What to know before: which query an alert is about, and what isn't taken along. */
  readonly notes: readonly string[];
  /** Why there is nothing to be alerted of; null: there is. */
  readonly noAlert: string | null;
  readonly onLink: () => void;
}

export function SaveMenu({
  buttonRef,
  isEnabled,
  hasRun,
  onQuery,
  onAlert,
  onBoard,
  runs,
  noBoard,
  notes,
  noAlert,
  onLink,
}: SaveMenuProps): JSX.Element {
  const said = [
    ...(noAlert === null || onAlert === null ? [] : [noAlert]),
    ...notes,
    ...(noBoard === null || onBoard === null ? [] : [noBoard]),
  ];
  return (
    <MenuTrigger>
      <Button ref={buttonRef} isDisabled={!isEnabled}>
        {tq('save')}
        <Icon name="chevron-down" />
      </Button>
      <Popover placement="bottom end">
        <div className={cx(styles['saveMenu'])}>
          <Menu
            aria-label={tq('save')}
            onAction={(id) => {
              if (id === 'query') onQuery?.();
              else if (id === 'alert') onAlert?.();
              else if (id === 'board') onBoard?.();
              else onLink();
            }}
          >
            {onQuery !== null && (
              <MenuItem id="query" icon={<Icon name="pin" />}>
                {tsq('save')}
              </MenuItem>
            )}
            {onAlert !== null && (
              <MenuItem
                id="alert"
                icon={<Icon name="bell" />}
                isDisabled={!hasRun || noAlert !== null}
                {...(hasRun && noAlert === null ? {} : { description: noAlert ?? tb('first') })}
              >
                {tq('save.alert')}
              </MenuItem>
            )}
            {onBoard !== null && (
              <MenuItem
                id="board"
                icon={<Icon name="layout-dashboard" />}
                isDisabled={!runs || noBoard !== null}
                {...(runs && noBoard === null ? {} : { description: noBoard ?? tb('first') })}
              >
                {tb('title')}
              </MenuItem>
            )}
            <MenuItem
              id="link"
              icon={<Icon name="link" />}
              isDisabled={!hasRun}
              {...(hasRun ? {} : { description: tb('first') })}
            >
              {tq('save.link')}
            </MenuItem>
          </Menu>
        </div>
        {(onAlert !== null || onBoard !== null) && said.length > 0 && (
          <div className={cx(styles['saveNotes'])} role="note" data-save-notes="">
            {said.map((x) => (
              <p key={x}>{x}</p>
            ))}
          </div>
        )}
      </Popover>
    </MenuTrigger>
  );
}
