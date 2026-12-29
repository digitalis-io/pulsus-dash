/**
 * The colours of a series, tile, bar or slice as one row of swatches (#888 D4; T28-004, VIZ-140), a bar gauge's with
 * By value ahead of them (#422): one tab stop,
 * the arrow keys move and choose, and each has a name, shown beside the row's label for the chosen one, so colour is
 * never the only sign (VIZ-067). The Overrides section and the legend's own picker share it.
 */
import type { JSX } from 'react';
import { RadioButton, RadioField, RadioGroup } from 'react-aria-components';
import type { FieldColour } from '../../api/types';
import type { ColourToken } from '../../boards/fields';
import { tp } from '../../boards/t';
import { colourName } from '../../i18n/colourNames';
import { cx } from '../../kit/cx';
import { Icon } from '../../kit/Icon';
import styles from './ColourField.module.css';

export function ColourField(p: {
  /** Named and shown above the row; `hidden`: named only. */
  readonly label: string;
  readonly labelDisplay?: 'shown' | 'hidden';
  readonly tokens: readonly ColourToken[];
  /** By value, the one ramp, can be chosen too (T30-002). */
  readonly byValue?: boolean;
  readonly value: ColourToken | 'value' | null;
  readonly readOnly?: boolean;
  /** What to know about the choice: where the colour doesn't show. */
  readonly note?: string | null;
  readonly onChange: (c: FieldColour) => void;
}): JSX.Element {
  const { value, note = null } = p;
  // By value has its name on it.
  const name = value === null || value === 'value' ? null : colourName(value);
  return (
    <div className={cx(styles['root'])}>
      {p.labelDisplay !== 'hidden' && (
        <span className={cx(styles['label'])} aria-hidden="true">
          {p.label}
          {name !== null && <span className={cx(styles['name'])}>{name}</span>}
        </span>
      )}
      <RadioGroup
        aria-label={p.label}
        // Nothing chosen is the empty string: `null` would leave the last choice in place.
        value={value ?? ''}
        isDisabled={p.readOnly === true}
        orientation="horizontal"
        className={cx(styles['row'])}
        data-colours=""
        data-by-value={p.byValue === true ? '' : undefined}
        onChange={(v) => {
          p.onChange(v === 'value' ? { mode: v } : { mode: 'fixed', token: v as ColourToken });
        }}
      >
        {p.byValue === true && (
          <RadioField
            value="value"
            aria-label={tp('colour.scale')}
            className={cx(styles['field'], styles['scale'])}
            data-token="value"
          >
            <RadioButton className={cx(styles['swatch'])}>
              <span className={cx(styles['ramp'])}>
                <Icon name="check" className={cx(styles['tick'])} />
              </span>
              {tp('colour.scale')}
            </RadioButton>
          </RadioField>
        )}
        {p.tokens.map((token) => (
          <RadioField
            key={token}
            value={token}
            aria-label={colourName(token)}
            className={cx(styles['field'])}
            data-token={token}
          >
            <RadioButton className={cx(styles['swatch'])}>
              <Icon name="check" className={cx(styles['tick'])} />
            </RadioButton>
          </RadioField>
        ))}
      </RadioGroup>
      {note !== null && (
        <p className={cx(styles['note'])} data-colour-note="">
          {note}
        </p>
      )}
    </div>
  );
}
