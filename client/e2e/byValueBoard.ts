/**
 * The board of `e2e:colour-by-value` and `golden:bargauge-by-value` (#422 part E; T28-004, T30-002): queues whose bars are in
 * the colour of their value, in each mode, beside a bar with a colour of its own, one with a scale of its own and one that
 * thresholds judge.
 */
import type { PanelInput } from './boardApi.ts';

export const QUEUES: Readonly<Record<string, Readonly<Record<string, number>>>> = {
  queues: { billing: 100, checkout: 72, ingest: 46, mail: 3, search: 24 },
};
const over = (name: string, set: object) => ({ match: { by: 'name', name }, set });
export const BY_VALUE = { colour: { mode: 'value' } };
const at = (i: number, title: string, options: object, fields?: object): PanelInput => ({
  id: `p-${String(i)}`,
  title,
  text: 'queues',
  grid: [6 * ((i - 1) % 2), 7 * Math.floor((i - 1) / 2), 6, 7],
  vis: {
    kind: 'bargauge',
    legendFormat: '{{service}}',
    options: { sort: 'label', min: 0, max: 100, ...options },
    ...(fields === undefined ? {} : { fields }),
  },
});

export const QUEUE_PANELS: readonly PanelInput[] = [
  at(1, 'Basic', { mode: 'basic' }, { defaults: BY_VALUE }),
  at(2, 'Gradient', { mode: 'gradient' }, { defaults: BY_VALUE }),
  at(3, 'Segments', { mode: 'lcd', orientation: 'vertical' }, { defaults: BY_VALUE }),
  at(
    4,
    'Mixed',
    { mode: 'basic' },
    {
      defaults: BY_VALUE,
      overrides: [
        over('checkout', { colour: { mode: 'fixed', token: 'series-1' } }),
        over('mail', { max: 4 }),
        over('search', {
          thresholds: {
            direction: 'above',
            steps: [{ value: 20, state: 'failing', label: '' }],
          },
        }),
      ],
    },
  ),
];
/** Without a colour yet. */
export const PLAIN_QUEUES: PanelInput = at(1, 'Queues', { mode: 'basic' });
