// unit:prom-value-unit: the unit of what a query gives, by what the source says of its metrics or else the end of their
// names (T09 §4.9).
import { describe, expect, it } from 'vitest';
import { readProm } from '../../editor/lang/promql/read';
import type { Unit } from '../../i18n/format';
import { drawnUnits, valueUnit } from './valueUnit';

const SAID: Readonly<Record<string, string>> = {
  mem: 'bytes',
  odd: 'furlongs',
  took: 'milliseconds',
  begun_time_seconds: 'seconds',
};
const of = (text: string) => valueUnit(readProm(text), (m) => SAID[m] ?? '');

const BYTES: Unit = { kind: 'bytes' };
const BYTES_S: Unit = { kind: 'bytes', perSecond: true };
const SECONDS: Unit = { kind: 'time', base: 's' };
const SHARE: Unit = { kind: 'percentunit' };
const PER_S: Unit = { kind: 'suffix', suffix: '/s' };

describe('unit:prom-value-unit', () => {
  it.each<[string, Unit | null]>([
    ['a_bytes', BYTES],
    ['a_seconds', SECONDS],
    ['a_ratio', SHARE],
    ['a_bytes_total', BYTES],
    ['a_seconds_total', SECONDS],
    ['mem', BYTES],
    ['took', { kind: 'time', base: 'ms' }],
    ['odd', null],
    ['a', null],
    ['bytes', null],
    ['{x="a"}', null],
    ['', null],
    // After a rate.
    ['rate(a_bytes_total[5m])', BYTES_S],
    ['sum by (x) (rate(a_bytes_total{y="1"}[5m])) > 100', BYTES_S],
    ['rate(a_seconds_total[5m])', { kind: 'none' }],
    ['rate(a_total[5m])', PER_S],
    ['deriv(a_bytes[1h])', BYTES_S],
    ['increase(a_bytes_total[1h])', BYTES],
    ['increase(a_total[1h])', null],
    // What keeps a unit, and what doesn't.
    ['max_over_time(sum(a_bytes)[1h:])', BYTES],
    ['topk(3, avg by (x) (a_bytes offset 1d))', BYTES],
    ['round(a_bytes)', BYTES],
    ['label_replace(a_bytes, "x", "$1", "y", "(.*)")', BYTES],
    ['count(a_bytes)', null],
    ['changes(a_bytes[1h])', null],
    ['stdvar(a_bytes)', null],
    ['ln(a_bytes)', null],
    ['absent(a_bytes)', null],
    ['-a_bytes', BYTES],
    ['a_bytes * 100', null],
    ['a_bytes / 1024', null],
    ['a_bytes + 1', BYTES],
    ['a_bytes > bool 5', null],
    ['time() - a_seconds', SECONDS],
    // A histogram's parts.
    ['histogram_quantile(0.9, sum by (le) (rate(a_seconds_bucket[5m])))', SECONDS],
    ['histogram_quantile(0.9, sum by (le) (rate(mem_bucket[5m])))', BYTES],
    ['rate(a_seconds_count[5m])', PER_S],
    ['sum(rate(a_seconds_bucket[5m]))', PER_S],
    ['rate(a_bytes_sum[5m])', BYTES_S],
    ['sum(rate(a_bytes_sum[5m])) / sum(rate(a_bytes_count[5m]))', BYTES],
    ['sum(rate(a_seconds_sum[5m])) / sum(rate(a_seconds_count[5m]))', SECONDS],
    // A moment is no length of time; what lies between two is.
    ['process_start_time_seconds', null],
    ['max by (x) (backup_last_success_timestamp_seconds)', null],
    ['begun_time_seconds', null],
    ['time()', null],
    ['time() - process_start_time_seconds', SECONDS],
    ['a_time_seconds - b_time_seconds', SECONDS],
    ['a_time_seconds - 60', null],
    ['a_time_seconds - a_seconds', null],
    ['increase(a_time_seconds[1h])', SECONDS],
    ['stddev(a_time_seconds)', SECONDS],
    ['sum(a_time_seconds)', null],
    ['rate(node_disk_io_time_seconds_total[5m])', { kind: 'none' }],
    ['a_time_seconds > 5', null],
    // Two sides.
    ['a_bytes - b_bytes', BYTES],
    ['a_bytes - b_seconds', null],
    ['a_bytes / b_bytes', null],
    ['(1 - a_bytes / b_bytes) * 100', null],
    ['a_bytes / b', null],
    ['a_bytes and on (x) b', BYTES],
    ['a_bytes or b_bytes', BYTES],
    ['rate(a_bytes_total[5m]) * on (x) group_left (y) max by (x, y) (b_info)', BYTES_S],
    ['rate(a_bytes_total[5m]) * on (x) group_left (y) group by (x, y) (b_bytes)', BYTES_S],
    ['a_bytes * b', null],
  ])('%s', (text, want) => {
    expect(of(text)).toEqual(want);
  });

  it('of what the server makes a rate of, and of a heatmap', () => {
    const drawn = (text: string, kind: 'line' | 'heatmap', rate: boolean) =>
      drawnUnits(readProm(text), () => '', kind, rate);
    expect(drawn('a_bytes_total', 'line', true).value).toEqual(BYTES_S);
    expect(drawn('a_total', 'line', true).value).toEqual(PER_S);
    expect(drawn('a', 'line', false).value).toEqual({ kind: 'none' });
    // Its values are the bounds of the buckets, its cells how much is in them.
    expect(drawn('a_seconds_bucket', 'heatmap', true)).toEqual({ value: SECONDS, count: PER_S });
    expect(drawn('sum by (le) (rate(a_seconds_bucket[5m]))', 'heatmap', false)).toEqual({
      value: SECONDS,
      count: PER_S,
    });
  });
});
