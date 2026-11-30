/**
 * The bar gauge gallery's entries (#415; T22 §4.7.11, VIZ-069, VIZ-101): `bargauge-lcd`, 2 000
 * hosts' disk usage in percent with watch 80 and failing 90, worst first, in LCD mode (also the
 * case of `bench:frame-gallery` `bargauge-2000`); `bargauge-gradient`, twelve hosts on the
 * threshold ramp, and `bargauge-gradient-vertical`, the same hosts as columns in their series
 * colours (no thresholds).
 */
import type { ExploreResult } from '../vis/autovis';
import { bargaugeModel, type BargaugeModel } from '../vis/bargauge';
import type { Thresholds } from '../vis/thresholds';
import type { VisOptions } from '../api/types';
import { t } from '../i18n/t';
import { DISK_THRESHOLDS, diskHosts } from './gaugeSynth';

export type GaugeGalleryId = 'bargauge-lcd' | 'bargauge-gradient' | 'bargauge-gradient-vertical';
export type GaugeGalleryPage = 'bargauge-lcd' | 'bargauge-gradient';

export interface GaugeGalleryEntry {
  readonly id: GaugeGalleryId;
  readonly title: string;
  readonly model: BargaugeModel;
  /** The cell's size class. */
  readonly size: 'lcd' | 'small';
}

function model(
  r: ExploreResult,
  title: string,
  options: VisOptions,
  thresholds: Thresholds | null,
): BargaugeModel {
  if (r.kind === 'string') throw new Error('a gallery bar gauge needs series');
  return bargaugeModel(r, { title, unit: { kind: 'percent' }, options, thresholds });
}

/** Twelve hosts: two failing, two at watch, the rest spread over 12–78 %. */
const TWELVE = { 3: 96, 7: 91, 5: 84, 10: 81 } as const;

/** The entries of `page`, in order. */
export function galleryGauges(page: GaugeGalleryPage): GaugeGalleryEntry[] {
  if (page === 'bargauge-lcd') {
    const title = t('gaugeGallery.lcd');
    const hot = { 17: 97, 404: 93, 1210: 91, 33: 86, 777: 83, 1999: 82 };
    return [
      {
        id: 'bargauge-lcd',
        title,
        size: 'lcd',
        model: model(diskHosts(2000, hot), title, { mode: 'lcd', sort: 'worst' }, DISK_THRESHOLDS),
      },
    ];
  }
  const title = t('gaugeGallery.gradient');
  const vertical = t('gaugeGallery.vertical');
  return [
    {
      id: 'bargauge-gradient',
      title,
      size: 'small',
      model: model(diskHosts(12, TWELVE), title, { mode: 'gradient' }, DISK_THRESHOLDS),
    },
    {
      id: 'bargauge-gradient-vertical',
      title: vertical,
      size: 'small',
      model: model(
        diskHosts(12, TWELVE),
        vertical,
        { mode: 'gradient', orientation: 'vertical', sort: 'label' },
        null,
      ),
    },
  ];
}
