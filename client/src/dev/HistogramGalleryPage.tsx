/**
 * The histogram gallery (development and stub builds only; #208, T21 §10 H9, H22, H25): the entries
 * of `galleryHistograms.ts` through `HistogramChart` (the panel worker, the frame, the legend and
 * the meter), each `HISTOGRAM_GALLERY_W` CSS px wide, inside an Inspector host so a bin opens its
 * Inspector as on a board. `golden:interim-gallery`, `golden:greyscale` and `e2e:hist-inspect` run
 * on it.
 */
import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { HistogramChart } from '../charts/HistogramChart';
import { t } from '../i18n/t';
import { InspectorHost } from '../inspector/host';
import { Card } from '../kit/Card';
import { cx } from '../kit/cx';
import { ContextSummary } from '../shell/ContextSummary';
import { usePageTitle } from '../shell/PageTitle';
import { useTimeContext } from '../state/useTimeContext';
import type { Completeness } from '../data/decode';
import styles from './GalleryPage.module.css';
import { GALLERY_SEED } from './gallery';
import {
  HISTOGRAM_GALLERY_W,
  histogramGalleryEntries,
  type HistogramGalleryEntry,
} from './galleryHistograms';

const COMPLETE: Completeness = Object.freeze({
  truncated: false,
  warnings: [],
  infos: [],
  queryId: null,
  dataAgeMs: null,
  readCache: null,
  readCacheThroughMs: null,
});

const NO_FILTERS: readonly never[] = [];
const NO_EDIT = (): void => undefined;
const ORIGIN_KEY = (panelId: string | null): string | null => panelId;

function HistogramCard({ e }: { readonly e: HistogramGalleryEntry }) {
  const ref = useRef<HTMLDivElement>(null);
  // Shift+T flips the table, as on a board panel.
  const [table, setTable] = useState(false);
  useLayoutEffect(() => {
    // CSSOM, not inline styles (CSP style-src, T01-010).
    if (ref.current !== null) ref.current.style.width = `${String(HISTOGRAM_GALLERY_W)}px`;
  }, []);
  const origin = useMemo(
    () => ({
      surface: 'board' as const,
      panelId: e.id,
      title: e.spec.title,
      query: { lang: 'promql' as const, text: 'histogram' },
      unit: e.spec.unit,
    }),
    [e],
  );
  return (
    <Card title={e.spec.title}>
      <div
        ref={ref}
        data-gallery-id={e.id}
        data-panel-id={e.id}
        className={cx(styles['histogram'])}
      >
        <HistogramChart
          panelId={e.id}
          spec={e.spec}
          options={e.options}
          series={e.series}
          source="range"
          query={COMPLETE}
          origin={origin}
          table={table}
          onTable={setTable}
        />
      </div>
    </Card>
  );
}

export function HistogramGalleryPage() {
  usePageTitle(t('gallery.histogramsTitle'));
  const { fromMs, toMs } = useTimeContext().window;
  const entries = useMemo(
    () => histogramGalleryEntries({ fromMs, toMs }, GALLERY_SEED),
    [fromMs, toMs],
  );
  return (
    <InspectorHost
      surface="board"
      filters={NO_FILTERS}
      originKey={ORIGIN_KEY}
      onEditQuery={NO_EDIT}
    >
      <div className={cx(styles['page'])} data-histogram-gallery="">
        <p className={cx(styles['intro'])}>
          {t('gallery.histogramsIntro', { seed: GALLERY_SEED })}
        </p>
        <ContextSummary />
        <div className={cx(styles['charts'])}>
          {entries.map((e) => (
            <HistogramCard key={e.id} e={e} />
          ))}
        </div>
      </div>
    </InspectorHost>
  );
}
