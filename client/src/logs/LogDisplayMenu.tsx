/**
 * The log toolbar's Display menu (T26-010, T26-025): a 28 px icon button (`sliders-horizontal`)
 * after Wrap lines whose menu holds the checkbox items Minimap and Prettify JSON, then the
 * **Dedupe** section, a single choice of Off, Exact, Numbers and Signature. Each item (and the
 * section) shows only when its change handler is given; with none the button is not rendered. A
 * pointer or Space toggles a checkbox and keeps the menu open, Enter toggles and closes it (React
 * Aria's selection menu); a Dedupe choice is the same with radio items.
 */
import type { JSX } from 'react';
import { MenuTrigger, type Selection } from 'react-aria-components';
import { t, type MessageId } from '../i18n/t';
import { IconButton } from '../kit/IconButton';
import { Menu, MenuItem, MenuSection } from '../kit/Menu';
import { Popover } from '../kit/Popover';
import { cx } from '../kit/cx';
import { DEDUPE_MODES, type DedupeMode } from './dedupe';
import styles from './LogMinimap.module.css';

export interface LogDisplayMenuProps {
  readonly minimap: boolean;
  readonly onMinimapChange?: (on: boolean) => void;
  readonly prettify: boolean;
  readonly onPrettifyChange?: (on: boolean) => void;
  readonly dedupe: DedupeMode;
  readonly onDedupeChange?: (m: DedupeMode) => void;
}

type ItemId = 'minimap' | 'prettify';

const DEDUPE_LABEL: Readonly<Record<DedupeMode, MessageId>> = {
  off: 'logs.dedupe.off',
  exact: 'logs.dedupe.exact',
  numbers: 'logs.dedupe.numbers',
  signature: 'logs.dedupe.signature',
};

export function LogDisplayMenu({
  minimap,
  onMinimapChange,
  prettify,
  onPrettifyChange,
  dedupe,
  onDedupeChange,
}: LogDisplayMenuProps): JSX.Element | null {
  const checks = onMinimapChange !== undefined || onPrettifyChange !== undefined;
  if (!checks && onDedupeChange === undefined) return null;
  const selected: ItemId[] = [];
  if (minimap && onMinimapChange !== undefined) selected.push('minimap');
  if (prettify && onPrettifyChange !== undefined) selected.push('prettify');
  const has = (keys: Selection, id: ItemId): boolean => keys === 'all' || keys.has(id);
  const onChecks = (keys: Selection): void => {
    if (onMinimapChange !== undefined && has(keys, 'minimap') !== minimap) {
      onMinimapChange(!minimap);
    }
    if (onPrettifyChange !== undefined && has(keys, 'prettify') !== prettify) {
      onPrettifyChange(!prettify);
    }
  };
  const onDedupe = (keys: Selection): void => {
    if (keys === 'all' || onDedupeChange === undefined) return;
    const next = DEDUPE_MODES.find((m) => keys.has(m));
    if (next !== undefined && next !== dedupe) onDedupeChange(next);
  };
  return (
    <MenuTrigger>
      <IconButton
        icon="sliders-horizontal"
        aria-label={t('logs.display')}
        className={cx(styles['glyph'])}
      />
      <Popover placement="bottom end">
        <Menu aria-label={t('logs.display')}>
          {checks && (
            <MenuSection
              aria-label={t('logs.display')}
              selectionMode="multiple"
              selectedKeys={selected}
              onSelectionChange={onChecks}
            >
              {onMinimapChange !== undefined && (
                <MenuItem id="minimap">{t('logs.minimap')}</MenuItem>
              )}
              {onPrettifyChange !== undefined && (
                <MenuItem id="prettify">{t('logs.prettify')}</MenuItem>
              )}
            </MenuSection>
          )}
          {onDedupeChange !== undefined && (
            <MenuSection
              title={t('logs.dedupe')}
              aria-label={t('logs.dedupe')}
              selectionMode="single"
              disallowEmptySelection
              selectedKeys={[dedupe]}
              onSelectionChange={onDedupe}
            >
              {DEDUPE_MODES.map((m) => (
                <MenuItem key={m} id={m}>
                  {t(DEDUPE_LABEL[m])}
                </MenuItem>
              ))}
            </MenuSection>
          )}
        </Menu>
      </Popover>
    </MenuTrigger>
  );
}
