/**
 * The histogram's options in the panel editor (T21 §5, board spec v21; #208): the Query type (board
 * spec v29, #551: Range pools every sample, Instant bins one value per series), bins (Auto, Count or
 * Width) with the bin count or width they need, the value axis (Linear or Log), the group label,
 * stacked or overlaid groups, and the cumulative curve. Each control writes its own key of
 * `vis.options` and shows the default when the key is absent; a change that would leave an invalid
 * combination drops the key it invalidates (a count without Count bins, a width without Width bins
 * or on a log axis). `errorAt(key)` (the spec validator's message) shows under its field.
 */
import { useState, type JSX } from 'react';
import type { VisOptions } from '../../api/types';
import { HIST_BINS, histogramOptions, OPTION_VALUES, type OptionKey } from '../../boards/options';
import type { MessageId } from '../../i18n/messages.en-GB';
import { t } from '../../i18n/t';
import { cx } from '../../kit/cx';
import { SegmentedControl } from '../../kit/SegmentedControl';
import { TextField } from '../../kit/TextField';
import styles from './Board.module.css';
import { QueryTypeField } from './QueryTypeField';

export interface HistogramOptionsFieldProps {
  readonly options: VisOptions | undefined;
  readonly errorAt: (key: OptionKey) => string | null;
  readonly readOnly: boolean;
  readonly onChange: (o: VisOptions | undefined) => void;
  /** The panel's primary language: Instant is PromQL's (#551); absent = PromQL. */
  readonly lang?: 'promql' | 'logql';
}

/** Keys to set, or to remove (undefined). */
type Patch = { readonly [K in OptionKey]?: VisOptions[K] | undefined };

/** `o` with each key of `patch` set, or removed for undefined; undefined when no key is left. */
function patched(o: VisOptions | undefined, patch: Patch): VisOptions | undefined {
  const drop = new Set(Object.keys(patch));
  const kept = Object.entries(o ?? {}).filter(([k]) => !drop.has(k));
  const set = Object.entries(patch).filter(([, v]) => v !== undefined);
  const next: VisOptions = Object.fromEntries([...kept, ...set]);
  return Object.keys(next).length === 0 ? undefined : next;
}

function FieldError({ error }: { readonly error: string | null }): JSX.Element | null {
  return error === null ? null : <p className={cx(styles['optionsError'])}>{error}</p>;
}

/** A number field: '' removes the key, a finite number writes it, anything else says so. */
function NumberField(p: {
  readonly label: string;
  readonly value: number | null;
  readonly error: string | null;
  readonly readOnly: boolean;
  readonly onWrite: (v: number | undefined) => void;
}): JSX.Element {
  const [text, setText] = useState(p.value === null ? '' : String(p.value));
  const trimmed = text.trim();
  const bad = trimmed !== '' && !Number.isFinite(Number(trimmed));
  return (
    <TextField
      label={p.label}
      value={text}
      isReadOnly={p.readOnly}
      inputMode="decimal"
      error={bad ? t('editor.options.number') : p.error}
      onChange={(s) => {
        setText(s);
        const v = s.trim();
        if (v === '') p.onWrite(undefined);
        else if (Number.isFinite(Number(v))) p.onWrite(Number(v));
      }}
    />
  );
}

export function HistogramOptionsField(p: HistogramOptionsFieldProps): JSX.Element {
  const h = histogramOptions(p.options);
  const set = (patch: Patch): void => {
    p.onChange(patched(p.options, patch));
  };
  const [label, setLabel] = useState(h.groupBy ?? '');
  const option = <V extends string>(group: string, id: V) => ({
    id,
    label: t(`editor.options.${group}.${id}` as MessageId),
  });
  return (
    <fieldset className={cx(styles['options'])} data-histogram-options="">
      <QueryTypeField
        value={p.options?.queryType}
        hint="histogram"
        error={p.errorAt('queryType')}
        readOnly={p.readOnly}
        lang={p.lang ?? 'promql'}
        onChange={(v) => {
          set({ queryType: v });
        }}
      />
      <div>
        <SegmentedControl
          label={t('editor.options.binMode')}
          options={OPTION_VALUES.binMode.map((id) => option('binMode', id))}
          value={h.binMode}
          onChange={(v) => {
            set({
              binMode: v === 'auto' ? undefined : v,
              binCount: v === 'count' ? (p.options?.binCount ?? HIST_BINS.defaultCount) : undefined,
              binWidth: v === 'width' ? p.options?.binWidth : undefined,
              ...(v === 'width' ? { scale: undefined } : {}),
            });
          }}
          isDisabled={p.readOnly}
        />
        <FieldError error={p.errorAt('binMode')} />
      </div>
      {h.binMode === 'count' && (
        <NumberField
          label={t('editor.options.binCount')}
          value={h.binCount}
          error={p.errorAt('binCount')}
          readOnly={p.readOnly}
          onWrite={(v) => {
            set({ binCount: v });
          }}
        />
      )}
      {h.binMode === 'width' && (
        <NumberField
          label={t('editor.options.binWidth')}
          value={h.binWidth}
          error={p.errorAt('binWidth')}
          readOnly={p.readOnly}
          onWrite={(v) => {
            set({ binWidth: v });
          }}
        />
      )}
      <div>
        <SegmentedControl
          label={t('editor.options.scale')}
          options={OPTION_VALUES.scale.map((id) => option('scale', id))}
          value={h.scale}
          onChange={(v) => {
            // A width is in value units: a log axis takes Auto bins instead (T21 §5).
            const leaveWidth = v === 'log' && h.binMode === 'width';
            set({
              scale: v === 'linear' ? undefined : v,
              ...(leaveWidth ? { binMode: undefined, binWidth: undefined } : {}),
            });
          }}
          isDisabled={p.readOnly}
        />
        <FieldError error={p.errorAt('scale')} />
      </div>
      <TextField
        label={t('editor.options.groupBy')}
        placeholder={t('editor.options.groupBy.none')}
        value={label}
        isReadOnly={p.readOnly}
        mono
        error={p.errorAt('groupBy')}
        onChange={(s) => {
          setLabel(s);
          const v = s.trim();
          set({ groupBy: v === '' ? undefined : v });
        }}
      />
      <div>
        <SegmentedControl
          label={t('editor.options.groupMode')}
          options={OPTION_VALUES.groupMode.map((id) => option('groupMode', id))}
          value={h.groupMode}
          onChange={(v) => {
            set({ groupMode: v === 'stack' ? undefined : v });
          }}
          isDisabled={p.readOnly}
        />
        <FieldError error={p.errorAt('groupMode')} />
      </div>
      <div>
        <SegmentedControl
          label={t('editor.options.cumulative')}
          options={OPTION_VALUES.cumulative.map((id) => option('cumulative', id))}
          value={h.cumulative}
          onChange={(v) => {
            set({ cumulative: v === 'none' ? undefined : v });
          }}
          isDisabled={p.readOnly}
        />
        <FieldError error={p.errorAt('cumulative')} />
      </div>
    </fieldset>
  );
}
