/** What to do with the query: an alert on it, a panel of a board, or its link. */
import type { JSX, Ref } from 'react';
import { MenuTrigger } from 'react-aria-components';
import { tb } from '../../../i18n/messages.addToBoard';
import { tq } from '../../../i18n/messages.promPage';
import { Button } from '../../../kit/Button';
import { Icon } from '../../../kit/Icon';
import { Menu, MenuItem } from '../../../kit/Menu';
import { Popover } from '../../../kit/Popover';

export interface SaveMenuProps {
  readonly buttonRef: Ref<HTMLButtonElement>;
  /** There is a query. */
  readonly isEnabled: boolean;
  /** Null: this person may not. */
  readonly onAlert: (() => void) | null;
  /** Null: this person may not. */
  readonly onBoard: (() => void) | null;
  /** The query runs, so that there is something to put on a board. */
  readonly runs: boolean;
  readonly onLink: () => void;
}

export function SaveMenu({
  buttonRef,
  isEnabled,
  onAlert,
  onBoard,
  runs,
  onLink,
}: SaveMenuProps): JSX.Element {
  return (
    <MenuTrigger>
      <Button ref={buttonRef} isDisabled={!isEnabled}>
        {tq('save')}
        <Icon name="chevron-down" />
      </Button>
      <Popover placement="bottom end">
        <Menu
          aria-label={tq('save')}
          onAction={(id) => {
            if (id === 'alert') onAlert?.();
            else if (id === 'board') onBoard?.();
            else onLink();
          }}
        >
          {onAlert !== null && (
            <MenuItem id="alert" icon={<Icon name="bell" />}>
              {tq('save.alert')}
            </MenuItem>
          )}
          {onBoard !== null && (
            <MenuItem
              id="board"
              icon={<Icon name="layout-dashboard" />}
              isDisabled={!runs}
              {...(runs ? {} : { description: tb('first') })}
            >
              {tb('title')}
            </MenuItem>
          )}
          <MenuItem id="link" icon={<Icon name="link" />}>
            {tq('save.link')}
          </MenuItem>
        </Menu>
      </Popover>
    </MenuTrigger>
  );
}
