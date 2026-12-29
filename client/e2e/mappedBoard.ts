/**
 * The board of `e2e:field-mappings` and `golden:field-mappings` (#423; VIZ-141, T28-005): services that are up, down or
 * without data, with value mappings on a stat, a gauge, a bar gauge and a table. Its answers are made in the page's
 * route: one steady value for each name.
 */
import type { Page } from '@playwright/test';
import type { PanelInput } from './boardApi.ts';

type Value = number | null;
/** By the query's text: the names and their values. */
export const ANSWERS: Readonly<Record<string, Readonly<Record<string, Value>>>> = {
  up: { checkout: 1, cart: 0, search: null, payments: 1 },
  load: { checkout: 91, cart: 12, search: 55 },
  one: { cart: 0 },
  // Two thin slices, whose arcs are about 6 px in a pie some 200 px wide: what is under that joins `other (n)`.
  thin: { checkout: 60, cart: 25, search: 10, payments: 3, mail: 1.2, stock: 0.8 },
};

interface RangeBody {
  query: string;
  from: number;
  to: number;
  step_ms: number;
}

/** Answers every PromQL range query of `page` with the values of `answers`. */
export async function answerValues(page: Page, answers = ANSWERS): Promise<void> {
  await page.route('**/api/dash/v1/query/promql/range**', async (route) => {
    const { query, from, to, step_ms: step } = route.request().postDataJSON() as RangeBody;
    const start = Math.floor(from / step) * step;
    const end = Math.ceil(to / step) * step;
    const timestamps: number[] = [];
    for (let t = start; t <= end; t += step) timestamps.push(t);
    const frames = Object.entries(answers[query] ?? {}).map(([service, value], i) => ({
      key: (i + 1).toString(16).padStart(16, '0'),
      labels: { service },
      timestamps,
      values: timestamps.map(() => value),
    }));
    await route.fulfill({
      json: {
        planned: {
          query,
          expanded: query,
          bytes: query.length,
          value_type: 'matrix',
          rate_candidate: false,
          rate_applied: false,
          histogram: false,
          step_ms: step,
        },
        start,
        end,
        step,
        frames,
        completeness: { truncated: false, warnings: [], infos: [] },
      },
    });
  });
}

const state = (s: string) => ({ role: 'state', state: s });
export const UP_DOWN = [
  { match: { kind: 'value', value: 1 }, text: 'UP', colour: state('ok') },
  { match: { kind: 'value', value: 0 }, text: 'DOWN', colour: state('failing') },
];
const LOAD = [
  { match: { kind: 'range', gte: 90 }, text: 'Overloaded', colour: state('failing') },
  { match: { kind: 'range', lt: 20 }, text: 'Idle', colour: { role: 'series', index: 0 } },
];
const NAMED = { legendFormat: '{{service}}' };

export const PANELS: readonly PanelInput[] = [
  {
    id: 'p-1',
    title: 'Services',
    text: 'up',
    grid: [0, 0, 6, 8],
    vis: {
      kind: 'stat',
      ...NAMED,
      options: { layout: 'grid', textMode: 'valueAndName', sort: 'label' },
      fields: { defaults: { mappings: UP_DOWN, noValue: 'no data' } },
    },
  },
  {
    id: 'p-2',
    title: 'Table',
    text: 'up',
    grid: [6, 0, 6, 8],
    vis: {
      kind: 'table',
      ...NAMED,
      fields: {
        overrides: [
          { match: { by: 'name', name: 'Last' }, set: { mappings: UP_DOWN, noValue: 'no data' } },
          {
            match: { by: 'name', name: 'service' },
            set: {
              mappings: [
                {
                  match: { kind: 'regex', pattern: 'pay.*' },
                  text: 'Payments',
                  colour: { role: 'series', index: 6 },
                },
              ],
            },
          },
        ],
      },
    },
  },
  {
    id: 'p-3',
    title: 'Load',
    text: 'load',
    grid: [0, 8, 6, 8],
    vis: {
      kind: 'bargauge',
      ...NAMED,
      unit: { id: 'percent' },
      options: { mode: 'lcd', sort: 'worst' },
      fields: { defaults: { mappings: LOAD } },
    },
  },
  {
    id: 'p-4',
    title: 'Dial',
    text: 'one',
    grid: [6, 8, 6, 8],
    vis: { kind: 'gauge', ...NAMED, fields: { defaults: { mappings: UP_DOWN } } },
  },
];

/** Two pies whose values read as a sentence, beside short names (T28-005: the name comes first). */
const LONG = [
  {
    match: { kind: 'range', gte: 50 },
    text: 'Overloaded: scale the service out before the evening peak',
    colour: state('degraded'),
  },
  { match: { kind: 'range', lt: 20 }, text: 'Idle', colour: { role: 'series', index: 0 } },
];
const SLICES = {
  text: 'load',
  vis: { kind: 'pie', ...NAMED, unit: { id: 'percent' }, fields: { defaults: { mappings: LONG } } },
} as const;
export const LONG_PANELS: readonly PanelInput[] = [
  { id: 'p-1', title: 'Slices', grid: [0, 0, 4, 7], ...SLICES },
  { id: 'p-2', title: 'Wide', grid: [4, 0, 8, 7], ...SLICES },
];

/** Pies with thin slices, with and without long texts, in panels a third and a quarter of the board wide. */
const THIN = { text: 'thin', vis: { kind: 'pie', ...NAMED } } as const;
const THIN_LONG = {
  text: 'thin',
  vis: { ...THIN.vis, fields: { defaults: { mappings: LONG } } },
} as const;
export const THIN_PANELS: readonly PanelInput[] = [
  { id: 'p-1', title: 'Long third', grid: [0, 0, 4, 8], ...THIN_LONG },
  { id: 'p-2', title: 'Plain third', grid: [4, 0, 4, 8], ...THIN },
  { id: 'p-3', title: 'Long low', grid: [8, 0, 4, 5], ...THIN_LONG },
  { id: 'p-4', title: 'Long quarter', grid: [0, 8, 3, 8], ...THIN_LONG },
  { id: 'p-5', title: 'Plain quarter', grid: [3, 8, 3, 8], ...THIN },
  { id: 'p-6', title: 'Plain wide', grid: [6, 8, 6, 8], ...THIN },
];
