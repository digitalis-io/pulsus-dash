/**
 * Every label of every series of a result, in a window of its own (owner request 2026-12-31): beside the chart there is
 * room only for what tells the series apart. All of it is text that can be selected; the buttons copy it whole.
 */
import { useMemo, useState, type JSX } from 'react';
import { RowSwatch } from '../../charts/Swatch';
import type { Unit } from '../../engine/api';
import type { Merged } from '../../explore/prom/several';
import { labelCsv, labelLines, labelTable } from '../../explore/labelTable';
import { TABLE_ROWS, type SeriesRow } from '../../explore/seriesRows';
import { count, tq } from '../../i18n/messages.promPage';
import { t } from '../../i18n/t';
import { Button } from '../../kit/Button';
import { cx } from '../../kit/cx';
import { ModalDialog } from '../../kit/Dialog';
import { Icon } from '../../kit/Icon';
import type { ExploreResult } from '../../vis/autovis';
import { formatValue } from '../../i18n/format';
import styles from './SeriesLabels.module.css';

const VALUES = ['last', 'mean', 'max'] as const;
const NAMES = {
  last: tq('column.last'),
  mean: tq('column.mean'),
  max: tq('column.max'),
} as const;
const shownName = (label: string): string => (label === '__name__' ? tq('series.metric') : label);

export interface SeriesLabelsProps {
  readonly result: ExploreResult;
  readonly rows: readonly SeriesRow[];
  readonly unit: Unit;
  readonly swatches: boolean;
  /** Of several queries: which one a line is of, and what its numbers are in. */
  readonly several?: Pick<Merged, 'unitOf' | 'lines'> | null;
}

/** The button over the table, and the window that it opens. */
export function SeriesLabels({ result, ...p }: SeriesLabelsProps): JSX.Element | null {
  const [isOpen, setOpen] = useState(false);
  if (
    result.kind !== 'series' ||
    (p.several == null && !result.series.some((s) => Object.keys(s.labels).length > 0))
  ) {
    return null;
  }
  return (
    <>
      <Button
        variant="ghost"
        className={cx(styles['open'])}
        data-all-labels=""
        onPress={() => {
          setOpen(true);
        }}
      >
        {tq('series.open')}
        <Icon name="maximize-2" />
      </Button>
      <ModalDialog
        title={p.rows.length === 1 ? tq('series.one') : tq('series.n', { n: count(p.rows.length) })}
        size="wide"
        isOpen={isOpen}
        onOpenChange={setOpen}
      >
        <Content {...p} series={result.series} />
      </ModalDialog>
    </>
  );
}

function Content(
  p: Omit<SeriesLabelsProps, 'result'> & {
    readonly series: Extract<ExploreResult, { kind: 'series' }>['series'];
  },
): JSX.Element | null {
  const several = p.several ?? null;
  const table = useMemo(
    () =>
      labelTable(
        p.rows,
        p.series,
        several === null ? undefined : (key) => several.lines.get(key)?.letter ?? '',
      ),
    [p.rows, p.series, several],
  );
  const [status, setStatus] = useState<'copied' | 'failed' | null>(null);
  if (table === null) return null;
  const copy = (text: string): void => {
    Promise.resolve()
      .then(() => navigator.clipboard.writeText(text))
      .then(
        () => {
          setStatus('copied');
        },
        () => {
          setStatus('failed');
        },
      );
  };
  const drawn = table.rows.slice(0, TABLE_ROWS);
  return (
    <div className={cx(styles['body'])}>
      {table.shared.length > 0 && (
        <dl className={cx(styles['shared'])} aria-label={tq('series.shared')}>
          {table.shared.map(([name, value]) => (
            <div key={name}>
              <dt>{shownName(name)}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
      )}
      {/* A scrolling region must be reachable by keyboard (WCAG 2.1.1). */}
      <div
        className={cx(styles['scroll'])}
        // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
        tabIndex={0}
        role="region"
        aria-label={tq('series.open')}
      >
        <table className={cx(styles['table'])}>
          <thead>
            <tr>
              {VALUES.map((v) => (
                <th key={v} scope="col" className={cx(styles['num'])}>
                  {NAMES[v]}
                </th>
              ))}
              {several !== null && <th scope="col">{tq('series.query')}</th>}
              {table.columns.map((c) => (
                <th key={c} scope="col">
                  {shownName(c)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {drawn.map(({ row, labels }) => (
              <tr key={row.key}>
                {VALUES.map((v, i) => (
                  <td key={v} className={cx(styles['num'])}>
                    {i === 0 && <RowSwatch table={p} row={row} className={styles['swatch']} />}
                    {row[v] === null
                      ? '–'
                      : formatValue(row[v], several?.unitOf(row.key) ?? p.unit)}
                  </td>
                ))}
                {table.ofQuery !== undefined && <td>{table.ofQuery(row.key)}</td>}
                {table.columns.map((c) => (
                  <td key={c}>{labels[c] ?? ''}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className={cx(styles['actions'])}>
        <p role="status" className={cx(styles['status'])}>
          {status === 'copied'
            ? t('chart.grab.copied')
            : status === 'failed'
              ? tq('series.failed')
              : table.rows.length > drawn.length
                ? t('explore.table.more', { shown: drawn.length, total: table.rows.length })
                : ''}
        </p>
        <Button slot="close">{t('chart.grab.close')}</Button>
        <Button
          onPress={() => {
            copy(labelCsv(table));
          }}
        >
          {tq('series.copyCsv')}
        </Button>
        <Button
          variant="primary"
          onPress={() => {
            copy(labelLines(table));
          }}
        >
          {tq('series.copy')}
        </Button>
      </div>
    </div>
  );
}
