/** The tooltip's Single mode (T27-016): the time, the one series' value, and its labels in two columns. */
import type { JSX, ReactNode } from 'react';
import { t } from '../i18n/t';
import { cx } from '../kit/cx';
import styles from './ChartFrame.module.css';
import { CopyHint } from './CopyHint';
import type { SeriesDetail } from './seriesDetail';

interface SeriesDetailCardProps {
  readonly time: string;
  /** A heatmap's column of several steps (#857). */
  readonly steps: number | undefined;
  /** In 3D: a lane's. */
  readonly isLane: boolean;
  readonly isSelected: boolean;
  readonly isHovered: boolean;
  readonly swatch: ReactNode;
  readonly value: string;
  readonly band: ReactNode;
  readonly detail: SeriesDetail;
  /** The same line at another time. */
  readonly pair: {
    readonly swatch: ReactNode;
    readonly value: string;
    readonly when: string;
  } | null;
  /** How many lines lie on this one here. */
  readonly same: number;
  /** The most labels listed. */
  readonly most: number;
}

/** The card is no wider than its chart; said before it is placed. */
const fitToChart = (el: HTMLElement | null): void => {
  if (el === null) return;
  const host = el.closest('[data-chart-tooltip]')?.parentElement;
  if (host) el.style.setProperty('--chart-width', `${String(host.clientWidth)}px`);
};

export function SeriesDetailCard(p: SeriesDetailCardProps): JSX.Element {
  const { head, labels } = p.detail;
  // One more has the room of the line that would count it.
  const listed = labels.length <= p.most + 1 ? labels : labels.slice(0, p.most);
  const row = p.isLane ? { 'data-lane-row': '' } : { 'data-row': '' };
  return (
    <div className={cx(styles['detail'])} data-detail="" ref={fitToChart}>
      <div
        className={cx(styles['detailHead'])}
        {...row}
        data-selected={p.isSelected ? '' : undefined}
        data-hovered={p.isHovered ? '' : undefined}
      >
        {p.swatch}
        <span className={cx(styles['detailValue'])}>
          <span data-value="">{p.value}</span>
          {p.band}
        </span>
        <span className={cx(styles['detailTime'])} data-time="">
          {p.time}
        </span>
        {head !== '' && (
          <span className={cx(styles['detailName'])} data-name="">
            {head}
          </span>
        )}
      </div>
      {p.pair !== null && (
        <div className={cx(styles['detailPair'])} data-pair="">
          {p.pair.swatch}
          <span>{p.pair.when}</span>
          <span className={cx(styles['value'])}>{p.pair.value}</span>
        </div>
      )}
      {p.steps !== undefined && (
        <div className={cx(styles['range'])} data-steps="">
          {t('chart.highestOf', { n: p.steps })}
        </div>
      )}
      {labels.length > 0 && (
        <div className={cx(styles['labels'])} data-labels="">
          {listed.map((l) => (
            <div key={l.name} data-label-row={l.isOwn ? 'own' : 'shared'}>
              <span>{l.name}</span>
              <span>{l.value}</span>
            </div>
          ))}
        </div>
      )}
      {p.same > 0 && (
        <div className={cx(styles['detailSame'])} data-same="">
          {t('chart.tooltip.same', { count: p.same })}
        </div>
      )}
      <div className={cx(styles['detailFoot'])}>
        {listed.length < labels.length && (
          <span data-labels-more="">
            {t('chart.tooltip.labelsMore', { count: labels.length - listed.length })}
          </span>
        )}
        <CopyHint />
      </div>
    </div>
  );
}
