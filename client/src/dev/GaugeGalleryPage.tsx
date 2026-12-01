/**
 * The gauge and bullet gallery (development and stub builds only; #431; VIZ-069): `?page=` one of
 * `galleryGaugeTiles`'s pages, each a board-like cell with one `ChartFrame` over the plan's tiles:
 * the pages of `golden:gallery` and `golden:interim-gallery` and the `gauge-64` case of
 * `bench:frame-gallery`.
 */
import type { JSX } from 'react';
import { useLocation } from 'react-router';
import { ChartFrame } from '../charts/ChartFrame';
import { t } from '../i18n/t';
import { cx } from '../kit/cx';
import { usePageTitle } from '../shell/PageTitle';
import { GAUGE_TILE_PAGES, galleryGaugeTiles, type GaugeTilePage } from './galleryGaugeTiles';
import styles from './WidgetGalleryPage.module.css';
import own from './GaugeGalleryPage.module.css';

export function GaugeGalleryPage(): JSX.Element {
  usePageTitle(t('gaugeTiles.title'));
  const page = new URLSearchParams(useLocation().search).get('page');
  const which: GaugeTilePage = GAUGE_TILE_PAGES.find((p) => p === page) ?? 'gauge';
  return (
    <div className={cx(styles['page'])}>
      <p className={cx(styles['intro'])}>{t('gaugeTiles.intro')}</p>
      <div className={cx(own['grid'])}>
        {galleryGaugeTiles(which).map((e) => (
          <section key={e.id} className={cx(own['cell'])} data-gauge-tiles={e.id}>
            <h2>{e.title}</h2>
            <div className={cx(own['body'], own[e.size])}>
              <ChartFrame fill spec={e.spec} data={e.data} />
            </div>
          </section>
        ))}
      </div>
    </div>
  );
}
