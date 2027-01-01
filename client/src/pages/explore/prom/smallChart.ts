/** What a small chart says of itself (T07-038): how many series, what is drawn of them, or why nothing is. */
import type { Metric } from '../../../explore/prom/metrics';
import type { SmallChart } from '../../../explore/prom/usePreviews';
import { count, tq } from '../../../i18n/messages.promPage';

/** As many metrics stand beside the lists with a chart while nothing is chosen: two reads at the most. */
export const TILES = 24;

export const seriesWords = (n: number) =>
  n === 1 ? tq('metrics.series.one') : tq('metrics.series', { n: count(n) });

const drawn = (m: Metric, isNarrowed: boolean): string => {
  const what = m.type === 'counter' || m.type === 'histogram' ? m.type : 'average';
  return tq(isNarrowed ? `chart.fit.${what}` : `chart.${what}`);
};

/** `isOther`: the query filters it in another way than the metric that the charts go by. */
export function chartWords(m: Metric, chart: SmallChart | null, isOther = false): string {
  const series = m.series === null ? '' : seriesWords(m.series);
  if (isOther) return [series === '' ? '' : `${series}.`, tq('chart.other')].join(' ').trim();
  if (chart?.reason === 'too_many')
    return series === '' ? tq('chart.many.some') : tq('chart.many', { series });
  const isNarrowed = chart?.isNarrowed === true;
  const all = series === '' ? '' : isNarrowed ? tq('chart.all', { series }) : `${series}.`;
  const more =
    chart === null
      ? []
      : chart.points === null
        ? [tq(chart.reason === 'no_data' ? 'chart.none' : 'chart.failed')]
        : [drawn(m, isNarrowed), ...(chart.isLastDay === true ? [tq('chart.day')] : [])];
  return [all, ...more].filter((s) => s !== '').join(' ');
}
