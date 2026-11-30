/**
 * The state timeline gallery (development and stub builds only; #170, T21 §10): the entries of
 * `galleryStates.ts` through `StateTimelineChart`, each 720 CSS px wide. `?bench=states` shows only
 * `state-timeline-cap` for `bench:frame-interim-time-kinds`.
 */
import { useLayoutEffect, useMemo, useRef } from 'react';
import { useLocation } from 'react-router';
import { StateTimelineChart } from '../charts/StateTimelineChart';
import { t } from '../i18n/t';
import { Card } from '../kit/Card';
import { cx } from '../kit/cx';
import { InspectorHost } from '../inspector/host';
import { useChartInspect } from '../inspector/useChartInspect';
import { ContextSummary } from '../shell/ContextSummary';
import { usePageTitle } from '../shell/PageTitle';
import { useTimeContext } from '../state/useTimeContext';
import type { Completeness } from '../data/decode';
import styles from './GalleryPage.module.css';
import { GALLERY_SEED } from './gallery';
import { STATE_GALLERY_W, stateGalleryEntries, type StateGalleryEntry } from './galleryStates';

/** The gallery's data is complete: no key is ever marked vanished. */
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

function StateCard({ e }: { readonly e: StateGalleryEntry }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    // CSSOM, not inline styles (CSP style-src, T01-010).
    if (ref.current !== null) ref.current.style.width = `${String(STATE_GALLERY_W)}px`;
  }, []);
  const origin = useMemo(
    () => ({
      surface: 'board' as const,
      panelId: e.id,
      title: e.spec.title,
      query: { lang: 'promql' as const, text: 'state' },
      unit: e.spec.unit,
    }),
    [e],
  );
  const inspect = useChartInspect(origin);
  return (
    <Card title={e.spec.title}>
      <div ref={ref} data-gallery-id={e.id} className={cx(styles['states'])}>
        <StateTimelineChart
          spec={e.spec}
          data={e.data}
          completeness={COMPLETE}
          panelId={e.id}
          query="state"
          fill
          {...(inspect.onInspect === undefined ? {} : { onInspect: inspect.onInspect })}
          {...(inspect.onEmptyClick === undefined ? {} : { onEmptyClick: inspect.onEmptyClick })}
        />
      </div>
    </Card>
  );
}

export function StateGalleryPage() {
  usePageTitle(t('gallery.statesTitle'));
  const { fromMs, toMs } = useTimeContext().window;
  const bench = new URLSearchParams(useLocation().search).get('bench') === 'states';
  const entries = useMemo(() => stateGalleryEntries({ fromMs, toMs }), [fromMs, toMs]);
  return (
    <InspectorHost
      surface="board"
      filters={NO_FILTERS}
      originKey={ORIGIN_KEY}
      onEditQuery={NO_EDIT}
    >
      <div className={cx(styles['page'])} data-state-gallery="">
        <p className={cx(styles['intro'])}>{t('gallery.statesIntro', { seed: GALLERY_SEED })}</p>
        <ContextSummary />
        <div className={cx(styles['charts'])}>
          {entries
            .filter((e) => !bench || e.id === 'state-timeline-cap')
            .map((e) => (
              <StateCard key={e.id} e={e} />
            ))}
        </div>
      </div>
    </InspectorHost>
  );
}
