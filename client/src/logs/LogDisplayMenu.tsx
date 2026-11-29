/**
 * The log toolbar's Display menu (T26-010): a 28 px icon button (`sliders-horizontal`) after Wrap
 * lines whose menu holds checkbox items. Each item shows only when its change handler is given;
 * with none the button is not rendered. A pointer or Space toggles an item and keeps the menu
 * open, Enter toggles and closes it (React Aria's multiple-selection menu).
 */
import type { JSX } from 'react';
import { MenuTrigger, type Selection } from 'react-aria-components';
import { t } from '../i18n/t';
import { IconButton } from '../kit/IconButton';
import { Menu, MenuItem } from '../kit/Menu';
import { Popover } from '../kit/Popover';
import { cx } from '../kit/cx';
import styles from './LogMinimap.module.css';

export interface LogDisplayMenuProps {
  readonly minimap: boolean;
  readonly onMinimapChange?: (on: boolean) => void;
}

type ItemId = 'minimap';

export function LogDisplayMenu({
  minimap,
  onMinimapChange,
}: LogDisplayMenuProps): JSX.Element | null {
  if (onMinimapChange === undefined) return null;
  const selected: ItemId[] = minimap ? ['minimap'] : [];
  const onSelectionChange = (keys: Selection): void => {
    const on = keys === 'all' || keys.has('minimap');
    if (on !== minimap) onMinimapChange(on);
  };
  return (
    <MenuTrigger>
      <IconButton
        icon="sliders-horizontal"
        aria-label={t('logs.display')}
        className={cx(styles['glyph'])}
      />
      <Popover placement="bottom end">
        <Menu
          aria-label={t('logs.display.menu')}
          selectionMode="multiple"
          selectedKeys={selected}
          onSelectionChange={onSelectionChange}
        >
          <MenuItem id="minimap">{t('logs.minimap')}</MenuItem>
        </Menu>
      </Popover>
    </MenuTrigger>
  );
}
