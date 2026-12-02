/**
 * The Query type of a bar chart, pie, bar gauge or histogram (T22-020, board spec v29; #551): Range
 * (the default, no key) or Instant (one instant query per ref at the window's end), with a hint for
 * the chosen type. Instant is PromQL's: on a LogQL panel the Instant option is disabled and the hint
 * says why; Range stays selectable, so a saved instant can be cleared.
 */
import type { JSX } from 'react';
import { OPTION_VALUES } from '../../boards/options';
import { t } from '../../i18n/t';
import { cx } from '../../kit/cx';
import { SegmentedControl } from '../../kit/SegmentedControl';
import styles from './Board.module.css';

export interface QueryTypeFieldProps {
  /** The stored query type; absent = range. */
  readonly value: 'range' | 'instant' | undefined;
  /** Which hint pair: a reducing kind's, or the histogram's. */
  readonly hint: 'reduced' | 'histogram';
  /** `errorAt('queryType')`. */
  readonly error: string | null;
  readonly readOnly: boolean;
  /** The panel's primary language. */
  readonly lang: 'promql' | 'logql';
  /** Range → undefined (the key removed). */
  readonly onChange: (v: 'instant' | undefined) => void;
}

export function QueryTypeField(p: QueryTypeFieldProps): JSX.Element {
  const value = p.value ?? 'range';
  const logql = p.lang === 'logql';
  return (
    <div className={cx(styles['optionsWide'])} data-query-type-field="">
      <SegmentedControl
        label={t('editor.stat.queryType')}
        options={OPTION_VALUES.queryType.map((id) => ({
          id,
          label: t(`editor.stat.queryType.${id}`),
          ...(logql && id === 'instant' ? { isDisabled: true } : {}),
        }))}
        value={value}
        onChange={(v) => {
          p.onChange(v === 'instant' ? 'instant' : undefined);
        }}
        isDisabled={p.readOnly}
      />
      <p className={cx(styles['unitHint'])}>
        {logql ? t('editor.queryType.hint.logql') : t(`editor.${p.hint}.queryType.hint.${value}`)}
      </p>
      {p.error !== null && <p className={cx(styles['optionsError'])}>{p.error}</p>}
    </div>
  );
}
