/**
 * The bar gauge's options in the panel editor (T22 §4.7.9; #415): the Query type (board spec v29,
 * #551), `Mode` (Basic, Gradient, LCD),
 * `Orientation`, `Sort` (with `Worst first`), `Min` and `Max` (the T22 §6.1 errors) and `Track`,
 * each writing its own key of `vis.options` and showing the T22 §4.7.8 default when the key is
 * absent; a field set back to its empty state removes its key. The panel editor mounts it for a
 * bar gauge, as `BarchartOptionsField` for a bar chart.
 */
import type { JSX } from 'react';
import type { VisOptions } from '../../api/types';
import { bargaugeOptions, OPTION_VALUES, type OptionKey } from '../../boards/options';
import type { MessageId } from '../../i18n/messages.en-GB';
import { t } from '../../i18n/t';
import { Checkbox } from '../../kit/Checkbox';
import { cx } from '../../kit/cx';
import { SegmentedControl } from '../../kit/SegmentedControl';
import { Select } from '../../kit/Select';
import { BoundField, FieldError, withKey } from './BarchartOptionsField';
import styles from './Board.module.css';
import { QueryTypeField } from './QueryTypeField';

export interface BargaugeOptionsFieldProps {
  readonly options: VisOptions | undefined;
  readonly errorAt: (key: OptionKey) => string | null;
  readonly readOnly: boolean;
  readonly onChange: (o: VisOptions | undefined) => void;
  /** The panel's primary language: Instant is PromQL's (#551); absent = PromQL. */
  readonly lang?: 'promql' | 'logql';
}

export function BargaugeOptionsField(p: BargaugeOptionsFieldProps): JSX.Element {
  const b = bargaugeOptions(p.options);
  const set = <K extends OptionKey>(key: K, v: VisOptions[K] | undefined): void => {
    p.onChange(withKey(p.options, key, v));
  };
  const option = <V extends string>(group: string, id: V) => ({
    id,
    label: t(`editor.options.${group}.${id}` as MessageId),
  });
  return (
    <fieldset className={cx(styles['options'])} data-bargauge-options="">
      <QueryTypeField
        value={p.options?.queryType}
        hint="reduced"
        error={p.errorAt('queryType')}
        readOnly={p.readOnly}
        lang={p.lang ?? 'promql'}
        onChange={(v) => {
          set('queryType', v);
        }}
      />
      <div>
        <SegmentedControl
          label={t('editor.options.mode')}
          options={OPTION_VALUES.bargaugeMode.map((id) => option('mode', id))}
          value={b.mode}
          onChange={(v) => {
            set('mode', v);
          }}
          isDisabled={p.readOnly}
        />
        <FieldError error={p.errorAt('mode')} />
      </div>
      <div>
        <SegmentedControl
          label={t('editor.options.orientation')}
          options={OPTION_VALUES.orientation.map((id) => option('orientation', id))}
          value={b.orientation}
          onChange={(v) => {
            set('orientation', v);
          }}
          isDisabled={p.readOnly}
        />
        <FieldError error={p.errorAt('orientation')} />
      </div>
      <Select
        label={t('editor.options.sort')}
        value={b.sort}
        options={OPTION_VALUES.bargaugeSort.map((id) => option('sort', id))}
        onChange={(v) => {
          set('sort', v);
        }}
        error={p.errorAt('sort')}
        isDisabled={p.readOnly}
      />
      <BoundField
        name="min"
        value={b.min}
        error={p.errorAt('min')}
        readOnly={p.readOnly}
        onWrite={(v) => {
          set('min', v);
        }}
      />
      <BoundField
        name="max"
        value={b.max}
        error={p.errorAt('max')}
        readOnly={p.readOnly}
        onWrite={(v) => {
          set('max', v);
        }}
      />
      <div>
        <Checkbox
          isSelected={b.track}
          isDisabled={p.readOnly}
          onChange={(on) => {
            set('track', on);
          }}
        >
          {t('editor.options.track')}
        </Checkbox>
        <FieldError error={p.errorAt('track')} />
      </div>
    </fieldset>
  );
}
