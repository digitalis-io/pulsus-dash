/**
 * The colours of a series, tile, bar or slice as one row of swatches (#888 D4; T28-004, VIZ-140): one tab stop,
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
  readonly value: ColourToken | null;
  readonly readOnly?: boolean;
  /** What to know about the choice: where the colour doesn't show. */
  readonly note?: string | null;
  readonly onChange: (c: FieldColour) => void;
}): JSX.Element {
  const { value, note = null } = p;
  return (
    <div className={cx(styles['root'])}>
      {p.labelDisplay !== 'hidden' && (
        <span className={cx(styles['label'])} aria-hidden="true">
          {p.label}
          {value !== null && <span className={cx(styles['name'])}>{colourName(value)}</span>}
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
        onChange={(token) => {
          p.onChange({ mode: 'fixed', token: token as ColourToken });
        }}
      >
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
