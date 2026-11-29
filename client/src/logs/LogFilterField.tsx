/**
 * The Filter lines field (#288) of the log list's toolbar: a native search input (T08-008) with a
 * filter glyph, the count of matches of the held lines, and a clear button (a tab stop while there
 * is text). Esc clears a non-empty field and keeps focus in it (react-aria `SearchField`).
 * The count is visible text; the caller announces it politely (T08-018).
 */
import { useRef, type JSX } from 'react';
import { Button, ButtonContext, Input, SearchField } from 'react-aria-components';
import { t } from '../i18n/t';
import { cx } from '../kit/cx';
import { Icon } from '../kit/Icon';
import { FILTER_MAX_LENGTH } from './lineFilter';
import styles from './LogFilterField.module.css';

export interface LogFilterFieldProps {
  readonly value: string;
  readonly onChange: (text: string) => void;
  /** "12 of 3,400", or null without a filter. */
  readonly count: string | null;
  /** The scan has not reached every held line yet. */
  readonly scanning: boolean;
}

export function LogFilterField(p: LogFilterFieldProps): JSX.Element {
  const inputRef = useRef<HTMLInputElement | null>(null);
  return (
    <SearchField
      aria-label={t('logs.filter')}
      value={p.value}
      onChange={p.onChange}
      maxLength={FILTER_MAX_LENGTH}
      className={cx(styles['field'])}
      data-log-filter=""
    >
      <Icon name="filter" className={cx(styles['glyph'])} />
      <Input
        ref={inputRef}
        className={cx(styles['input'])}
        placeholder={t('logs.filter')}
        spellCheck={false}
      />
      {p.count !== null && (
        <span
          className={cx(styles['count'])}
          data-log-filter-count=""
          data-scanning={p.scanning ? '' : undefined}
          aria-hidden="true"
        >
          {p.count}
        </span>
      )}
      {/* Our own clear button, outside the field's slot: react-aria's moves focus to the input on
          press start, which cancels a keyboard press, and leaves the button out of the tab order.
          Here it is a tab stop while there is text (IA-015: every control is keyboard-operable),
          and pressing it clears and returns focus to the input. */}
      <ButtonContext.Provider value={null}>
        <Button
          className={cx(styles['clear'])}
          aria-label={t('logs.filter.clear')}
          onPress={() => {
            p.onChange('');
            inputRef.current?.focus();
          }}
        >
          <Icon name="x" />
        </Button>
      </ButtonContext.Provider>
    </SearchField>
  );
}
