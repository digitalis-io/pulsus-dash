/** The steps that the log page's tests share: a page with a scripted API, its box, its fields and its query. */
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { expect } from 'vitest';
import {
  fieldsAnswer,
  flush,
  logsUrl,
  openLogs,
  page,
  ready,
  rowsOf,
  scriptedLogsPageApi,
  volumeAnswer,
} from './logsPageKit';

export type Opened = Awaited<ReturnType<typeof open>>;

/** The page with a scripted API; `answered` with lines, volume and fields. */
export async function open(
  q: string | undefined,
  answered = true,
  abs?: string,
  places: readonly string[] = ['a', 'shop'],
) {
  const s = scriptedLogsPageApi();
  s.api.logLabels = () => Promise.resolve({ values: ['app', 'pod', 'level'] } as never);
  s.api.logLabelValues = (_t, name) =>
    Promise.resolve({ values: name === 'app' ? places : [] } as never);
  const r = openLogs(logsUrl(q, '', 'demo', abs), { api: s.api });
  await ready();
  const all = { ...s, ...r };
  if (q !== undefined && answered) await answer(all);
  return all;
}

/** Answers the newest read of each kind. */
export async function answer(
  s: Pick<Opened, 'logs' | 'volume' | 'fields'>,
  fields = fieldsAnswer(),
) {
  const n = s.fields.length;
  await waitFor(() => {
    expect(s.logs.length).toBeGreaterThan(0);
  });
  await s.logs.at(-1)?.resolve(page(rowsOf(3)));
  await s.volume.at(-1)?.resolve(volumeAnswer());
  await waitFor(() => {
    expect(s.fields.length).toBeGreaterThan(n);
  });
  await s.fields.at(-1)?.resolve(fields);
}

export const box = () =>
  screen.getByRole<HTMLInputElement>('combobox', { name: 'Search the logs' });
export const type = (value: string) => {
  fireEvent.change(box(), { target: { value, selectionStart: value.length } });
};
export const enter = async () => {
  fireEvent.keyDown(box(), { key: 'Enter' });
  await flush();
};
export const queryOf = (s: Pick<Opened, 'router'>) =>
  new URLSearchParams(s.router.state.location.search).get('q');
export const press = async (name: string | RegExp, within_: HTMLElement = document.body) => {
  fireEvent.click(within(within_).getByRole('button', { name }));
  await flush();
};
export const grid = () => screen.getByRole('grid', { name: 'Fields and their values' });
/** The head of a field with `n` values. */
export const head = (field: string, n: string) =>
  new RegExp(`^${field} ?, values: *${n.replace('+', '\\+')}$`);
export const chips = () =>
  [...document.querySelectorAll('[data-log-chips] li')].map((c) => c.textContent);
/** The empty row that is always there. */
export const newText = () => {
  const field = document.querySelector<HTMLInputElement>('input[data-line-new]');
  if (field === null) throw new Error('no empty row');
  return field;
};
/** The rows of texts in the lines, in words, without the empty one. */
export const lines = () =>
  [...document.querySelectorAll('[data-line]:not([data-blank])')].map((r) =>
    (r.getAttribute('aria-label') ?? '').replace(/^\d+ of \d+, /, ''),
  );
export const undoKey = async (o: KeyboardEventInit = {}) => {
  fireEvent.keyDown(document.body, { key: 'z', ctrlKey: true, ...o });
  await flush();
};
