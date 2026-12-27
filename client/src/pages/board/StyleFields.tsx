/**
 * The small parts the Style section and its Axes group share (plan #411 §3.3, §4.1, §4.5): a text
 * field that keeps what is typed while its value follows the draft, a group frame with its name,
 * change dot and Reset, and a muted note.
 */
import { useState, type JSX, type ReactNode } from 'react';
import type { GroupId } from '../../boards/styleEditor';
import { t, type MessageId } from '../../i18n/t';
import { Button } from '../../kit/Button';
import { cx } from '../../kit/cx';
import { TextField } from '../../kit/TextField';
import styles from './StyleSection.module.css';

/** A parsed field: its value, null for a blank field, or `'invalid'`. */
export type Parsed<V> = V | null | 'invalid';

/**
 * A text field over a value of the draft: every keystroke goes to `onCommit` parsed. A value set
 * from outside (Reset, a preset, another control) replaces the text; a value the text already reads
 * (`90s` for 90 000) leaves it as typed.
 */
export function TextControl<V extends string | number>(p: {
  readonly label: string;
  readonly value: V | null;
  readonly format: (v: V) => string;
  readonly parse: (text: string) => Parsed<V>;
  readonly error: string | null;
  readonly readOnly: boolean;
  readonly placeholder?: string;
  readonly mono?: boolean;
  readonly onCommit: (v: Parsed<V>) => void;
}): JSX.Element {
  const textOf = (v: V | null): string => (v === null ? '' : p.format(v));
  const [text, setText] = useState(textOf(p.value));
  const [seen, setSeen] = useState(p.value);
  if (seen !== p.value) {
    setSeen(p.value);
    if (p.parse(text) !== p.value) setText(textOf(p.value));
  }
  return (
    <TextField
      label={p.label}
      value={text}
      isDisabled={p.readOnly}
      autoComplete="off"
      mono={p.mono ?? false}
      error={p.error}
      {...(p.placeholder === undefined ? {} : { placeholder: p.placeholder })}
      onChange={(s) => {
        setText(s);
        p.onCommit(p.parse(s));
      }}
    />
  );
}

const NUMBER = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;

/** A number field's text: blank → null, a finite number, else invalid. */
export function parseNumberText(text: string): Parsed<number> {
  const s = text.trim();
  if (s === '') return null;
  return NUMBER.test(s) && Number.isFinite(Number(s)) ? Number(s) : 'invalid';
}

/** A field's error line under a control that has no error slot of its own. */
export function ControlError({ error }: { readonly error: string | null }): JSX.Element | null {
  return error === null ? null : <p className={cx(styles['error'])}>{error}</p>;
}

/**
 * A segmented control with its name shown above it, as the text fields show theirs. The shown name
 * is `aria-hidden`: the control's own `aria-label` names it.
 */
export function Segmented({
  label,
  aside,
  asideId,
  children,
}: {
  readonly label: string;
  /** A word beside the name (the chosen series differ, #565). */
  readonly aside?: string;
  /** Its id, for the options it describes. */
  readonly asideId?: string;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <div className={cx(styles['segmented'])}>
      <span className={cx(styles['fieldLabel'])} aria-hidden="true">
        {label}
      </span>
      {aside !== undefined && (
        <span id={asideId} className={cx(styles['aside'])}>
          {aside}
        </span>
      )}
      {children}
    </div>
  );
}

/** A muted line under a control (a hint or a note). */
export function Note({
  children,
  data,
}: {
  readonly children: ReactNode;
  readonly data?: string;
}): JSX.Element {
  return (
    <p className={cx(styles['note'])} {...(data === undefined ? {} : { [`data-${data}`]: '' })}>
      {children}
    </p>
  );
}

/**
 * One group: its name with a dot while it is `modified` (any of its keys stored), and Reset, enabled
 * then, which removes them.
 */
export function StyleGroup(p: {
  readonly id: GroupId;
  readonly modified: boolean;
  readonly readOnly: boolean;
  readonly onReset: () => void;
  readonly children: ReactNode;
}): JSX.Element {
  const name = t(`editor.style.group.${p.id}` as MessageId);
  const { modified } = p;
  return (
    <fieldset className={cx(styles['group'])} data-style-group={p.id}>
      <legend className={cx(styles['legend'])}>
        {name}
        {modified && (
          <span className={cx(styles['dot'])} data-modified="">
            <span className={cx(styles['srOnly'])}>{t('editor.style.modified')}</span>
          </span>
        )}
      </legend>
      <Button
        variant="ghost"
        className={cx(styles['reset'])}
        aria-label={t('editor.style.resetGroup', { group: name })}
        isDisabled={p.readOnly || !modified}
        onPress={p.onReset}
      >
        {t('editor.style.reset')}
      </Button>
      <div className={cx(styles['controls'])}>{p.children}</div>
    </fieldset>
  );
}
