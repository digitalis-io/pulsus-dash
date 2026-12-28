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
import { chunkLoader } from '../../app/chunkLoader';
import { useChunk } from '../../app/useChunk';
import type { NoTarget } from '../../boards/seriesTarget';
import { tp } from '../../boards/t';
import type { SwatchEdit } from '../../charts/SeriesTable';
import { t } from '../../i18n/t';
import { cx } from '../../kit/cx';
import { Dialog } from '../../kit/Dialog';
import { LoadFailed } from '../../kit/LoadFailed';
import { Popover } from '../../kit/Popover';
import type { FieldInfo } from '../../vis/fields';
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

export interface LegendSwatchProps {
  readonly name: string;
  readonly panel: DataPanelSpec;
  readonly series: FieldInfo;
  readonly all: readonly FieldInfo[];
  readonly onColour: OnSeriesColour;
  /** The board is being saved: all stays where it is, and nothing changes. */
  readonly busy: boolean;
  /** The colours were closed. A closed popover sends no leave of the pointer that was over it. */
  readonly onClosed: () => void;
}

export const colourPickerLoader = chunkLoader(
  async () => (await import('./SeriesColourPicker')).SeriesColourPicker,
);

function Picker(p: LegendSwatchProps): JSX.Element {
  const chunk = useChunk(colourPickerLoader);
  if (chunk.kind === 'failed') return <LoadFailed load={chunk} />;
  if (chunk.kind === 'loading') return <p role="status">{t('panel.loading')}</p>;
  const Loaded = chunk.value;
  return <Loaded {...p} />;
}

export function LegendSwatch(p: LegendSwatchProps): JSX.Element {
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
        // Not `disabled`, which would lose the focus.
        aria-disabled={p.busy ? true : undefined}
        onClick={() => {
          if (!p.busy) setOpen(true);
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
            if (o) return;
            setOpen(false);
            p.onClosed();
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
