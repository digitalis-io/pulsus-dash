/**
 * A histogram's bin tooltip (DOM, not canvas; T21-015): the bin's range, its group, count and
 * shares, the cumulative share at its upper edge (the panel's curve when stacked; every group's
 * when overlaid, "A ≤ 2: 75 %"), the isolated-tail cue, "Values pooled over <window>" (instant:
 * "Values at <time>"), and while on, the lines saying the baseline ghost and the anomaly overlay
 * are not available without a time axis. Hidden from assistive technology: the bin listbox and the
 * table read the same. It sits outside the panel, beside the plot (`readout.ts`).
 */
import { forwardRef, type RefObject } from 'react';
import type { BinHoverEvent, HistogramFrame, HistogramSpec, PlotRect } from '../engine/api';
import { formatValue, type Unit } from '../i18n/format';
import { t } from '../i18n/t';
import { cx } from '../kit/cx';
import { binLabels, binRangeText, cdf, ecdfAt } from '../vis/transforms/histogram';
import styles from './ChartFrame.module.css';
import { CopyHint } from './CopyHint';
import { useReadout } from './readout';
import { useValueGrab } from './valueGrab';

const NONE: Unit = { kind: 'none' };
const PERCENT: Unit = { kind: 'percentunit' };

/** The tooltip's header and lines for `item`. */
export function binTipLines(
  f: HistogramFrame,
  item: BinHoverEvent['item'],
  o: {
    readonly spec: HistogramSpec;
    readonly grouped: boolean;
    readonly footer: string;
    readonly ghost: boolean;
    readonly anomaly: boolean;
    readonly outlier: boolean;
  },
): string[] {
  const { spec } = o;
  const labels = binLabels(f.edges, spec.unit);
  const out = [binRangeText(f, labels, item.index)];
  const g = f.groups[item.group];
  if (o.grouped && g !== undefined) out.push(g.name);
  out.push(
    t('hist.tip.count', {
      count: formatValue(item.count, NONE),
      share: formatValue(item.share, PERCENT),
    }),
  );
  if (o.grouped && g !== undefined) {
    out.push(
      t('hist.tip.groupShare', { share: formatValue(item.groupShare, PERCENT), name: g.name }),
    );
  }
  if (spec.cumulative !== 'none') {
    const at = f.collapsed ? (labels[0] ?? '') : (labels[item.index + 1] ?? '');
    const to = f.edges[item.index + 1] ?? NaN;
    if (spec.groupMode === 'stack') {
      out.push(
        t('hist.tip.cumulative', {
          at,
          share: formatValue(item.cumulative ?? 0, PERCENT),
        }),
      );
    } else {
      f.groups.forEach((grp, j) => {
        const v =
          spec.cumulative === 'cdf' ? (cdf(f, j)[item.index] ?? 0) : ecdfAt(f, grp.members, to);
        out.push(
          t('hist.tip.groupCumulative', { name: grp.name, at, share: formatValue(v, PERCENT) }),
        );
      });
    }
  }
  if (o.outlier) out.push(t('hist.tip.outlier'));
  out.push(o.footer);
  if (o.ghost) out.push(t('hist.na.ghost'));
  if (o.anomaly) out.push(t('hist.na.anomaly'));
  return out;
}

export const BinTooltip = forwardRef<
  HTMLDivElement,
  {
    host: RefObject<HTMLDivElement | null>;
    hover: BinHoverEvent | null;
    plot: PlotRect | null;
    lines: readonly string[];
  }
>(function BinTooltip({ host, hover, plot, lines }, ref) {
  const tip = ref as RefObject<HTMLDivElement | null>;
  useReadout(tip, host, hover, plot, [hover, plot, lines]);
  useValueGrab(
    hover === null ? null : () => ({ title: '', tMs: null, timeZone: '', rows: [], lines }),
  );
  const [head, ...rest] = lines;
  return (
    <div
      ref={ref}
      className={cx(styles['tooltip'], styles['readout'])}
      data-bin-tooltip=""
      popover="manual"
      aria-hidden="true"
      hidden={hover === null}
    >
      {hover !== null && head !== undefined && (
        <>
          <div className={cx(styles['name'])} data-bin-range="">
            {head}
          </div>
          {rest.map((l, i) => (
            <div key={`${String(i)}:${l}`} data-line="">
              {l}
            </div>
          ))}
          {hover.source === 'keyboard' && <CopyHint />}
        </>
      )}
    </div>
  );
});
