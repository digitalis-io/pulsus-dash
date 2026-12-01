// unit:dist-bins (table and CSV rows; #208 Part 2, T21-015, T21-016; T21 §10 H1b, H1d, H5/H17,
// H6, H6c, H8a, H17b). The table shows `formatValue` numbers; the CSV keeps raw `String(v)`.
import { describe, expect, it } from 'vitest';
import type { SeriesFrame } from '../../data/frames';
import { formatValue } from '../../i18n/format';
import { panelCsv } from '../reduce';
import { count, histFrame, opt, Q, rep, series } from '../../test/histKit';
import { histogram } from './histogram';
import { HIST_TABLE_COLUMNS, histogramNoticeRows, histogramRows } from './histogramRows';

const PU = { kind: 'percentunit' } as const;
const NONE = { kind: 'none' } as const;
const g = (v: string, values: readonly number[]): SeriesFrame => series({ g: v }, values);
const pct = (x: number): string => formatValue(x, PU);
const cells = (t: { rows: readonly { cells: readonly string[] }[] }) => t.rows.map((r) => r.cells);

describe('unit:dist-bins histogramRows', () => {
  it('the columns', () => {
    expect(HIST_TABLE_COLUMNS).toEqual([
      'group',
      'shown as',
      'from',
      'to',
      'count',
      'share',
      'group share',
      'cumulative',
    ]);
  });

  it('H1b: formatted edges in the table, raw edges in the CSV', () => {
    const f = histFrame([series({}, [1, 2, 2, 3, 4, 10])], count(3));
    const t = histogramRows(f, { unit: NONE, cumulative: 'none' });
    expect(cells(t)).toEqual([
      ['all values', 'all values', '1', '4', '4', '66.7 %', '66.7 %', ''],
      ['all values', 'all values', '4', '7', '1', '16.7 %', '16.7 %', ''],
      ['all values', 'all values', '7', '10', '1', '16.7 %', '16.7 %', ''],
    ]);
    const csv = panelCsv(t).split('\r\n');
    expect(csv[0]).toBe('group,shown as,from,to,count,share,group share,cumulative');
    expect(csv[2]).toBe(
      `all values,all values,4,6.999999999999999,1,${String(1 / 6)},${String(1 / 6)},`,
    );
  });

  it('H1d: a collapsed bin reads "≈ 148 %"; the CSV keeps both raw edges', () => {
    const f = histFrame([series({}, [1.4770205796360079, 1.477020579636008])], opt({ unit: PU }));
    const t = histogramRows(f, { unit: PU, cumulative: 'none' });
    expect(cells(t)).toEqual([
      ['all values', 'all values', '≈ 148 %', '≈ 148 %', '2', '100 %', '100 %', ''],
    ]);
    expect(panelCsv(t).split('\r\n')[1]).toBe(
      'all values,all values,1.4770205796360079,1.477020579636008,2,1,1,',
    );
  });

  it('H5, H17: rows per source group with their own cumulative, then the exclusion rows', () => {
    const f = histFrame(
      [g('A', [0, 1, 10]), g('B', [1, 100])],
      count(2, { scale: 'log', groupBy: 'g', groupMode: 'overlay', cumulative: 'cdf' }),
    );
    const t = histogramRows(f, { unit: NONE, cumulative: 'cdf' });
    expect(cells(t)).toEqual([
      ['A', 'A', '1', '10', '1', '25 %', '50 %', '50 %'],
      ['A', 'A', '10', '100', '1', '25 %', '50 %', '100 %'],
      ['A', 'A', '≤ 0 (log)', '', '1', '', '', ''],
      ['B', 'B', '1', '10', '1', '25 %', '50 %', '50 %'],
      ['B', 'B', '10', '100', '1', '25 %', '50 %', '100 %'],
    ]);
  });

  it('H6c: exclusion rows in precedence order', () => {
    const f = histFrame(
      [g('A', [-1e-300, -1, 0, 1, 10, Infinity, 1e300])],
      opt({ scale: 'log', groupBy: 'g' }),
    );
    const t = histogramRows(f, { unit: NONE, cumulative: 'none' });
    expect(cells(t).slice(-3)).toEqual([
      ['A', 'A', '≤ 0 (log)', '', '2', '', '', ''],
      ['A', 'A', 'infinite', '', '1', '', '', ''],
      ['A', 'A', 'out of range', '', '2', '', '', ''],
    ]);
  });

  it('H17b: other members keep their names, "shown as" other (2), and their own ECDF', () => {
    const vs: SeriesFrame[] = [];
    for (let i = 1; i <= 7; i++) vs.push(g(`v${i}`, rep(11 - i, 3)));
    vs.push(g('v8', [1, 5]), g('v9', [2, 2, 9]));
    const f = histFrame(vs, count(2, { groupBy: 'g', cumulative: 'ecdf' }));
    const t = histogramRows(f, { unit: NONE, cumulative: 'ecdf' });
    const rows = cells(t).filter((c) => c[0] === 'v8' || c[0] === 'v9');
    expect(rows).toEqual([
      ['v8', 'other (2)', '1', '5', '1', pct(1 / 54), '50 %', '100 %'],
      ['v8', 'other (2)', '5', '9', '1', pct(1 / 54), '50 %', '100 %'],
      ['v9', 'other (2)', '1', '5', '2', pct(2 / 54), '66.7 %', '66.7 %'],
      ['v9', 'other (2)', '5', '9', '1', pct(1 / 54), '33.3 %', '100 %'],
    ]);
  });

  it('H6, H8a: notice results', () => {
    const none = histogram(
      [g('A', [0, 0]), g('B', [0, Infinity])],
      'range',
      opt({ scale: 'log', groupBy: 'g' }),
      Q,
    );
    if (none.kind === 'frame') throw new Error('frame');
    expect(cells(histogramNoticeRows(none, NONE))).toEqual([
      ['A', '', '≤ 0 (log)', '', '2', '', '', ''],
      ['B', '', '≤ 0 (log)', '', '1', '', '', ''],
      ['B', '', 'infinite', '', '1', '', '', ''],
    ]);
    const empty = histogram([], 'range', opt(), Q);
    if (empty.kind === 'frame') throw new Error('frame');
    expect(cells(histogramNoticeRows(empty, NONE))).toEqual([
      ['No values in this window', '', '', '', '', '', '', ''],
    ]);
    const buckets = histogram([series({ le: '0.1' }, [1])], 'range', opt(), Q);
    if (buckets.kind === 'frame') throw new Error('frame');
    expect(histogramNoticeRows(buckets, NONE).rows).toHaveLength(1);
  });
});
