/**
 * The state timeline's options in the panel editor (T21 §5, T21-011; #170): the value mappings
 * (match a value, a range from below to, or no data; a text; a state or series colour; first match
 * wins), Show values, Row height and Rows per page. Each writes its key of `vis.options`, and a key
 * back at its default is removed. A no-data mapping is always Unknown: its colour is not offered.
 * The mappings live in `vis/valueMappings.ts`, the one module #158's field configuration folds in.
 */
import { useState, type JSX } from 'react';
import type { DataPanelSpec, VisOptions } from '../../api/types';
import type { MappedColour, ValueMapping } from '../../engine/api';
import type { MessageId } from '../../i18n/messages.en-GB';
import { t } from '../../i18n/t';
import { Button } from '../../kit/Button';
import { cx } from '../../kit/cx';
import { IconButton } from '../../kit/IconButton';
import { SegmentedControl } from '../../kit/SegmentedControl';
import { Select } from '../../kit/Select';
import { TextField } from '../../kit/TextField';
import {
  HEALTH_STATES,
  MAX_MAPPINGS,
  NO_DATA_COLOUR,
  SERIES_COLOURS,
  SHOW_VALUES,
  STATE_DEFAULTS,
  stateOptions,
  storedMapping,
} from '../../vis/valueMappings';
import styles from './Board.module.css';

type Vis = DataPanelSpec['vis'];
type Key = 'mappings' | 'showValues' | 'rowHeight' | 'perPage';

/** `vis` with `key` set to `v`, or removed for undefined (then `options` when it is left empty). */
function withKey(vis: Vis, key: Key, v: unknown): Vis {
  const { options, ...rest } = vis;
  const kept = Object.entries(options ?? {}).filter(([k]) => k !== key);
  const next = Object.fromEntries(v === undefined ? kept : [...kept, [key, v]]) as VisOptions;
  return Object.keys(next).length === 0 ? rest : { ...rest, options: next };
}

/** A colour's id in the Select: `state:<s>` or `series:<i>`. */
const colourId = (c: MappedColour): string =>
  c.role === 'state' ? `state:${c.state}` : `series:${String(c.index)}`;

function colourOf(id: string): MappedColour {
  const [role, v] = id.split(':');
  if (role === 'series') return { role: 'series', index: Number(v) };
  const s = HEALTH_STATES.find((x) => x === v) ?? 'ok';
  return { role: 'state', state: s };
}

const COLOURS = [
  ...HEALTH_STATES.filter((s) => s !== 'unknown').map((s) => ({
    id: `state:${s}`,
    label: t(`state.${s}` as MessageId),
    group: t('editor.state.colour.states'),
  })),
  { id: 'state:unknown', label: t('state.unknown'), group: t('editor.state.colour.states') },
  ...Array.from({ length: SERIES_COLOURS }, (_, i) => ({
    id: `series:${String(i)}`,
    label: t('editor.state.colour.series', { n: i + 1 }),
    group: t('editor.state.colour.categories'),
  })),
];

/** A number field: '' leaves the stored value, a finite number writes it, anything else says so. */
function NumberField(p: {
  readonly label: string;
  readonly value: number | undefined;
  readonly error: string | null;
  readonly readOnly: boolean;
  readonly onWrite: (v: number | undefined) => void;
}): JSX.Element {
  const shown = p.value === undefined || Number.isNaN(p.value) ? '' : String(p.value);
  const [text, setText] = useState(shown);
  const [seen, setSeen] = useState(p.value);
  if (seen !== p.value) {
    setSeen(p.value);
    if (Number(text) !== p.value || text.trim() === '') setText(shown);
  }
  const v = text.trim();
  const bad = v !== '' && !Number.isFinite(Number(v));
  return (
    <TextField
      label={p.label}
      value={text}
      isReadOnly={p.readOnly}
      inputMode="decimal"
      mono
      error={bad ? t('editor.options.number') : p.error}
      onChange={(s) => {
        setText(s);
        const x = s.trim();
        if (x === '') p.onWrite(undefined);
        else if (Number.isFinite(Number(x))) p.onWrite(Number(x));
      }}
    />
  );
}

