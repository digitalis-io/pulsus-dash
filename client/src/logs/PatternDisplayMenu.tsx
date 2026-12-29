/** Patterns on a phone: Baseline and Sort (T26-048, T26-051) in a Display menu beside Show, where two selects would take rows of their own. */
import type { JSX } from 'react';
import { MenuTrigger, type Selection } from 'react-aria-components';
import { t, type MessageId } from '../i18n/t';
import { cx } from '../kit/cx';
import { IconButton } from '../kit/IconButton';
import { Menu, MenuItem, MenuSection } from '../kit/Menu';
import { Popover } from '../kit/Popover';
import styles from './LogMinimap.module.css';

export interface Choice<T extends string> {
  readonly title: MessageId;
  readonly value: T;
  readonly options: readonly { readonly id: T; readonly label: string }[];
  readonly onChange: (v: T) => void;
}

function ChoiceSection<T extends string>({ c }: { readonly c: Choice<T> }): JSX.Element {
  const onSelect = (keys: Selection): void => {
    const next = keys === 'all' ? undefined : c.options.find((o) => keys.has(o.id));
    if (next !== undefined && next.id !== c.value) c.onChange(next.id);
  };
  return (
    <MenuSection
      title={t(c.title)}
      aria-label={t(c.title)}
      selectionMode="single"
      disallowEmptySelection
      selectedKeys={[c.value]}
      onSelectionChange={onSelect}
    >
      {c.options.map((o) => (
        <MenuItem key={o.id} id={o.id}>
          {o.label}
        </MenuItem>
      ))}
    </MenuSection>
  );
}

export function PatternDisplayMenu<B extends string, S extends string>(p: {
  readonly baseline: Choice<B>;
  readonly sort: Choice<S>;
}): JSX.Element {
  return (
    <MenuTrigger>
      <IconButton
        icon="sliders-horizontal"
        aria-label={t('logs.display')}
        className={cx(styles['glyph'])}
      />
      <Popover placement="bottom end">
        <Menu aria-label={t('logs.display')}>
          <ChoiceSection c={p.baseline} />
          <ChoiceSection c={p.sort} />
        </Menu>
      </Popover>
    </MenuTrigger>
  );
}
