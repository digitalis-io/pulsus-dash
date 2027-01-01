/** The numbers of the picture as a table (VIZ-066): a row for each band of durations, a column for each part of the time. */
import { useMemo, type JSX } from 'react';
import { PanelTable, type TableView } from '../../../charts/PanelTable';
import { formatMoment } from '../../../i18n/format';
import { count, tf } from '../../../i18n/messages.tracesFind';
import { cx } from '../../../kit/cx';
import { countAt, rowBounds, type DurationGrid } from './bucketGrid';
import { between } from './said';
import styles from './FindPage.module.css';

/** Parts of the time: more columns than this nobody reads. */
const PARTS = 6;
const NONE: ReadonlySet<string> = new Set();

export function GridTable(p: {
  readonly grid: DurationGrid;
  readonly ofRequests: boolean;
  readonly now: number;
  readonly timeZone: string;
  readonly onClose: () => void;
}): JSX.Element {
  const { grid, now, timeZone } = p;
  const rows = useMemo<TableView>(() => {
    const each = Math.ceil(grid.columns / PARTS);
    const starts = Array.from({ length: Math.ceil(grid.columns / each) }, (_, i) => i * each);
    return {
      columns: [
        tf('table.took'),
        tf('table.all'),
        ...starts.map((c) =>
          tf('table.from', { time: formatMoment(grid.from + c * grid.step, now, timeZone) }),
        ),
      ],
      // The slowest on top, as in the picture.
      rows: Array.from({ length: grid.rows }, (_, i) => {
        const r = grid.rows - 1 - i;
        const parts = starts.map((from) => {
          let n = 0;
          for (let c = from; c < Math.min(grid.columns, from + each); c++)
            n += countAt(grid, { c, r });
          return n;
        });
        const all = parts.reduce((a, b) => a + b, 0);
        return {
          key: String(r),
          drawn: true,
          cells: [between(...rowBounds(grid, r)), count(all), ...parts.map(count)],
        };
      }),
    };
  }, [grid, now, timeZone]);
  return (
    <div className={cx(styles['table'])} data-find-table="">
      <PanelTable
        rows={rows}
        title={tf(p.ofRequests ? 'pic.name' : 'pic.name.steps')}
        closeLabel={tf('table.close')}
        selected={NONE}
        onClose={p.onClose}
      />
    </div>
  );
}