function MappingRow(p: {
  readonly m: ValueMapping;
  readonly i: number;
  readonly error: (member: string) => string | null;
  readonly readOnly: boolean;
  readonly onChange: (m: ValueMapping) => void;
  readonly onRemove: () => void;
}): JSX.Element {
  const { m, i } = p;
  const x = m.match;
  const kinds = [
    { id: 'value' as const, label: t('editor.state.match.value') },
    { id: 'range' as const, label: t('editor.state.match.range') },
    { id: 'nan' as const, label: t('editor.state.match.nan') },
  ];
  return (
    <li className={cx(styles['mappingRow'])} data-mapping={i}>
      <Select<'value' | 'range' | 'nan'>
        label={t('editor.state.match')}
        value={x.kind}
        options={kinds}
        isDisabled={p.readOnly}
        onChange={(k) => {
          const match =
            k === 'value'
              ? { kind: k, value: x.kind === 'range' ? x.from : 0 }
              : k === 'range'
                ? {
                    kind: k,
                    from: x.kind === 'value' ? x.value : 0,
                    to: (x.kind === 'value' ? x.value : 0) + 1,
                  }
                : { kind: k };
          p.onChange({ ...m, match, colour: k === 'nan' ? NO_DATA_COLOUR : m.colour });
        }}
        error={p.error('match')}
      />
      {x.kind === 'value' && (
        <NumberField
          label={t('editor.state.value')}
          value={x.value}
          error={null}
          readOnly={p.readOnly}
          onWrite={(v) => {
            p.onChange({ ...m, match: { kind: 'value', value: v ?? NaN } });
          }}
        />
      )}
      {x.kind === 'range' && (
        <span className={cx(styles['mappingRange'])}>
          <NumberField
            label={t('editor.state.from')}
            value={x.from}
            error={null}
            readOnly={p.readOnly}
            onWrite={(v) => {
              p.onChange({ ...m, match: { ...x, from: v ?? NaN } });
            }}
          />
          <NumberField
            label={t('editor.state.to')}
            value={x.to}
            error={null}
            readOnly={p.readOnly}
            onWrite={(v) => {
              p.onChange({ ...m, match: { ...x, to: v ?? NaN } });
            }}
          />
        </span>
      )}
      {x.kind === 'nan' && (
        <span className={cx(styles['unitHint'])}>{t('editor.state.nanHint')}</span>
      )}
      <TextField
        label={t('editor.state.text')}
        value={m.text}
        isReadOnly={p.readOnly}
        error={p.error('text')}
        onChange={(text) => {
          p.onChange({ ...m, text });
        }}
      />
      <Select
        label={t('editor.state.colour')}
        value={colourId(m.colour)}
        options={x.kind === 'nan' ? COLOURS.filter((c) => c.id === 'state:unknown') : COLOURS}
        isDisabled={p.readOnly || x.kind === 'nan'}
        error={p.error('colour')}
        onChange={(id) => {
          p.onChange({ ...m, colour: colourOf(id) });
        }}
      />
      <IconButton
        icon="x"
        aria-label={t('editor.state.remove', { n: i + 1 })}
        isDisabled={p.readOnly}
        onPress={p.onRemove}
      />
    </li>
  );
}

export function StateOptionsField(p: {
  readonly vis: Vis;
  /** The error under `…/vis/options/<suffix>`, or null. */
  readonly errorAt: (suffix: string) => string | null;
  readonly readOnly: boolean;
  readonly onVis: (next: Vis) => void;
}): JSX.Element {
  const o = stateOptions(p.vis.options);
  const setMappings = (ms: readonly ValueMapping[]): void => {
    p.onVis(withKey(p.vis, 'mappings', ms.length === 0 ? undefined : ms.map(storedMapping)));
  };
  return (
    <fieldset className={cx(styles['options'])} data-state-options="">
      <div className={cx(styles['mappings'])}>
        <span className={cx(styles['mappingsTitle'])}>{t('editor.state.mappings')}</span>
        <ol className={cx(styles['mappingList'])}>
          {o.mappings.map((m, i) => (
            <MappingRow
              key={i}
              m={m}
              i={i}
              readOnly={p.readOnly}
              error={(member) => p.errorAt(`mappings/${String(i)}/${member}`)}
              onChange={(next) => {
                setMappings(o.mappings.map((x, j) => (j === i ? next : x)));
              }}
              onRemove={() => {
                setMappings(o.mappings.filter((_, j) => j !== i));
              }}
            />
          ))}
        </ol>
        {p.errorAt('mappings') !== null && (
          <p className={cx(styles['optionsError'])}>{p.errorAt('mappings')}</p>
        )}
        <Button
          variant="secondary"
          isDisabled={p.readOnly || o.mappings.length >= MAX_MAPPINGS}
          onPress={() => {
            setMappings([
              ...o.mappings,
              {
                match: { kind: 'value', value: o.mappings.length },
                text: String(o.mappings.length),
                colour: { role: 'state', state: 'ok' },
              },
            ]);
          }}
        >
          {t('editor.state.add')}
        </Button>
        <p className={cx(styles['unitHint'])}>{t('editor.state.mappingsHint')}</p>
      </div>
      <div>
        <SegmentedControl<(typeof SHOW_VALUES)[number]>
          label={t('editor.state.showValues')}
          options={SHOW_VALUES.map((id) => ({
            id,
            label: t(`editor.state.showValues.${id}` as MessageId),
          }))}
          value={o.showValues}
          onChange={(v) => {
            p.onVis(withKey(p.vis, 'showValues', v === STATE_DEFAULTS.showValues ? undefined : v));
          }}
          isDisabled={p.readOnly}
        />
        {p.errorAt('showValues') !== null && (
          <p className={cx(styles['optionsError'])}>{p.errorAt('showValues')}</p>
        )}
      </div>
      <NumberField
        label={t('editor.state.rowHeight')}
        value={o.rowHeight}
        error={p.errorAt('rowHeight')}
        readOnly={p.readOnly}
        onWrite={(v) => {
          p.onVis(withKey(p.vis, 'rowHeight', v === STATE_DEFAULTS.rowHeight ? undefined : v));
        }}
      />
      <NumberField
        label={t('editor.state.perPage')}
        value={o.perPage}
        error={p.errorAt('perPage')}
        readOnly={p.readOnly}
        onWrite={(v) => {
          p.onVis(withKey(p.vis, 'perPage', v === STATE_DEFAULTS.perPage ? undefined : v));
        }}
      />
    </fieldset>
  );
}
