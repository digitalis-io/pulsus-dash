/**
 * A section with a list to pick from: its head reads as a board's, with a glass at the right that opens the search over the
 * title, as in the menu's Boards row. The field stays as long as it holds words; Escape or its × closes it.
 */
import { use, useId, useLayoutEffect, useRef, useState, type JSX } from 'react';
import { t } from '../../../i18n/t';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { Icon } from '../../../kit/Icon';
import { Section, type SectionProps } from '../../../kit/Section';
import { Tooltip } from '../../../kit/Tooltip';
import { FilterField } from '../../../shell/tree/FilterField';
import styles from './frame.module.css';
import { NamesSwitchContext } from './listsWidth';

export interface ListSearch {
  readonly label: string;
  /** What the empty field says. */
  readonly hint: string;
  readonly value: string;
  readonly onChange: (text: string) => void;
  /** How many were found, where that is known. */
  readonly count?: number | null;
  readonly isDisabled?: boolean;
  /** Down, into the list. */
  readonly onDown?: () => void;
  readonly onEnter?: () => void;
}

/** In the head of the first list: every name whole, or the person's own width. */
function NamesButton(): JSX.Element | null {
  const names = use(NamesSwitchContext);
  const id = useId();
  const [has, setHas] = useState(false);
  const claim = names?.claim;
  const release = names?.release;
  useLayoutEffect(() => {
    setHas(claim?.(id) === true);
    return () => release?.(id);
  }, [claim, release, id]);
  if (names === null || !has) return null;
  return (
    <Tooltip label={t('nav.fitNames')}>
      <Button
        variant="ghost"
        className={cx(styles['glassButton'])}
        aria-label={t('nav.fitNames')}
        aria-pressed={names.isWhole}
        onPress={names.flip}
      >
        <Icon name="move-horizontal" />
      </Button>
    </Tooltip>
  );
}

export function ListSection({
  search: s,
  actions,
  ...section
}: Omit<SectionProps, 'over' | 'isFilled'> & { readonly search: ListSearch }): JSX.Element {
  const [isOpen, setOpen] = useState(false);
  const isShown = (isOpen || s.value !== '') && s.isDisabled !== true;
  const button = useRef<HTMLButtonElement>(null);
  /** Out of the field: its button takes the focus once it shows again. */
  const leaving = useRef(false);
  useLayoutEffect(() => {
    if (isShown || !leaving.current) return;
    leaving.current = false;
    button.current?.focus();
  }, [isShown]);
  return (
    <Section
      {...section}
      isFilled
      actions={
        <>
          {actions}
          <NamesButton />
          <Button
            ref={button}
            variant="ghost"
            className={cx(styles['glassButton'])}
            aria-label={s.label}
            isDisabled={s.isDisabled === true}
            data-head-search=""
            onPress={() => {
              setOpen(true);
            }}
          >
            <span className={cx(styles['glass'])} aria-hidden="true" />
          </Button>
        </>
      }
      over={
        isShown && (
          <FilterField
            over
            // It may be there with its words as the list comes: then the focus stays where it is.
            takesFocus={() => isOpen}
            label={s.label}
            hint={s.hint}
            text={s.value}
            count={s.count ?? null}
            onText={(text) => {
              // Emptied by hand it stays as long as it has the focus.
              setOpen(true);
              s.onChange(text);
            }}
            onClear={() => {
              leaving.current = true;
              setOpen(false);
              s.onChange('');
            }}
            onDown={() => s.onDown?.()}
            onEnter={() => s.onEnter?.()}
            onLeft={() => {
              if (s.value === '' && !leaving.current) setOpen(false);
            }}
          />
        )
      }
    />
  );
}
