/**
 * A legend's swatch as a button in Edit mode (#888 D4; T28 §4.2, VIZ-140): it opens the series colours right there,
 * and a choice is one override of that series (`boards/seriesTarget.ts`), seen in the chart at once. Undo puts back
 * what the panel had when the picker opened.
 *
 * The button is a sibling of its row's button, over the swatch, whose place it doesn't change, and out of the
 * tab order, so a series stays one tab stop: the left arrow goes to it from the row, the right one back.
 */
import { useRef, useState, type JSX } from 'react';
import type { DataPanelSpec, FieldColour } from '../../api/types';
import { COLOUR_TOKENS, MAX_FIELD_NAME, MAX_FIELD_OVERRIDES } from '../../boards/fields';
import { ownFormat } from '../../boards/columnFormat';
import { seriesTarget, type NoTarget } from '../../boards/seriesTarget';
import { tp } from '../../boards/t';
import type { SwatchEdit } from '../../charts/SeriesTable';
import { Button } from '../../kit/Button';
import { colourName } from '../../i18n/colourNames';
import { cx } from '../../kit/cx';
import { Dialog } from '../../kit/Dialog';
import { Popover } from '../../kit/Popover';
import { resolveFields, type FieldInfo } from '../../vis/fields';
import { colourNote } from './colourNote';
import { ColourField } from './ColourField';
import styles from './LegendSwatch.module.css';

/** Why a colour can't be stored: no name for the series alone, or no room for one more override. */
export type ColourProblem = NoTarget | 'full';

/** Sets or takes away the colour of `series`: why not, or what puts back all as it was. `check` only asks. */
export type OnSeriesColour = (
  panelId: string,
  series: FieldInfo,
  all: readonly FieldInfo[],
  colour: FieldColour | null,
  how: 'set' | 'check',
) => ColourProblem | (() => void);

const problemText = (p: ColourProblem): string =>
  p === 'long'
    ? tp('colour.long', { n: MAX_FIELD_NAME })
    : p === 'full'
      ? tp('colour.full', { n: MAX_FIELD_OVERRIDES })
      : tp('colour.twins');

/** On a legend row's button: the left arrow goes to its swatch's button, the hint says so. */
export const rowColourKeys = (hintId: string): SwatchEdit['rowKeys'] => ({
  'aria-describedby': hintId,
  onKeyDown: (e): void => {
    if (e.key !== 'ArrowLeft') return;
    const to = e.currentTarget.parentElement?.querySelector<HTMLElement>('[data-colour-of]');
    if (to == null) return;
    e.preventDefault();
    to.focus();
  },
});

export function LegendSwatch(p: {
  readonly name: string;
  readonly panel: DataPanelSpec;
  readonly series: FieldInfo;
  readonly all: readonly FieldInfo[];
  readonly onColour: OnSeriesColour;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  return (
    <>
      <button
        ref={button}
        type="button"
        tabIndex={-1}
        className={cx(styles['button'])}
        aria-label={tp('colour.of', { name: p.name })}
        aria-haspopup="dialog"
        aria-expanded={open}
        data-colour-of=""
        onClick={() => {
          setOpen(true);
        }}
        onKeyDown={(e) => {
          if (e.key !== 'ArrowRight') return;
          e.preventDefault();
          e.currentTarget.parentElement?.querySelector<HTMLElement>('[data-row-button]')?.focus();
        }}
      />
      {open && (
        <Popover
          triggerRef={button}
          isOpen
          placement="bottom start"
          onOpenChange={(o) => {
            if (!o) setOpen(false);
          }}
        >
          <Dialog aria-label={tp('colour.of', { name: p.name })} className={cx(styles['picker'])}>
            <Picker {...p} />
          </Dialog>
        </Popover>
      )}
    </>
  );
}

function Picker({
  name,
  panel,
  series,
  all,
  onColour,
}: Parameters<typeof LegendSwatch>[0]): JSX.Element {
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
  const at = resolveFields(vis, 'line', all)[all.indexOf(series)]?.colour;
  // One that a pattern gives it isn't its own to take away.
  const to = seriesTarget(series, all);
  const own = typeof to !== 'string' && ownFormat(vis.fields, series, to).colour !== undefined;
  const set = (colour: FieldColour | null): void => {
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
