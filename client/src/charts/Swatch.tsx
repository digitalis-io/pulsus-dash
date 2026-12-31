/**
 * A legend or table row's swatch (T22-018, #565): the series' colour, in the shape of its own style
 * once a series of the chart has one, or its paint from the colour scale (T30-007), always a square.
 */
import type { JSX } from 'react';
import { cx } from '../kit/cx';
import { PaintedSwatch } from './ColourBar';
import type { SeriesTableProps } from './SeriesTable';
import type { SeriesRow } from '../explore/seriesRows';
import shapes from './Swatch.module.css';
import tableStyles from './SeriesTable.module.css';

/** The class and attribute of a swatch of `shape`; nothing for today's square. */
export function shapeProps(shape: string | null | undefined, className: string | undefined) {
  return shape === null || shape === undefined
    ? { className }
    : { className: cx(className, shapes['shape']), 'data-shape': shape };
}

export function RowSwatch({
  table,
  row,
  className,
}: {
  readonly table: Pick<SeriesTableProps, 'swatches' | 'swatchPaint' | 'swatchShape'>;
  readonly row: SeriesRow;
  readonly className?: string | undefined;
}): JSX.Element | null {
  if (!table.swatches) return null;
  const colour = tableStyles[`swatch${String((row.colourIndex ?? 0) + 1)}`];
  const paint = table.swatchPaint?.(row) ?? null;
  if (paint !== null) return <PaintedSwatch paint={paint} className={cx(className, colour)} />;
  if (row.colourIndex === null) return null;
  return (
    <span
      aria-hidden="true"
      data-swatch=""
      {...shapeProps(table.swatchShape?.(row.key), cx(className, colour))}
    />
  );
}
