/**
 * The gallery's pies (#175; T22 §10.5, VIZ-069): `pie-six`, six large parts with patterns 0…5;
 * `pie-small`, 90, 6, 1.5, 1, 1 and 0.5 in a pie of 60 px radius, whose four thin wedges merge into
 * `other (4)`; and `pie-guard`, a pie of nine parts drawn as bars with its notice. Kept apart from
 * `gallery.ts`, whose entries the engine-fixture generator loads.
 */
import { t } from '../i18n/t';
import type { BarchartModel } from '../vis/barchart';
import { piePlan, type PieModel } from '../vis/pie';
import { instant, PIE_NINE, PIE_SIX, PIE_SMALL, type InstantSpec } from './categorySynth';

export type PieGalleryEntry =
  | { readonly id: 'pie-six' | 'pie-small'; readonly kind: 'pie'; readonly model: PieModel }
  | {
      readonly id: 'pie-guard';
      readonly kind: 'bars';
      readonly model: BarchartModel;
      readonly notice: string;
    };

function plan(specs: readonly InstantSpec[], title: string, donut: boolean) {
  const r = instant(specs);
  if (r.kind === 'string') throw new Error('a gallery pie needs series');
  return piePlan(r, {
    title,
    unit: { kind: 'none' },
    options: { donut },
    thresholds: null,
    legendFormat: null,
  });
}

/** The three entries in table order. */
export function galleryPies(): PieGalleryEntry[] {
  const six = plan(PIE_SIX, t('gallery.pieSix'), false);
  const small = plan(PIE_SMALL, t('gallery.pieSmall'), true);
  const guard = plan(PIE_NINE, t('gallery.pieGuard'), false);
  if (six.kind !== 'pie' || small.kind !== 'pie' || guard.kind !== 'bars') {
    throw new Error('the gallery pies are planned as their pages say');
  }
  return [
    { id: 'pie-six', kind: 'pie', model: six.model },
    { id: 'pie-small', kind: 'pie', model: small.model },
    { id: 'pie-guard', kind: 'bars', model: guard.model, notice: guard.notice },
  ];
}
