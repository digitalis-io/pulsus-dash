/**
 * The chart gallery (development and stub builds only; plan #58 §4.5): every interim chart kind on
 * seeded synthetic data for the Context window, then the bar charts through `CategoryChart`
 * (plan #173 Part 2 §4.5), each with its own table flag for Shift+T (Part 3a), the stat tiles
 * (#174) and the pies (#175). The corpus of `golden:interim-gallery` and `golden:greyscale`.
 * `&bench=categories` shows only `barchart-cap`, 600 px wide with a 2 800 px category extent (200
 * bars), for `bench:frame-interim-categories`.
 */
import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useLocation } from 'react-router';
import { CategoryChart } from '../charts/CategoryChart';
import { ChartFrame } from '../charts/ChartFrame';
import { BOTTOM } from '../engine/canvas2d/layout';
import { t } from './t';
import { Card } from '../kit/Card';
import { cx } from '../kit/cx';
import { ContextSummary } from '../shell/ContextSummary';
import { usePageTitle } from '../shell/PageTitle';
import { useTimeContext } from '../state/useTimeContext';
import { size, space } from '../styles/tokens';
import styles from './GalleryPage.module.css';
import { GALLERY_SEED, galleryEntries, type GalleryId } from './gallery';

/**
 * Entries drawn after every other chart: a page added there leaves the pixel positions (and the
 * baselines) of the pages above it as they were.
 */
const LAST: ReadonlySet<GalleryId> = new Set(['line-alerts', 'line-mixed']);
import { galleryBarcharts, type BarchartGalleryEntry } from './galleryBars';
import { galleryPies, type PieGalleryEntry } from './galleryPies';
import { PieChart } from '../charts/PieChart';
import { BoxGallery } from './BoxGallery';
import { Gallery3d } from './Gallery3d';
import { galleryStats } from './galleryStats';

const NARROW = (): void => undefined;

/** The bench cell: 600 × (2 800 + the plot's top gap + the axis below) and the meter line. */
const BENCH_W = 600;
const BENCH_H = 2_800 + space['2'] + BOTTOM + size.control;

function BarchartCard({ e, bench }: { e: BarchartGalleryEntry; bench: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    // CSSOM, not inline styles (CSP style-src, T01-010).
    const el = ref.current;
    if (el === null || !bench) return;
    el.style.width = `${String(BENCH_W)}px`;
    el.style.height = `${String(BENCH_H)}px`;
  }, [bench]);
  const [table, setTable] = useState(false);
  return (
    <Card title={e.model.spec.title}>
      <div ref={ref} data-gallery-id={e.id} className={cx(styles['barchart'])}>
        <CategoryChart
          model={e.model}
          title={e.model.spec.title}
          onNarrow={NARROW}
          table={table}
          onTable={setTable}
        />
      </div>
    </Card>
  );
}

function PieCard({ e }: { e: PieGalleryEntry }) {
  const [table, setTable] = useState(false);
  return (
    <Card title={e.model.spec.title}>
      <div
        data-gallery-id={e.id}
        className={cx(e.id === 'pie-small' ? styles['pieSmall'] : styles['barchart'])}
      >
        {e.kind === 'pie' ? (
          <PieChart
            model={e.model}
            title={e.model.spec.title}
            onNarrow={NARROW}
            table={table}
            onTable={setTable}
          />
        ) : (
          <CategoryChart
            model={e.model}
            title={e.model.spec.title}
            onNarrow={NARROW}
            table={table}
            onTable={setTable}
            notice={e.notice}
          />
        )}
      </div>
    </Card>
  );
}

export function GalleryPage() {
  usePageTitle(t('gallery.title'));
  const { fromMs, toMs } = useTimeContext().window;
  const query = new URLSearchParams(useLocation().search);
  const bench = query.get('bench') === 'categories';
  // #69 Part 1: the 3D set (the 3D forms, the T27 overlay keys, the engine's text).
  const set3d = query.get('set') === '3d';
  // ADR-0100: the scenes of boxes.
  const setBoxes = query.get('set') === 'boxes';
  const entries = useMemo(() => galleryEntries({ fromMs, toMs }), [fromMs, toMs]);
  const bars = useMemo(() => galleryBarcharts(), []);
  const pies = useMemo(() => galleryPies(), []);
  const stats = useMemo(() => galleryStats({ fromMs, toMs }), [fromMs, toMs]);
  if (setBoxes) return <BoxGallery />;
  return (
    <div className={cx(styles['page'])}>
      <p className={cx(styles['intro'])}>{t('gallery.intro', { seed: GALLERY_SEED })}</p>
      <ContextSummary />
      {set3d && <Gallery3d />}
      <div className={cx(styles['charts'])} hidden={set3d}>
        {!bench &&
          !set3d &&
          entries
            .filter((e) => !LAST.has(e.id))
            .map((e) => (
              <Card key={e.id} title={e.spec.title}>
                <div data-gallery-id={e.id}>
                  <ChartFrame
                    spec={e.spec}
                    data={e.data}
                    {...(e.events === undefined ? {} : { events: e.events })}
                  />
                </div>
              </Card>
            ))}
        {!bench &&
          stats.map((e) => (
            <Card key={e.id} title={e.spec.title}>
              <div data-gallery-id={e.id} className={cx(styles['statGrid'])}>
                <ChartFrame fill spec={e.spec} data={e.data} />
              </div>
            </Card>
          ))}
        {bars
          .filter((e) => !set3d && (!bench || e.id === 'barchart-cap'))
          .map((e) => (
            <BarchartCard key={e.id} e={e} bench={bench} />
          ))}
        {!bench && pies.map((e) => <PieCard key={e.id} e={e} />)}
        {!bench &&
          !set3d &&
          entries
            .filter((e) => LAST.has(e.id))
            .map((e) => (
              <Card key={e.id} title={e.spec.title}>
                <div data-gallery-id={e.id}>
                  <ChartFrame
                    spec={e.spec}
                    data={e.data}
                    {...(e.events === undefined ? {} : { events: e.events })}
                  />
                </div>
              </Card>
            ))}
      </div>
    </div>
  );
}
