/**
 * The colours of one series, opened from its swatch in the legend (#888 D4; `LegendSwatch.tsx`): the row of colours,
 * Automatic, and Undo back to what the panel had when it opened; or why the series can't have one of its own. A chunk
 * of its own, so a board that nobody edits doesn't load it.
 */
import { useEffect, useRef, useState, type JSX } from 'react';
import type { FieldColour } from '../../api/types';
import { ownFormat } from '../../boards/columnFormat';
import { COLOUR_TOKENS, MAX_FIELD_NAME, MAX_FIELD_OVERRIDES } from '../../boards/fields';
import { seriesTarget } from '../../boards/seriesTarget';
import { tp } from '../../boards/t';
import { colourName } from '../../i18n/colourNames';
import { Button } from '../../kit/Button';
import { cx } from '../../kit/cx';
import { fieldsKindOf, resolveFields } from '../../vis/fields';
import { ColourField } from './ColourField';
import { colourNote } from './colourNote';
import type { ColourProblem, LegendSwatchProps } from './LegendSwatch';
import styles from './LegendSwatch.module.css';

const problemText = (p: ColourProblem): string =>
  p === 'long'
    ? tp('colour.long', { n: MAX_FIELD_NAME })
    : p === 'full'
      ? tp('colour.full', { n: MAX_FIELD_OVERRIDES })
      : tp('colour.twins');

export function SeriesColourPicker({
  name,
  panel,
  series,
  all,
  onColour,
  busy,
}: LegendSwatchProps): JSX.Element {
  const { vis } = panel;
  // Asked once, as it opens: an override of its own there already has room for a colour.
  const [problem] = useState(() => {
    const got = onColour(panel.id, series, all, { mode: 'fixed', token: 'series-1' }, 'check');
    return typeof got === 'string' ? got : null;
  });
  const [undo, setUndo] = useState<(() => void) | null>(null);
  const root = useRef<HTMLDivElement>(null);
  /** A button that is used up can't keep the focus, and Escape would go nowhere: it goes to the colours. */
  const toColours = (): void => {
    root.current?.querySelector<HTMLElement>('input:checked, input')?.focus();
  };
  // The arrow keys choose as soon as it is open.
  useEffect(toColours, []);
  const at = resolveFields(vis, fieldsKindOf(vis.kind), all)[all.indexOf(series)]?.colour;
  // One that a pattern gives it isn't its own to take away.
  const to = seriesTarget(series, all);
  const own = typeof to !== 'string' && ownFormat(vis.fields, series, to).colour !== undefined;
  const set = (colour: FieldColour | null): void => {
    if (busy) return;
    const back = onColour(panel.id, series, all, colour, 'set');
    // Undo goes back to the start, not to the choice before.
    if (typeof back !== 'string') setUndo((first) => first ?? back);
  };
  return (
    <div ref={root} className={cx(styles['content'])}>
      <p className={cx(styles['title'])} aria-hidden="true">
        <span className={cx(styles['series'])}>{name}</span>
        <span className={cx(styles['chosen'])}>
          {at === undefined ? tp('colour.automatic') : colourName(COLOUR_TOKENS[at] ?? 'series-1')}
        </span>
      </p>
      {problem === null ? (
        <ColourField
          label={tp('colour.of', { name })}
          labelDisplay="hidden"
          tokens={COLOUR_TOKENS}
          value={at === undefined ? null : (COLOUR_TOKENS[at] ?? null)}
          note={colourNote(vis)}
          onChange={set}
        />
      ) : (
        <p role="alert" className={cx(styles['problem'])}>
          {problemText(problem)}
        </p>
      )}
      {problem === null && (
        <div className={cx(styles['actions'])}>
          <Button
            variant="ghost"
            isDisabled={!own}
            onPress={() => {
              set(null);
              toColours();
            }}
          >
            {tp('colour.automatic')}
          </Button>
          <Button
            variant="ghost"
            isDisabled={undo === null}
            onPress={() => {
              if (busy) return;
              undo?.();
              setUndo(null);
              toColours();
            }}
          >
            {tp('colour.undo')}
          </Button>
        </div>
      )}
    </div>
  );
}
