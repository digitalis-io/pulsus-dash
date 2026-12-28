import {
  FieldError,
  Input,
  Label,
  Text,
  TextField as AriaTextField,
  type TextFieldProps as AriaTextFieldProps,
} from 'react-aria-components';
import type { Ref } from 'react';
import styles from './TextField.module.css';
import { cx } from './cx';

export interface TextFieldProps extends Omit<
  AriaTextFieldProps,
  'className' | 'children' | 'form'
> {
  label: string;
  /** Shown, and linked by aria-describedby, when set (T08-008). */
  error?: string | null;
  /** A line below, which a screen reader reads with the field. */
  description?: string;
  /** The id of the form that the input belongs to, when that isn't the one around it. */
  form?: string;
  mono?: boolean;
  inputRef?: Ref<HTMLInputElement>;
  /** Shown in the empty input; never instead of the label. */
  placeholder?: string;
  /** Escape in the input reaches the page's Esc ladder (`data-escape-ladder`, T25-007). */
  escapeLadder?: boolean;
}

export function TextField({
  label,
  error,
  description,
  form,
  mono = false,
  inputRef,
  placeholder,
  escapeLadder = false,
  ...props
}: TextFieldProps) {
  const invalid = error !== null && error !== undefined;
  return (
    <AriaTextField
      {...props}
      isInvalid={invalid}
      validationBehavior="aria"
      className={cx(styles['field'])}
    >
      <Label className={cx(styles['label'])}>{label}</Label>
      <Input
        ref={inputRef}
        className={cx(styles['input'], mono ? styles['mono'] : undefined)}
        {...(form === undefined ? {} : { form })}
        {...(placeholder === undefined ? {} : { placeholder })}
        {...(escapeLadder ? { 'data-escape-ladder': '' } : {})}
      />
      <FieldError className={cx(styles['error'])}>{error}</FieldError>
      {description !== undefined && (
        <Text slot="description" className={cx(styles['description'])}>
          {description}
        </Text>
      )}
    </AriaTextField>
  );
}
