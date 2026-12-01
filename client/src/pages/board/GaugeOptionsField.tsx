/**
 * The gauge's and the bullet's options in the panel editor (T22 §4.8.3; #431), in the side column
 * as the stat's: Query type (Range or Instant), Reducer, Layout, Baseline, Min and Max (number
 * fields with the T22 §6.1 errors and the preview's auto scale as placeholder), then Bands (gauge),
 * or Target (a number field with the panel's unit as suffix and the error inline) and Orientation
 * (bullet). Each writes its own key of `vis.options` and shows the T22 §4.8.2 default when the key
 * is absent; choosing the default removes the key, and an empty field removes its number.
 */
import type { JSX } from 'react';
import type { VisOptions } from '../../api/types';
import { bulletOptions, gaugeOptions, OPTION_VALUES, type OptionKey } from '../../boards/options';
import type { ValueRange } from '../../engine/api';
import type { MessageId } from '../../i18n/messages.en-GB';
import { t } from '../../i18n/t';
import { Checkbox } from '../../kit/Checkbox';
import { cx } from '../../kit/cx';
import { SegmentedControl } from '../../kit/SegmentedControl';
import { Select } from '../../kit/Select';
import { BoundField, FieldError, withKey } from './BarchartOptionsField';
import styles from './Board.module.css';

type Offset = NonNullable<VisOptions['baselineOffset']>;
const NO_OFFSET = 'none';

/** The default of each key the fields write: choosing it removes the key (T22 §4.8.2). */
const DEFAULTS: Partial<Record<OptionKey, string | boolean>> = {
  queryType: 'range',
  reducer: 'last',
  layout: 'single',
  orientation: 'horizontal',
  bands: true,
};

export interface GaugeOptionsFieldProps {
  readonly options: VisOptions | undefined;
  /** The validator's error under `…/vis/options/<key>`, or null. */
  readonly errorAt: (key: OptionKey) => string | null;
  readonly readOnly: boolean;
  /** The preview's resolved scale: Min's and Max's placeholders; null before a preview. */
  readonly scale: ValueRange | null;
  /** The panel unit's suffix for Target's label (`Target (%)`); null for none. */
  readonly unitSuffix: string | null;
  readonly onChange: (o: VisOptions | undefined) => void;
}

/** The fields both kinds share: Query type, Reducer, Layout, Baseline, Min and Max. */
function Shared(
  p: GaugeOptionsFieldProps & {
    readonly o: ReturnType<typeof gaugeOptions> | ReturnType<typeof bulletOptions>;
    readonly set: <K extends OptionKey>(key: K, v: VisOptions[K] | undefined) => void;
  },
): JSX.Element {
  const { o, set } = p;
  const option = <V extends string>(prefix: string, id: V) => ({
    id,
    label: t(`${prefix}.${id}` as MessageId),
  });
  const instant = o.queryType === 'instant';
  const place = (v: number | undefined) =>
    v === undefined ? {} : { placeholder: String(Number(v.toPrecision(6))) };
  return (
    <>
      <div className={cx(styles['optionsWide'])}>
        <SegmentedControl
          label={t('editor.stat.queryType')}
          options={OPTION_VALUES.queryType.map((id) => option('editor.stat.queryType', id))}
          value={o.queryType}
          onChange={(v) => {
            set('queryType', v);
          }}
          isDisabled={p.readOnly}
        />
        <FieldError error={p.errorAt('queryType')} />
      </div>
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
      <div>
        <SegmentedControl
          label={t('editor.stat.layout')}
          options={OPTION_VALUES.layout.map((id) => option('editor.stat.layout', id))}
          value={o.layout}
          onChange={(v) => {
            set('layout', v);
          }}
          isDisabled={p.readOnly}
        />
        <FieldError error={p.errorAt('layout')} />
      </div>
      <Select<Offset | typeof NO_OFFSET>
        label={t('editor.options.baselineOffset')}
        value={o.baselineOffset ?? NO_OFFSET}
        options={[
          { id: NO_OFFSET, label: t('editor.options.baselineOffset.none') },
          ...OPTION_VALUES.baselineOffset.map((id) => option('editor.options.baselineOffset', id)),
        ]}
        onChange={(v) => {
          set('baselineOffset', v === NO_OFFSET ? undefined : v);
        }}
        error={p.errorAt('baselineOffset')}
        isDisabled={p.readOnly}
      />
      <BoundField
        name="min"
        value={o.min}
        error={p.errorAt('min')}
        readOnly={p.readOnly}
        {...place(p.scale?.min)}
        onWrite={(v) => {
          set('min', v);
        }}
      />
      <BoundField
        name="max"
        value={o.max}
        error={p.errorAt('max')}
        readOnly={p.readOnly}
        {...place(p.scale?.max)}
        onWrite={(v) => {
          set('max', v);
        }}
      />
    </>
  );
}

/** `set` for `p`: the value, or the key removed at its default. */
function setter(p: GaugeOptionsFieldProps) {
  return <K extends OptionKey>(key: K, v: VisOptions[K] | undefined): void => {
    const value = v === undefined || DEFAULTS[key] === v ? undefined : v;
    p.onChange(withKey(p.options, key, value));
  };
}

export function GaugeOptionsField(p: GaugeOptionsFieldProps): JSX.Element {
  const o = gaugeOptions(p.options);
  const set = setter(p);
  return (
    <fieldset className={cx(styles['options'])} data-gauge-options="">
      <Shared {...p} o={o} set={set} />
      <div>
        <Checkbox
          isSelected={o.bands}
          isDisabled={p.readOnly}
          onChange={(on) => {
            set('bands', on);
          }}
        >
          {t('editor.options.bands')}
        </Checkbox>
        <FieldError error={p.errorAt('bands')} />
      </div>
    </fieldset>
  );
}

export function BulletOptionsField(p: GaugeOptionsFieldProps): JSX.Element {
  const o = bulletOptions(p.options);
  const set = setter(p);
  const option = <V extends string>(id: V) => ({
    id,
    label: t(`editor.options.orientation.${id}` as MessageId),
  });
  return (
    <fieldset className={cx(styles['options'])} data-bullet-options="">
      <Shared {...p} o={o} set={set} />
      <BoundField
        name="target"
        label={
          p.unitSuffix === null
            ? t('editor.options.target')
            : t('editor.options.targetUnit', { unit: p.unitSuffix })
        }
        value={o.target ?? undefined}
        error={p.errorAt('target')}
        readOnly={p.readOnly}
        onWrite={(v) => {
          set('target', v);
        }}
      />
      <div>
        <SegmentedControl
          label={t('editor.options.orientation')}
          options={OPTION_VALUES.orientation.map(option)}
          value={o.orientation}
          onChange={(v) => {
            set('orientation', v);
          }}
          isDisabled={p.readOnly}
        />
        <FieldError error={p.errorAt('orientation')} />
      </div>
    </fieldset>
  );
}
