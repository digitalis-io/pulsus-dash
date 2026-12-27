/**
 * The panel editor's stat options (#292, #174; T22 §6.1): Query type, Range (a range query reduced
 * to the value, with its sparkline; the default) or Instant (one instant query at the end of the
 * time range, no sparkline); then Reducer, Layout, Colour, Text, Graph, Orientation, Baseline, Min
 * and Max. Each writes its own key of `vis.options` and shows the T22 default when the key is
 * absent; choosing the default removes the key, and the `options` member when nothing else is
 * left. A grid layout has no value-only text (T22-004): choosing Grid drops `textMode: 'value'`,
 * and the Text field offers Value only for a single layout. `errorAt(key)` shows the validator's
 * message under its field.
 */
import type { JSX } from 'react';
import type { DataPanelSpec, VisOptions } from '../../api/types';
import { OPTION_VALUES, statOptions, type OptionKey } from '../../boards/options';
import type { MessageId } from '../../i18n/messages.en-GB';
import { t } from '../../i18n/t';
import { cx } from '../../kit/cx';
import { SegmentedControl } from '../../kit/SegmentedControl';
import { Select } from '../../kit/Select';
import { BoundField, FieldError, withKey } from './BarchartOptionsField';
import styles from './Board.module.css';

type Vis = DataPanelSpec['vis'];
type QueryType = NonNullable<VisOptions['queryType']>;
type Offset = NonNullable<VisOptions['baselineOffset']>;
const NO_OFFSET = 'none';

/** The default of each key this field writes: choosing it removes the key. */
const DEFAULTS: Partial<Record<OptionKey, string>> = {
  queryType: 'range',
  reducer: 'last',
  layout: 'single',
  colourMode: 'background',
  textMode: 'auto',
  graphMode: 'sparkline',
  orientation: 'auto',
};

/** `vis` with `options` (the member removed when undefined). */
function withOptions(vis: Vis, options: VisOptions | undefined): Vis {
  const rest: Vis = { ...vis };
  delete rest.options;
  return options === undefined ? rest : { ...rest, options };
}

export function StatOptionsField({
  vis,
  errorAt,
  readOnly,
  onVis,
}: {
  readonly vis: Vis;
  /** The error under `…/vis/options/<key>`, or null. */
  readonly errorAt: (key: string) => string | null;
  readonly readOnly: boolean;
  readonly onVis: (next: Vis) => void;
}): JSX.Element {
  const o = statOptions(vis.options);
  const set = <K extends OptionKey>(key: K, v: VisOptions[K] | undefined): void => {
    const value = v === undefined || DEFAULTS[key] === v ? undefined : v;
    let next = withKey(vis.options, key, value);
    // T22-004: a grid has no value-only text.
    if (key === 'layout' && v === 'grid' && next?.textMode === 'value') {
      next = withKey(next, 'textMode', undefined);
    }
    onVis(withOptions(vis, next));
  };
  const option = <V extends string>(prefix: string, id: V) => ({
    id,
    label: t(`${prefix}.${id}` as MessageId),
  });
  const error = errorAt('queryType');
  const instant = o.queryType === 'instant';
  const grid = o.layout === 'grid';
  const texts = OPTION_VALUES.textMode.filter((m) => !grid || m !== 'value');
  return (
    <fieldset className={cx(styles['options'])} data-stat-options="">
      <div className={cx(styles['optionsWide'])}>
        <SegmentedControl<QueryType>
          label={t('editor.stat.queryType')}
          options={[
            { id: 'range', label: t('editor.stat.queryType.range') },
            { id: 'instant', label: t('editor.stat.queryType.instant') },
          ]}
          value={o.queryType}
          onChange={(next) => {
            set('queryType', next);
          }}
          isDisabled={readOnly}
        />
        <p className={cx(styles['unitHint'])}>
          {t(instant ? 'editor.stat.queryType.hint.instant' : 'editor.stat.queryType.hint.range')}
        </p>
        {error !== null && <p className={cx(styles['optionsError'])}>{error}</p>}
      </div>
      <Select
        label={t('editor.options.reducer')}
        value={o.reducer}
        options={OPTION_VALUES.reducer.map((id) => option('editor.options.reducer', id))}
        onChange={(v) => {
          set('reducer', v);
        }}
        error={errorAt('reducer')}
        isDisabled={readOnly || instant}
      />
      <div>
        <SegmentedControl
          label={t('editor.stat.layout')}
          options={OPTION_VALUES.layout.map((id) => option('editor.stat.layout', id))}
          value={o.layout}
          onChange={(v) => {
            set('layout', v);
          }}
          isDisabled={readOnly}
        />
        <FieldError error={errorAt('layout')} />
      </div>
      <div className={cx(styles['optionsWide'])}>
        <SegmentedControl
          label={t('editor.stat.colourMode')}
          options={OPTION_VALUES.colourMode.map((id) => option('editor.stat.colourMode', id))}
          value={o.colourMode}
          onChange={(v) => {
            set('colourMode', v);
          }}
          isDisabled={readOnly}
        />
        <FieldError error={errorAt('colourMode')} />
      </div>
      <div>
        <Select
          label={t('editor.stat.textMode')}
          value={grid && o.textMode === 'value' ? 'auto' : o.textMode}
          options={texts.map((id) => option('editor.stat.textMode', id))}
          onChange={(v) => {
            set('textMode', v);
          }}
          error={errorAt('textMode')}
          isDisabled={readOnly}
        />
        {grid && <p className={cx(styles['unitHint'])}>{t('editor.stat.textMode.hint.grid')}</p>}
      </div>
      <div>
        <SegmentedControl
          label={t('editor.stat.graphMode')}
          options={OPTION_VALUES.graphMode.map((id) => option('editor.stat.graphMode', id))}
          value={instant ? 'none' : o.graphMode}
          onChange={(v) => {
            set('graphMode', v);
          }}
          isDisabled={readOnly || instant}
        />
        {instant && (
          <p className={cx(styles['unitHint'])}>{t('editor.stat.graphMode.hint.instant')}</p>
        )}
        <FieldError error={errorAt('graphMode')} />
      </div>
      <div className={cx(styles['optionsWide'])}>
        <SegmentedControl
          label={t('editor.options.orientation')}
          options={OPTION_VALUES.statOrientation.map((id) =>
            option('editor.options.orientation', id),
          )}
          value={o.orientation}
          onChange={(v) => {
            set('orientation', v);
          }}
          isDisabled={readOnly}
        />
        <FieldError error={errorAt('orientation')} />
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
        error={errorAt('baselineOffset')}
        isDisabled={readOnly}
      />
      <BoundField
        name="min"
        value={o.min}
        error={errorAt('min')}
        readOnly={readOnly}
        onWrite={(v) => {
          set('min', v);
        }}
      />
      <BoundField
        name="max"
        value={o.max}
        error={errorAt('max')}
        readOnly={readOnly}
        onWrite={(v) => {
          set('max', v);
        }}
      />
    </fieldset>
  );
}
