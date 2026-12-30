/**
 * The board of `e2e:own-thresholds` and `golden:gauge-percent` (#422; T28-003): disks in percent of the panel's Max, one of
 * its own size, one with thresholds of its own and one without a known size.
 */
import type { PanelInput } from './boardApi.ts';

export const DISKS: Readonly<Record<string, Readonly<Record<string, number>>>> = {
  disks: { archive: 450, cache: 450, spool: 60, tmp: 90 },
};
const step = (value: number, state: string) => ({ value, state, label: '' });
export const PERCENT = {
  direction: 'above',
  mode: 'percent',
  steps: [step(60, 'watch'), step(80, 'failing')],
};
const own = (name: string, set: object) => ({ match: { by: 'name', name }, set });
export const FIELDS = {
  overrides: [
    own('archive', { max: 1000 }),
    own('spool', { thresholds: { direction: 'above', steps: [step(50, 'degraded')] } }),
  ],
};
const NAMED = { legendFormat: '{{service}}' };
const at = (
  i: number,
  title: string,
  kind: string,
  more: object = {},
  options: object = { min: 0, max: 500 },
): PanelInput => ({
  id: `p-${String(i)}`,
  title,
  text: 'disks',
  grid: [6 * ((i - 1) % 2), 8 * Math.floor((i - 1) / 2), 6, 8],
  vis: { kind, ...NAMED, options: { sort: 'label', ...options }, ...more },
});

export const DISK_PANELS: readonly PanelInput[] = [
  at(
    1,
    'Dials',
    'gauge',
    { thresholds: PERCENT, fields: FIELDS },
    { min: 0, max: 500, layout: 'grid' },
  ),
  at(2, 'Bars', 'bargauge', { thresholds: PERCENT, fields: FIELDS }),
];
export const PLAIN: PanelInput = at(1, 'Disks', 'gauge', {}, { layout: 'grid' });
