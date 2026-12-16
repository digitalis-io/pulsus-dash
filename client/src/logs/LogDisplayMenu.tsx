/**
 * The log toolbar's Display menu (T26-010, T26-025): a 28 px icon button (`sliders-horizontal`)
 * after Wrap lines whose menu holds the checkbox items Minimap and Prettify JSON, then the
 * **Dedupe** section, a single choice of Off, Exact, Numbers and Signature, and the **Context
 * lines** section (#373), a single choice of None, 2, 5 and 10, disabled with the note "Filter lines
 * first" while the filter is empty. Each item (and the Dedupe section) shows only when its change
 * handler is given; with none the button is not rendered. Context lines are the list's own state,
 * so their section shows whenever the menu does. A pointer or Space toggles a checkbox and keeps
 * the menu open, Enter toggles and closes it (React Aria's selection menu); a Dedupe or Context
 * choice is the same with radio items.
 */
import type { JSX } from 'react';
import { MenuTrigger, type Selection } from 'react-aria-components';
import { t, type MessageId } from '../i18n/t';
import { IconButton } from '../kit/IconButton';
import { Menu, MenuItem, MenuSection } from '../kit/Menu';
import { Popover } from '../kit/Popover';
import { cx } from '../kit/cx';
import { CONTEXT_CHOICES, type ContextLines } from './context';
import { DEDUPE_MODES, type DedupeMode } from './dedupe';
import styles from './LogMinimap.module.css';

export interface LogDisplayMenuProps {
  readonly minimap: boolean;
  readonly onMinimapChange?: (on: boolean) => void;
  readonly prettify: boolean;
  readonly onPrettifyChange?: (on: boolean) => void;
  readonly dedupe: DedupeMode;
  readonly onDedupeChange?: (m: DedupeMode) => void;
  /** Context lines (T26-023): the list's own choice. */
  readonly context: ContextLines;
  readonly onContextChange: (n: ContextLines) => void;
  /** Filter lines has no text: the Context items are disabled. */
  readonly contextDisabled: boolean;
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
  context,
  onContextChange,
  contextDisabled,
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
  const onContext = (keys: Selection): void => {
    if (keys === 'all' || contextDisabled) return;
    const next = CONTEXT_CHOICES.find((n) => keys.has(String(n)));
    if (next !== undefined && next !== context) onContextChange(next);
  };
  const disabledNote = contextDisabled ? t('logs.context.disabled') : undefined;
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
          <MenuSection
            title={t('logs.context')}
            aria-label={t('logs.context')}
            {...(disabledNote === undefined ? {} : { note: disabledNote })}
            selectionMode="single"
            disallowEmptySelection
            selectedKeys={[String(context)]}
            onSelectionChange={onContext}
          >
            {CONTEXT_CHOICES.map((n) => (
              <MenuItem
                key={n}
                id={String(n)}
                isDisabled={contextDisabled}
                {...(disabledNote === undefined ? {} : { description: disabledNote })}
              >
                {n === 0 ? t('logs.context.none') : t('logs.context.n', { n })}
              </MenuItem>
            ))}
          </MenuSection>
        </Menu>
      </Popover>
    </MenuTrigger>
  );
}
