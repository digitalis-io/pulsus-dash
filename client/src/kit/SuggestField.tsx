/**
 * A text field with suggestions (#764): what is typed is the value, whether or not it is in the
 * list. The rest of the page is inert while the list is open (axe `aria-hidden-focus`).
 */
import { useId, useLayoutEffect, useState, type JSX } from 'react';
import {
  ComboBox,
  FieldError,
  Input,
  Label,
  ListBox,
  ListBoxItem,
  type Key,
} from 'react-aria-components';
import { cx } from './cx';
import { inertOutside } from './inertOutside';
import { Popover } from './Popover';
import select from './Select.module.css';
import styles from './TextField.module.css';

export interface Suggestion {
  readonly id: string;
  readonly text: string;
}

export function SuggestField(p: {
  readonly label: string;
  readonly value: string;
  readonly items: readonly Suggestion[];
  readonly onChange: (text: string) => void;
  /** An item was chosen from the list; `onChange` has its text. */
  readonly onPick?: (id: string) => void;
  readonly placeholder?: string;
  readonly error?: string | null;
  readonly mono?: boolean;
}): JSX.Element {
  const id = useId();
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => (open ? inertOutside(`[data-suggest="${id}"]`) : undefined), [open, id]);
  // A value from the list is one of several: all are shown to change it.
  const needle = p.items.some((i) => i.text === p.value) ? '' : p.value.toLowerCase();
  const items = p.items.filter((i) => i.text.toLowerCase().includes(needle)).slice(0, 50);
  const invalid = p.error != null;
  return (
    <ComboBox
      allowsCustomValue
      menuTrigger="focus"
      items={items}
      inputValue={p.value}
      onInputChange={(text) => {
        if (text !== p.value) p.onChange(text);
      }}
      value={null}
      onChange={(k: Key | null) => {
        const item = items.find((i) => i.id === k);
        if (item === undefined) return;
        p.onChange(item.text);
        p.onPick?.(item.id);
      }}
      onOpenChange={setOpen}
      isInvalid={invalid}
      validationBehavior="aria"
      className={cx(styles['field'])}
      data-suggest={id}
    >
      <Label className={cx(styles['label'])}>{p.label}</Label>
      <Input
        className={cx(styles['input'], p.mono === true && styles['mono'])}
        placeholder={p.placeholder ?? ''}
      />
      <FieldError className={cx(styles['error'])}>{p.error}</FieldError>
      <Popover placement="bottom start" className={cx(select['popover'])} data-suggest={id}>
        <ListBox<Suggestion> className={cx(select['list'])}>
          {(i: Suggestion) => (
            <ListBoxItem id={i.id} textValue={i.text} className={cx(select['option'])}>
              {i.text}
            </ListBoxItem>
          )}
        </ListBox>
      </Popover>
    </ComboBox>
  );
}
