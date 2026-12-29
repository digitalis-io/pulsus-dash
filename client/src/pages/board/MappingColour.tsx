/**
 * The colour of a value mapping as one row (#423; VIZ-067, VIZ-141, T28-005): none, the five states by their glyphs, the
 * worst first, then the five series colours that nobody reads as trouble. One tab stop, the arrow keys move and
 * choose; the choice's name stands at the end, so neither colour nor glyph is the only sign.
 */
import type { JSX } from 'react';
import { RadioButton, RadioField, RadioGroup } from 'react-aria-components';
import type { MappingColourValue } from '../../boards/mappingRows';
import { COLOUR_TOKENS } from '../../boards/fields';
import { tp } from '../../boards/t';
import { CALM_SERIES } from '../../engine/canvas2d/seriesColour';
import { colourName } from '../../i18n/colourNames';
import { t } from '../../i18n/t';
import { cx } from '../../kit/cx';
import { StateEncoding, type State } from '../../theme/stateEncoding';
import styles from './MappingColour.module.css';

/** From None the first arrow is Failing: what a mapping is written for most. */
const STATES: readonly State[] = ['failing', 'degraded', 'watch', 'ok', 'unknown'];
const NONE = 'none';

const seriesName = (index: number): string => colourName(COLOUR_TOKENS[index] ?? 'series-1');

/** What the choice `c` is called. */
export const mappingColourName = (c: MappingColourValue | undefined): string =>
  c === undefined
    ? tp('mappings.noColour')
    : c.role === 'state'
      ? t(StateEncoding[c.state ?? 'unknown'].label)
      : seriesName(c.index ?? 0);

const idOf = (c: MappingColourValue | undefined): string =>
  c === undefined ? NONE : c.role === 'state' ? (c.state ?? 'unknown') : String(c.index ?? 0);

function valueOf(id: string): MappingColourValue | undefined {
  if (id === NONE) return undefined;
  const state = STATES.find((s) => s === id);
  return state !== undefined ? { role: 'state', state } : { role: 'series', index: Number(id) };
}

export function MappingColour(p: {
  readonly value: MappingColourValue | undefined;
  readonly readOnly: boolean;
  /** The id of the text that says why the series colours are off; null: they aren't. */
  readonly seriesOff: string | null;
  /** How the mapping's numbers read, or how its When was taken, after the choice's name; null: as typed. */
  readonly reading: string | null;
  /** It is shown also while the row isn't used. */
  readonly readingKept: boolean;
  readonly onChange: (c: MappingColourValue | undefined) => void;
}): JSX.Element {
  const { value, seriesOff } = p;
  const state = value?.role === 'state' ? (value.state ?? 'unknown') : null;
  return (
    <RadioGroup
      aria-label={tp('mappings.colour')}
      value={idOf(value)}
      isDisabled={p.readOnly}
      orientation="horizontal"
      className={cx(styles['row'])}
      data-part="map-colour"
      onChange={(id) => {
        p.onChange(valueOf(id));
      }}
    >
      <span className={cx(styles['set'])}>
        <RadioField
          value={NONE}
          aria-label={tp('mappings.noColour')}
          className={cx(styles['field'])}
        >
          <RadioButton className={cx(styles['swatch'], styles['none'])} />
        </RadioField>
        {STATES.map((s) => (
          <RadioField
            key={s}
            value={s}
            aria-label={t(StateEncoding[s].label)}
            className={cx(styles['field'], styles['of'], StateEncoding[s].className)}
          >
            <RadioButton className={cx(styles['swatch'], styles['state'])}>
              <span aria-hidden="true">{StateEncoding[s].glyph}</span>
            </RadioButton>
          </RadioField>
        ))}
      </span>
      <span className={cx(styles['set'])}>
        {CALM_SERIES.map((i) => (
          <RadioField
            key={i}
            value={String(i)}
            aria-label={seriesName(i)}
            isDisabled={seriesOff !== null}
            {...(seriesOff === null ? {} : { 'aria-describedby': seriesOff })}
            className={cx(styles['field'])}
            data-series={i + 1}
          >
            <RadioButton className={cx(styles['swatch'], styles['series'])} />
          </RadioField>
        ))}
      </span>
      <span
        className={cx(
          styles['name'],
          value === undefined && styles['quiet'],
          state !== null && styles['judged'],
          state !== null && StateEncoding[state].className,
        )}
        aria-hidden="true"
        data-choice=""
      >
        {mappingColourName(value)}
      </span>
      {p.reading !== null && (
        <span
          className={cx(styles['reading'])}
          title={p.reading}
          data-reading={p.readingKept ? 'kept' : ''}
        >
          {p.reading}
        </span>
      )}
    </RadioGroup>
  );
}
