/**
 * A number field with − and + (plan #411 §3.2; T27 §4.4): React Aria's `TextField` and `Input`,
 * and two React Aria `Button`s out of the tab order. Every keystroke calls `onCommit` at once with
 * the parsed value (`''` → null, text that is not a number → `'invalid'`), so the caller's draft is
 * never behind the field; typed text is never clamped (an invalid value shows the caller's error).
 * ArrowUp and ArrowDown, and the buttons, step from the value, or from `placeholder` when the field
 * is blank, by `step`, clamped to [min, max]. No timer of its own.
 */
import { useState } from 'react';
import {
  Button,
  FieldError,
  Input,
  Label,
  TextField as AriaTextField,
} from 'react-aria-components';
import { t } from '../i18n/start';
import { cx } from './cx';
import styles from './Stepper.module.css';

export interface StepperProps {
  label: string;
  value: number | null;
  /** The value the arrows step from when the field is blank, shown as its placeholder. */
  placeholder: number;
  /** Shown instead of `placeholder` (a blank that means Auto). */
  placeholderText?: string;
  /** A value equal to `placeholder` is one of its own, not a blank field (an override, #565). */
  keepsPlaceholder?: boolean;
  step: number;
  min: number;
  max: number;
  error: string | null;
  isDisabled?: boolean;
  /** Called synchronously on every keystroke, ArrowUp/ArrowDown and ±; no timer of its own. */
  onCommit: (v: number | null | 'invalid', o: { typing: boolean }) => void;
}

const NUMBER = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;

/** The field's text as a value: blank → null, a number, else invalid. */
export function parseNumber(text: string): number | null | 'invalid' {
  const s = text.trim();
  if (s === '') return null;
  return NUMBER.test(s) ? Number(s) : 'invalid';
}

const textOf = (v: number | null): string => (v === null ? '' : String(v));

export function Stepper(p: StepperProps) {
  const [text, setText] = useState(textOf(p.value));
  const [seen, setSeen] = useState(p.value);
  // A value set from outside (Reset, a preset) replaces the text; a value the text already reads
  // (a keystroke's own commit, `3.` for 3, or a blank field for the placeholder) leaves it as typed.
  if (seen !== p.value) {
    setSeen(p.value);
    // A blank field that shows a word (Auto) reads as no value.
    const isPlaceholder = p.placeholderText === undefined && p.keepsPlaceholder !== true;
    const shown = parseNumber(text) ?? (isPlaceholder ? p.placeholder : null);
    if (shown !== p.value) setText(textOf(p.value));
  }
  const stepBy = (dir: 1 | -1): void => {
    const v = parseNumber(text);
    const base = typeof v === 'number' ? v : p.placeholder;
    const next = Math.min(p.max, Math.max(p.min, Number((base + dir * p.step).toFixed(9))));
    setText(textOf(next));
    p.onCommit(next, { typing: false });
  };
  const invalid = p.error !== null;
  return (
    <AriaTextField
      value={text}
      onChange={(s) => {
        setText(s);
        p.onCommit(parseNumber(s), { typing: true });
      }}
      isDisabled={p.isDisabled ?? false}
      isInvalid={invalid}
      validationBehavior="aria"
      className={cx(styles['field'])}
    >
      <Label className={cx(styles['label'])}>{p.label}</Label>
      {/* `data-stepper`: the − and + have their keys in the field (the keyboard harness, #411). */}
      <div className={cx(styles['row'])} data-stepper="">
        <Input
          className={cx(styles['input'])}
          inputMode="decimal"
          autoComplete="off"
          placeholder={p.placeholderText ?? String(p.placeholder)}
          onKeyDown={(e) => {
            if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
            e.preventDefault();
            stepBy(e.key === 'ArrowUp' ? 1 : -1);
          }}
        />
        <Button
          className={cx(styles['button'])}
          excludeFromTabOrder
          aria-label={t('editor.style.decrease', { label: p.label })}
          isDisabled={p.isDisabled ?? false}
          onPress={() => {
            stepBy(-1);
          }}
        >
          −
        </Button>
        <Button
          className={cx(styles['button'])}
          excludeFromTabOrder
          aria-label={t('editor.style.increase', { label: p.label })}
          isDisabled={p.isDisabled ?? false}
          onPress={() => {
            stepBy(1);
          }}
        >
          +
        </Button>
      </div>
      <FieldError className={cx(styles['error'])}>{p.error}</FieldError>
    </AriaTextField>
  );
}
