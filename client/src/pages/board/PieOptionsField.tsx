/**
 * The pie's options in the panel editor (T22 §6.1, #175): Reducer, Category label, Sort, Style
 * (four previews), Donut, Labels (Percent, Value, Name, None) and Parts of a whole, after the Query type (board spec v29,
 * #551; Instant disables the reducer, unused). Each writes its own key of
 * `vis.options` and shows the default when absent; the default removes its key. A pie with more
 * than 6 parts, a negative part or a zero total is drawn as bars, with the notice (T22-009); the
 * hint says so.
 */
import { useState, type JSX } from 'react';
import type { VisOptions } from '../../api/types';
import { OPTION_VALUES, type OptionKey } from '../../boards/options';
import type { MessageId } from '../../i18n/messages.en-GB';
import { t } from '../../i18n/t';
import { Checkbox } from '../../kit/Checkbox';
import { cx } from '../../kit/cx';
import { SegmentedControl } from '../../kit/SegmentedControl';
import { Select } from '../../kit/Select';
import { TextField } from '../../kit/TextField';
import { pieOptions } from '../../vis/pie';
import { FieldError, withKey } from './BarchartOptionsField';
import styles from './Board.module.css';
import { PieStylePicker } from './PieStylePicker';
import { QueryTypeField } from './QueryTypeField';

export interface PieOptionsFieldProps {
  readonly options: VisOptions | undefined;
  readonly errorAt: (key: OptionKey) => string | null;
  readonly readOnly: boolean;
  readonly onChange: (o: VisOptions | undefined) => void;
  /** The panel's primary language: Instant is PromQL's (#551); absent = PromQL. */
  readonly lang?: 'promql' | 'logql';
}

/** Each key's default: choosing it removes the key. */
const DEFAULTS: Partial<Record<OptionKey, unknown>> = {
  reducer: 'last',
  sort: 'valueDesc',
  donut: true,
  pieStyle: 'dial',
  labels: 'percent',
  parts: false,
};

export function PieOptionsField(p: PieOptionsFieldProps): JSX.Element {
  const o = pieOptions(p.options);
  // An instant run takes each series' one sample: the reducer is kept but unused (#551). A saved
  // instant on LogQL runs over the range with the reducer, so it stays editable there.
  const instant = p.options?.queryType === 'instant' && (p.lang ?? 'promql') !== 'logql';
  const set = <K extends OptionKey>(key: K, v: VisOptions[K] | undefined): void => {
    p.onChange(withKey(p.options, key, v === DEFAULTS[key] ? undefined : v));
  };
  const [label, setLabel] = useState(o.categoryBy);
  const [seenLabel, setSeenLabel] = useState(o.categoryBy);
  if (seenLabel !== o.categoryBy) {
    setSeenLabel(o.categoryBy);
    if (label.trim() !== o.categoryBy) setLabel(o.categoryBy);
  }
  const option = <V extends string>(prefix: string, id: V) => ({
    id,
    label: t(`${prefix}.${id}` as MessageId),
  });
  return (
    <fieldset className={cx(styles['options'])} data-pie-options="">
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
      <Select
        label={t('editor.options.reducer')}
        value={o.reducer}
        options={OPTION_VALUES.reducer.map((id) => option('editor.options.reducer', id))}
        onChange={(v) => {
          set('reducer', v);
        }}
        error={p.errorAt('reducer')}
        isDisabled={p.readOnly || instant}
      />
      <TextField
        label={t('editor.options.categoryBy')}
        placeholder={t('editor.options.categoryBy.auto')}
        value={label}
        isReadOnly={p.readOnly}
        mono
        error={p.errorAt('categoryBy')}
        onChange={(s) => {
          setLabel(s);
          const v = s.trim();
          setSeenLabel(v);
          set('categoryBy', v === '' ? undefined : v);
        }}
      />
      <Select
        label={t('editor.options.sort')}
        value={o.sort}
        options={OPTION_VALUES.sort.map((id) => option('editor.options.sort', id))}
        onChange={(v) => {
          set('sort', v);
        }}
        error={p.errorAt('sort')}
        isDisabled={p.readOnly}
      />
      <div className={cx(styles['optionsWide'])}>
        <PieStylePicker
          value={o.style}
          donut={o.donut}
          readOnly={p.readOnly}
          onChange={(v) => {
            set('pieStyle', v);
          }}
        />
        <FieldError error={p.errorAt('pieStyle')} />
      </div>
      <div className={cx(styles['optionsWide'])}>
        <SegmentedControl
          label={t('editor.pie.labels')}
          options={OPTION_VALUES.labels.map((id) => option('editor.pie.labels', id))}
          value={o.labels}
          onChange={(v) => {
            set('labels', v);
          }}
          isDisabled={p.readOnly}
        />
        <FieldError error={p.errorAt('labels')} />
      </div>
      <div>
        <Checkbox
          isSelected={o.donut}
          isDisabled={p.readOnly}
          onChange={(on) => {
            set('donut', on);
          }}
        >
          {t('editor.pie.donut')}
        </Checkbox>
        <FieldError error={p.errorAt('donut')} />
      </div>
      <div>
        <Checkbox
          isSelected={o.parts}
          isDisabled={p.readOnly}
          onChange={(on) => {
            set('parts', on);
          }}
        >
          {t('editor.pie.parts')}
        </Checkbox>
        <FieldError error={p.errorAt('parts')} />
      </div>
      <p className={cx(styles['unitHint'], styles['optionsWide'])}>{t('editor.pie.hint')}</p>
    </fieldset>
  );
}
