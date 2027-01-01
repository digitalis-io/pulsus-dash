/**
 * The volume of the log page (SRF-033): how many lines there are, of which level, and when. A level of the legend is a
 * button that filters by it.
 */
import { useMemo, useRef, type JSX } from 'react';
import { ChartFrame } from '../../../charts/ChartFrame';
import { useView3dSlot, View3dSlotContext } from '../../../charts/view3dSlot';
import type { LogLevel } from '../../../data/logFrame';
import type { VolumeResult } from '../../../data/decode';
import { emptyVolume, VOLUME_STACK, volumePlan } from '../../../explore/logsRun';
import { countText, shortCount } from '../../../explore/logs/rail';
import { errorView } from '../../../explore/statusText';
import { useDelayedFlag } from '../../../explore/useDelayedFlag';
import type { LogsVolume } from '../../../explore/useLogsVolume';
import { tl } from '../../../i18n/messages.logPage';
import { t } from '../../../i18n/t';
import type { InspectOrigin } from '../../../inspector/types';
import { useChartInspect } from '../../../inspector/useChartInspect';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { Icon } from '../../../kit/Icon';
import { Section } from '../../../kit/Section';
import { HUES } from '../browse/hues';
import { LEVEL_NAME } from '../../../logs/levels';
import { View3dTool } from '../../../panels/View3DButton';
import { useFollowing } from '../../../state/followWindow';
import { CompletenessNotice } from '../CompletenessNotice';
import { NothingToDraw } from '../NothingToDraw';
import { SHIMMER_DELAY_MS } from '../ResultCard';
import explore from '../Explore.module.css';
import styles from './LogResults.module.css';

/** “1.9k”: with many levels there is no room for more. */
const COMPACT = new Intl.NumberFormat('en-GB', { notation: 'compact', maximumFractionDigits: 1 });
const compact = (n: number): string => COMPACT.format(n).toLowerCase();

export interface LogVolumeCardProps {
  /** Explore's query: the Inspector's origin (T25 §5). */
  readonly q: string;
  readonly volume: LogsVolume;
  /** The lines are there: their own failure isn't told twice. */
  readonly showError: boolean;
  readonly onNarrow: () => void;
  /** Null where no field holds the level. */
  readonly onLevel: ((level: LogLevel) => void) | null;
}

/** Lines of each level, the gravest first. The first step ends where the range begins, so its lines are none of it. */
function levelsOf(v: VolumeResult): readonly { readonly level: LogLevel; readonly n: number }[] {
  const of = new Map<string, number>();
  for (const s of v.series) {
    const level = s.labels['level'] ?? 'unknown';
    let n = of.get(level) ?? 0;
    for (const x of s.values.subarray(1)) if (x > 0) n += x;
    of.set(level, n);
  }
  return VOLUME_STACK.flatMap((level) => {
    const n = Math.round(of.get(level) ?? 0);
    return n > 0 ? [{ level, n }] : [];
  });
}

export function LogVolumeCard({
  q,
  volume,
  showError,
  onNarrow,
  onLevel,
}: LogVolumeCardProps): JSX.Element {
  const { shown } = volume;
  const [entry3d, slot3d] = useView3dSlot();
  const card = useRef<HTMLElement>(null);
  // A refresh over a shown volume stays quiet: the chart follows it (no shimmer).
  const quiet = useFollowing() && shown !== null;
  const shimmer = useDelayedFlag(volume.fetching && !quiet, SHIMMER_DELAY_MS);
  const plan = useMemo(() => (shown === null ? null : volumePlan(shown)), [shown]);
  const levels = useMemo(() => (shown === null ? [] : levelsOf(shown)), [shown]);
  const total = levels.reduce((n, l) => n + l.n, 0);
  const view = showError ? errorView(volume.error, []) : null;
  const title = plan?.spec.title ?? t('explore.logs.volume.card');
  const unit = plan?.spec.unit ?? null;
  const origin = useMemo<Omit<InspectOrigin, 'window'>>(
    () => ({
      surface: 'explore',
      panelId: null,
      title,
      query: q === '' ? null : { lang: 'logql', text: q },
      unit,
    }),
    [q, title, unit],
  );
  const inspect = useChartInspect(origin);
  // No line in the range: no level, or only zeros.
  const none = shown !== null && emptyVolume(shown);
  return (
    <Section
      hue={HUES.result}
      isFilled
      isPadded
      ref={card}
      title={t('explore.logs.volume.card')}
      aria-label={t('explore.logs.volume.card')}
      data-volume=""
      data-old={volume.old ? '' : undefined}
      count={
        volume.old && !volume.fetching
          ? tl('volume.old')
          : shown !== null &&
            !none &&
            (total === 1 ? tl('volume.total.one') : tl('volume.total', { n: countText(total) }))
      }
      actions={
        <>
          <ul className={cx(styles['legend'])} data-levels="">
            {levels.map(({ level, n }) => {
              const name = t(LEVEL_NAME[level]);
              const words = (
                <>
                  <i aria-hidden="true" data-level={level} />
                  {name}
                  <span className={cx(styles['srOnly'])}> </span>
                  <span className={cx(styles['number'])}>
                    {levels.length > 4 ? compact(n) : shortCount(n)}
                  </span>
                </>
              );
              return (
                <li key={level}>
                  {onLevel === null || level === 'unknown' ? (
                    <span className={cx(styles['level'])}>{words}</span>
                  ) : (
                    <button
                      type="button"
                      className={cx(styles['level'])}
                      onClick={() => {
                        onLevel(level);
                      }}
                    >
                      <span className={cx(styles['srOnly'])}>{tl('volume.only')}</span>
                      {words}
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
          <View3dTool entry={entry3d} aria-label={t('chart.view3d')} origin={() => card.current} />
        </>
      }
    >
      <div className={cx(styles['volume'])}>
        {shown !== null && (
          <CompletenessNotice completeness={shown.completeness} onNarrow={onNarrow} />
        )}
        {view !== null && (
          <p role="alert" className={cx(explore['cardAlert'])}>
            <Icon name="info" />
            <span>{t('explore.logs.volume.failed', { message: view.text })}</span>
            {view.narrow && (
              <Button variant="ghost" onPress={onNarrow}>
                {t('explore.narrow')}
              </Button>
            )}
          </p>
        )}
        <div className={cx(explore['chartHost'], styles['chart'])} aria-busy={shimmer}>
          {shimmer && <div className={cx(explore['shimmer'])} aria-hidden="true" data-shimmer="" />}
          {none && (
            <NothingToDraw why="series" settled={volume.settled} fetching={volume.fetching} />
          )}
          {plan !== null && !none && (
            <View3dSlotContext.Provider value={slot3d}>
              <ChartFrame
                spec={plan.spec}
                data={plan.data}
                fetching={volume.fetching}
                plainTooltip
                {...inspect}
              />
            </View3dSlotContext.Provider>
          )}
        </div>
      </div>
    </Section>
  );
}
