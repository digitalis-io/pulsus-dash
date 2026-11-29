/**
 * The Filter lines field (#288) of the log list's toolbar: a native search input (T08-008) with a
 * filter glyph, the count of matches of the held lines, and a clear button (a tab stop while there
 * is text). Esc clears a non-empty field and keeps focus in it (react-aria `SearchField`).
 * The count is visible text; the caller announces it politely (T08-018).
 */
import type { JSX } from 'react';
import { Button, Input, SearchField } from 'react-aria-components';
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
      <Input className={cx(styles['input'])} placeholder={t('logs.filter')} spellCheck={false} />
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
      {/* A tab stop (react-aria leaves it out of the order): every control is keyboard-operable
          (IA-015). Pressing it returns focus to the input. */}
      <Button
        className={cx(styles['clear'])}
        aria-label={t('logs.filter.clear')}
        excludeFromTabOrder={false}
      >
        <Icon name="x" />
      </Button>
    </SearchField>
  );
}
