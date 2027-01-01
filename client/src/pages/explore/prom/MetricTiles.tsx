/** The first metrics that fit, each a small panel with its chart, as long as the query has none (T09 §4.9). They scroll. */
import { useCallback, useId, useLayoutEffect, useMemo, useRef, useState, type JSX } from 'react';
import { chartName, type Metric } from '../../../explore/prom/metrics';
import { cutsOf, marked } from '../../../explore/prom/names';
import { usePreview, useWant, type Previews } from '../../../explore/prom/usePreviews';
import { count, tq, typeWords } from '../../../i18n/messages.promPage';
import { cx } from '../../../kit/cx';
import { panelCard } from '../../../kit/panelCard';
import browse from '../browse/browse.module.css';
import { CutName } from '../browse/CutName';
import { MiniLine } from '../browse/MiniLine';
import { Tip, useTip } from '../browse/Tip';
import styles from './PromPage.module.css';
import { chartWords } from './smallChart';
import { TypeIcon } from './TypeIcon';

/** About as many letters of a name show on one. */
const ROOM = 26;

export interface MetricTilesProps {
  readonly metrics: readonly Metric[];
  /** How many fit what was chosen; null while nothing was. */
  readonly fit: number | null;
  readonly previews: Previews;
  readonly onChoose: (m: Metric) => void;
}

export function MetricTiles({
  metrics: shown,
  fit,
  previews,
  onChoose,
}: MetricTilesProps): JSX.Element {
  const list = useRef<HTMLUListElement>(null);
  const [inSight, setInSight] = useState(0);
  // Only those that are in sight are read.
  const look = useCallback(() => {
    const ul = list.current;
    if (ul === null) return;
    const end = Math.min(ul.getBoundingClientRect().bottom, window.innerHeight);
    setInSight([...ul.children].filter((li) => li.getBoundingClientRect().top <= end).length);
  }, []);
  useLayoutEffect(() => {
    look();
    window.addEventListener('resize', look);
    // Of the list, or of the page where that is what scrolls.
    window.addEventListener('scroll', look, { capture: true, passive: true });
    return () => {
      window.removeEventListener('resize', look);
      window.removeEventListener('scroll', look, { capture: true });
    };
  }, [look, shown]);
  useWant(
    previews,
    'tiles',
    useMemo(() => shown.slice(0, inSight).map(chartName), [shown, inSight]),
  );
  const cuts = useMemo(
    () =>
      cutsOf(
        shown.map((m) => m.name),
        ROOM,
      ),
    [shown],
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
      <ul ref={list}>
        {shown.map((m) => (
          <li key={m.name}>
            <Tile m={m} cut={cuts.get(m.name)} previews={previews} onChoose={onChoose} />
          </li>
        ))}
      </ul>
      <Tip tip={tip.tip} />
    </section>
  );
}

function Tile({
  m,
  cut,
  previews,
  onChoose,
}: {
  readonly m: Metric;
  readonly cut: number | undefined;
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
            <span className={cx(styles['tileName'], browse['twoParts'])}>
              <CutName pieces={marked(m.name, '')} at={cut} />
            </span>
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
