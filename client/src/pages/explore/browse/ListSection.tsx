/**
 * A section with a list to pick from: its head reads as a board's, with a glass at the right that opens the search over the
 * title, as in the menu's Boards row. The field stays as long as it holds words; Escape or its × closes it.
 */
import { useLayoutEffect, useRef, useState, type JSX } from 'react';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { Section, type SectionProps } from '../../../kit/Section';
import { FilterField } from '../../../shell/tree/FilterField';
import styles from './frame.module.css';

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
