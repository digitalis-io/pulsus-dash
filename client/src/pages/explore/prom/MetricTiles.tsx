/** The first metrics that fit, large, as long as the query has none (T09 §4.9). Each will have its small chart. */
import type { JSX } from 'react';
import type { Metric } from '../../../explore/prom/metrics';
import { count, tq, typeWords } from '../../../i18n/messages.promPage';
import { cx } from '../../../kit/cx';
import styles from './PromPage.module.css';
import { TypeIcon } from './TypeIcon';

const TILES = 8;

export interface MetricTilesProps {
  readonly metrics: readonly Metric[];
  /** How many fit what was chosen; null while nothing was. */
  readonly fit: number | null;
  readonly onChoose: (m: Metric) => void;
}

export function MetricTiles({ metrics, fit, onChoose }: MetricTilesProps): JSX.Element {
  return (
    <section className={cx(styles['tiles'])} aria-label={tq('metrics')}>
      <p>
        {fit === null ? (
          tq('start')
        ) : fit === 0 ? (
          tq('pick.none')
        ) : (
          <>
            <b>{fit === 1 ? tq('pick.one') : tq('pick.n', { n: count(fit) })}</b> {tq('pick.fit')}
          </>
        )}
      </p>
      <ul>
        {metrics.slice(0, TILES).map((m) => (
          <li key={m.name}>
            <button
              type="button"
              className={cx(styles['tile'])}
              data-type={m.type}
              onClick={() => {
                onChoose(m);
              }}
            >
              <span className={cx(styles['tileHead'])}>
                <TypeIcon type={m.type} />
                <span className={cx(styles['tileName'])}>{m.name}</span>
              </span>
              <span className={cx(styles['tileHelp'])}>
                {m.help === '' ? typeWords(m.type).about : m.help}
              </span>
              <span className={cx(styles['tileFoot'])}>
                {typeWords(m.type).name}
                {m.series !== null && (
                  <span>
                    {m.series === 1
                      ? tq('metrics.series.one')
                      : tq('metrics.series', { n: count(m.series) })}
                  </span>
                )}
              </span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
