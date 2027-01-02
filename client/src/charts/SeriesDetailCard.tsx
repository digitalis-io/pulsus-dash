/** The tooltip's Single mode (T27-016): the time, the one series' value, and its labels in two columns. */
import { useLayoutEffect, useRef, type JSX, type ReactNode } from 'react';
import { t } from '../i18n/t';
import { cx } from '../kit/cx';
import styles from './ChartFrame.module.css';
import { CopyHint } from './CopyHint';
import { fitLabels } from './fitLabels';
import { MOST_LABELS, type SeriesDetail } from './seriesDetail';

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
}

export function SeriesDetailCard(p: SeriesDetailCardProps): JSX.Element {
  const { head, labels } = p.detail;
  // One more has the room of the line that would count it.
  const listed = labels.length === MOST_LABELS + 1 ? labels : labels.slice(0, MOST_LABELS);
  const card = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const tip = card.current?.closest<HTMLElement>('[data-chart-tooltip]');
    if (tip) fitLabels(tip);
  });
  const row = p.isLane ? { 'data-lane-row': '' } : { 'data-row': '' };
  return (
    <div className={cx(styles['detail'])} data-detail="" ref={card}>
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
        <div className={cx(styles['labels'])} data-labels={labels.length}>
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
        {/* `fitLabels` writes it. */}
        <span data-labels-more="" />
        <CopyHint />
      </div>
    </div>
  );
}
