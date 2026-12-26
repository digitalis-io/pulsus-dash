/**
 * A text field with suggestions (#764): what is typed is the value, whether or not it is in the
 * list.
 */
import {
  useContext,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type JSX,
} from 'react';
import {
  ComboBox,
  ComboBoxStateContext,
  FieldError,
  Input,
  Label,
  ListBox,
  ListBoxItem,
  type Key,
} from 'react-aria-components';
import { cx } from './cx';
import { Popover } from './Popover';
import select from './Select.module.css';
import styles from './TextField.module.css';

export interface Suggestion {
  readonly id: string;
  readonly text: string;
}

/** Closes the list after a pick (`picks` counts them): no value is kept here, so nothing else does. */
function CloseOnPick({ picks }: { readonly picks: number }): null {
  const state = useContext(ComboBoxStateContext);
  const close = useEffectEvent(() => {
    state?.close();
  });
  useEffect(() => {
    if (picks === 0) return undefined;
    // After the chosen text has reached the field, which opens the list as typing does.
    const id = window.setTimeout(() => {
      close();
    }, 0);
    return () => {
      window.clearTimeout(id);
    };
  }, [picks]);
  return null;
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
  readonly isDisabled?: boolean;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const [picks, setPicks] = useState(0);
  useLayoutEffect(() => {
    if (!open) return undefined;
    // React Aria hides the page behind an open list with `aria-hidden`, focusable fields and all,
    // except what is in its top layer. These fields stand side by side: the page stays live, so one
    // click or Tab goes on to the next.
    const app = box.current?.closest('body > *');
    app?.setAttribute('data-react-aria-top-layer', 'true');
    return () => {
      app?.removeAttribute('data-react-aria-top-layer');
    };
  }, [open]);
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
        // An open list would offer the next option to Tab in place of the chosen one.
        setPicks(picks + 1);
        p.onChange(item.text);
        p.onPick?.(item.id);
      }}
      onOpenChange={setOpen}
      isInvalid={invalid}
      isDisabled={p.isDisabled ?? false}
      validationBehavior="aria"
      className={cx(styles['field'])}
      ref={box}
    >
      <CloseOnPick picks={picks} />
      <Label className={cx(styles['label'])}>{p.label}</Label>
      <Input
        className={cx(styles['input'], p.mono === true && styles['mono'])}
        placeholder={p.placeholder ?? ''}
      />
      <FieldError className={cx(styles['error'])}>{p.error}</FieldError>
      <Popover placement="bottom start" className={cx(select['popover'])}>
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
