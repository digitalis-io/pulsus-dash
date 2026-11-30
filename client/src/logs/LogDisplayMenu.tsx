/**
 * The log toolbar's Display menu (T26-010): a 28 px icon button (`sliders-horizontal`) after Wrap
 * lines whose menu holds checkbox items, Minimap and Prettify JSON. Each item shows only when its
 * change handler is given; with none the button is not rendered. A pointer or Space toggles an
 * item and keeps the menu open, Enter toggles and closes it (React Aria's multiple-selection menu).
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
  readonly prettify: boolean;
  readonly onPrettifyChange?: (on: boolean) => void;
}

type ItemId = 'minimap' | 'prettify';

export function LogDisplayMenu({
  minimap,
  onMinimapChange,
  prettify,
  onPrettifyChange,
}: LogDisplayMenuProps): JSX.Element | null {
  if (onMinimapChange === undefined && onPrettifyChange === undefined) return null;
  const selected: ItemId[] = [];
  if (minimap && onMinimapChange !== undefined) selected.push('minimap');
  if (prettify && onPrettifyChange !== undefined) selected.push('prettify');
  const has = (keys: Selection, id: ItemId): boolean => keys === 'all' || keys.has(id);
  const onSelectionChange = (keys: Selection): void => {
    if (onMinimapChange !== undefined && has(keys, 'minimap') !== minimap) {
      onMinimapChange(!minimap);
    }
    if (onPrettifyChange !== undefined && has(keys, 'prettify') !== prettify) {
      onPrettifyChange(!prettify);
    }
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
          selectionMode="multiple"
          selectedKeys={selected}
          onSelectionChange={onSelectionChange}
        >
          {onMinimapChange !== undefined && <MenuItem id="minimap">{t('logs.minimap')}</MenuItem>}
          {onPrettifyChange !== undefined && (
            <MenuItem id="prettify">{t('logs.prettify')}</MenuItem>
          )}
        </Menu>
      </Popover>
    </MenuTrigger>
  );
}
