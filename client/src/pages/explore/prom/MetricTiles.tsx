/** The first metrics that fit, large, each with its small chart, as long as the query has none (T09 §4.9). */
import { useId, useMemo, type JSX } from 'react';
import { chartName, type Metric } from '../../../explore/prom/metrics';
import { usePreview, useWant, type Previews } from '../../../explore/prom/usePreviews';
import { count, tq, typeWords } from '../../../i18n/messages.promPage';
import { cx } from '../../../kit/cx';
import { panelCard } from '../../../kit/panelCard';
import { MiniLine } from '../browse/MiniLine';
import { Tip, useTip } from '../browse/Tip';
import styles from './PromPage.module.css';
import { chartWords } from './smallChart';
import { TypeIcon } from './TypeIcon';

const TILES = 8;

export interface MetricTilesProps {
  readonly metrics: readonly Metric[];
  /** How many fit what was chosen; null while nothing was. */
  readonly fit: number | null;
  readonly previews: Previews;
  readonly onChoose: (m: Metric) => void;
}

export function MetricTiles({ metrics, fit, previews, onChoose }: MetricTilesProps): JSX.Element {
  const shown = useMemo(() => metrics.slice(0, TILES), [metrics]);
  useWant(
    previews,
    'tiles',
    useMemo(() => shown.map(chartName), [shown]),
  );
  const tip = useTip();
  return (
    <section className={cx(styles['tiles'])} aria-label={tq('metrics')} {...tip.on}>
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
        {shown.map((m) => (
          <li key={m.name}>
            <Tile m={m} previews={previews} onChoose={onChoose} />
          </li>
        ))}
      </ul>
      <Tip tip={tip.tip} />
    </section>
  );
}

function Tile({
  m,
  previews,
  onChoose,
}: {
  readonly m: Metric;
  readonly previews: Previews;
  readonly onChoose: (m: Metric) => void;
}): JSX.Element {
  const chart = usePreview(previews, chartName(m));
  const id = useId();
  const type = typeWords(m.type);
  const about = [m.help, chartWords(m, chart)].filter((s) => s !== '').join('\n');
  return (
    <>
      <button
        type="button"
        className={cx(panelCard, styles['tile'])}
        data-type={m.type}
        aria-label={tq('metrics.row', { name: m.name, type: type.name.toLowerCase() })}
        aria-describedby={id}
        onClick={() => {
          onChoose(m);
        }}
      >
        {/* What it says is said of all of it, also when the keys are on it. */}
        <span className={cx(styles['tileAll'])} data-tip-title={m.name} data-tip={about}>
          <span className={cx(styles['tileHead'])}>
            <TypeIcon type={m.type} />
            <span className={cx(styles['tileName'])}>{m.name}</span>
          </span>
          {/* Its room is there before it is. */}
          <span className={cx(styles['tileChart'])}>
            {chart?.points != null ? (
              <MiniLine points={chart.points} filled />
            ) : (
              // Nothing is said while it is on its way.
              chart !== null && (
                <span className={cx(styles['tileHelp'])}>
                  {m.help === '' ? type.about : m.help}
                </span>
              )
            )}
          </span>
        </span>
      </button>
      <span id={id} hidden>
        {about}
      </span>
    </>
  );
}
