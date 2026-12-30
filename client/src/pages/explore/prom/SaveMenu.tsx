/** What to do with the query: an alert on it, or its link. More comes here later. */
import type { JSX } from 'react';
import { MenuTrigger } from 'react-aria-components';
import { tq } from '../../../i18n/messages.promPage';
import { Button } from '../../../kit/Button';
import { Icon } from '../../../kit/Icon';
import { Menu, MenuItem } from '../../../kit/Menu';
import { Popover } from '../../../kit/Popover';

export interface SaveMenuProps {
  /** There is a query. */
  readonly isEnabled: boolean;
  /** Null: this person may not. */
  readonly onAlert: (() => void) | null;
  readonly onLink: () => void;
}

export function SaveMenu({ isEnabled, onAlert, onLink }: SaveMenuProps): JSX.Element {
  return (
    <MenuTrigger>
      <Button isDisabled={!isEnabled}>
        {tq('save')}
        <Icon name="chevron-down" />
      </Button>
      <Popover placement="bottom end">
        <Menu
          aria-label={tq('save')}
          onAction={(id) => {
            if (id === 'alert') onAlert?.();
            else onLink();
          }}
        >
          {onAlert !== null && (
            <MenuItem id="alert" icon={<Icon name="bell" />}>
              {tq('save.alert')}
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
