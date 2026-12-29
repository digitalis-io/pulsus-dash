/**
 * The field of a text variable above the board (#888 D5; SRF-017, T08-007, T08-008): the label and the text in one box
 * of the height of the chips beside it. What is typed applies on Enter or on leaving the field, never on each
 * key, so a panel asks once; Escape puts back what applies. A pattern that isn't an expression of its own, and a
 * text that makes the address too long, stay in the field with the reason, and nothing changes.
 */
import { useRef, useState, type FocusEvent, type KeyboardEvent, type ReactElement } from 'react';
import { FieldError, Input, Label, Text, TextField } from 'react-aria-components';
import { useLocation } from 'react-router';
import type { BoardVariable } from '../../api/types';
import type { VarState } from '../../boards/resolveVariables';
import { tp } from '../../boards/t';
import { cleanText, patternProblem } from '../../boards/textValue';
import { t } from '../../i18n/t';
import { cx } from '../../kit/cx';
import { IconButton } from '../../kit/IconButton';
import { encodeValue, MAX_PARAM_VALUE, type ParamError } from '../../state/boardParams';
import styles from './TextVariable.module.css';

export interface TextVariableProps {
  readonly def: BoardVariable;
  readonly state: VarState | undefined;
  /** Writes the encoded address value. */
  readonly onCommit: (encoded: readonly string[]) => ParamError | null;
}

const textOf = (s: VarState | undefined): string =>
  s !== undefined && 'selection' in s && 'values' in s.selection
    ? (s.selection.values[0] ?? '')
    : '';

export function TextVariable({ def, state, onCommit }: TextVariableProps): ReactElement {
  const label = def.label === '' ? def.name : def.label;
  const applied = textOf(state);
  const [text, setText] = useState(applied);
  const { key } = useLocation();
  const [seen, setSeen] = useState({ applied, key });
  // The texts that are in the address and that the board, which can be slow to render, doesn't show yet.
  const [sent, setSent] = useState<readonly string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const box = useRef<HTMLDivElement>(null);
  if (seen.applied !== applied || seen.key !== key) {
    const own = sent.indexOf(applied);
    setSeen({ applied, key });
    // Another navigation without them: they didn't come, and can be sent again.
    setSent(own < 0 ? [] : sent.slice(own + 1));
    // Back, a link or another default: the field shows what applies. Of its own text it knows, and more may be typed.
    if (own < 0 && seen.applied !== applied) {
      setText(applied);
      setError(null);
    }
  }
  const latest = sent.at(-1) ?? applied;
  const problemOf = (s: string): string | null => {
    const p = def.pattern === true ? patternProblem(s) : null;
    return p === null ? null : tp(`variables.pattern.${p}`);
  };
  const apply = (next: string): void => {
    if (next === latest) {
      setError(null);
      return;
    }
    const problem = problemOf(next);
    if (problem !== null) {
      setError(problem);
      return;
    }
    const refused = onCommit([encodeValue(next)]);
    setError(refused === null ? null : t(refused));
    if (refused === null) setSent([...sent, next]);
  };
  const onKeyDown = (e: KeyboardEvent): void => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      apply(text);
    } else if (e.key === 'Escape' && (text !== latest || error !== null)) {
      e.preventDefault();
      e.stopPropagation();
      setText(latest);
      setError(null);
    }
  };
  // The field and its Clear are one: going from one to the other leaves nothing.
  const onBlur = (e: FocusEvent): void => {
    if (box.current?.contains(e.relatedTarget) !== true) apply(text);
  };
  const waits = text !== latest;
  const shown = error ?? (waits ? null : problemOf(text));
  const hint = tp('variables.text.apply');

  return (
    <div
      className={cx(styles['field'])}
      data-text-variable={def.name}
      data-waits={waits ? '' : undefined}
    >
      <TextField
        value={text}
        isInvalid={shown !== null}
        validationBehavior="aria"
        className={cx(styles['wrap'])}
        onChange={(s) => {
          setText(Array.from(cleanText(s)).slice(0, MAX_PARAM_VALUE).join(''));
          setError(null);
        }}
      >
        <div ref={box} className={cx(styles['box'])}>
          <Label className={cx(styles['label'])}>{label}</Label>
          {def.pattern === true && (
            <span className={cx(styles['regex'])} aria-hidden="true">
              .*
            </span>
          )}
          <Input
            ref={input}
            className={cx(styles['input'], def.pattern === true ? styles['mono'] : undefined)}
            autoComplete="off"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            enterKeyHint="go"
            onKeyDown={onKeyDown}
            onBlur={onBlur}
          />
          {waits && (
            <span className={cx(styles['enter'])} title={hint} aria-hidden="true">
              ↵
            </span>
          )}
          {text !== '' && (
            <IconButton
              icon="x"
              aria-label={tp('variables.text.clear', { label })}
              className={cx(styles['clear'])}
              onBlur={onBlur}
              onPress={() => {
                setText('');
                apply('');
                input.current?.focus();
              }}
            />
          )}
        </div>
        <Text slot="description" className={cx(styles['hidden'])}>
          {def.pattern === true ? `${tp('variables.text.regex')}. ${hint}` : hint}
        </Text>
        <FieldError className={cx(styles['error'])}>{shown}</FieldError>
      </TextField>
    </div>
  );
}
