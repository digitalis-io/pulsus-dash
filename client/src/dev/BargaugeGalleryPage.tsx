/**
 * The bar gauge gallery (development and stub builds only; #415; VIZ-069): `?page=bargauge-lcd`
 * and `?page=bargauge-gradient` (`galleryGauges.ts`), each gauge the board's `BarGaugeChart` in a
 * panel-like cell, the pages of `golden:gallery` and `golden:interim-gallery` and the case of
 * `bench:frame-gallery` `bargauge-2000`.
 */
import type { JSX } from 'react';
import { useLocation } from 'react-router';
import { BarGaugeChart } from '../charts/BarGaugeChart';
import { t } from '../i18n/t';
import { cx } from '../kit/cx';
import { usePageTitle } from '../shell/PageTitle';
import { galleryGauges, type GaugeGalleryPage } from './galleryGauges';
import styles from './WidgetGalleryPage.module.css';
import own from './BargaugeGalleryPage.module.css';

const noop = (): void => undefined;

export function BargaugeGalleryPage(): JSX.Element {
  usePageTitle(t('gaugeGallery.title'));
  const page = new URLSearchParams(useLocation().search).get('page');
  const which: GaugeGalleryPage =
    page === 'bargauge-gradient' ? 'bargauge-gradient' : 'bargauge-lcd';
  return (
    <div className={cx(styles['page'])}>
      <p className={cx(styles['intro'])}>{t('gaugeGallery.intro')}</p>
      <div className={cx(own['grid'])}>
        {galleryGauges(which).map((e) => (
          <section key={e.id} className={cx(own['cell'])} data-gauge-gallery={e.id}>
            <h2>{e.title}</h2>
            <div className={cx(own['body'], own[e.size])}>
              <BarGaugeChart model={e.model} title={e.title} onNarrow={noop} />
            </div>
          </section>
        ))}
      </div>
    </div>
  );
}
