/**
 * #826: a board whose first request for a variable's values is refused (429 `busy`) shows its panels
 * within seconds: until then they say "Loading", never "Set a value for …".
 */
import { screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { StubApi } from '../../api/StubApi';
import { ApiError, type BoardVariable } from '../../api/types';
import { resetQueryLanguages } from '../../boards/useQueryLanguage';
import { openBoard, ready, reqs, show } from '../../test/boardPanelKit';
import { panel, panelOf, stubBoard } from '../../test/boardTestKit';
import { fakeEditorSource } from '../../test/fakeEditor';
import { installIntersectionObserver } from '../../test/fakeIntersectionObserver';
import { F } from '../../test/fakePromSource';
import { installResizeObserver } from '../../test/fakeResizeObserver';
import { seedWith } from '../../test/seeds';

vi.mock('../../editor/editor', () => import('../../test/fakeEditor'));

const variable = (name: string, text: string): BoardVariable => ({
  name,
  label: name,
  kind: 'query',
  query: { lang: 'promql', text },
  multi: false,
  includeAll: false,
  sort: 'none',
  refresh: 'load',
});

beforeEach(() => {
  installResizeObserver();
  installIntersectionObserver();
  resetQueryLanguages();
  fakeEditorSource.data = F;
  vi.spyOn(Math, 'random').mockReturnValue(0);
});
afterEach(() => {
  vi.restoreAllMocks();
});

it('unit:busy-retry: a refused variable does not block the panels that use it', async () => {
  const asked: string[] = [];
  vi.spyOn(StubApi.prototype, 'variableValues').mockImplementation((_t, req) => {
    asked.push(req.query);
    if (asked.length === 1) return Promise.reject(new ApiError('busy', 'too many queries'));
    const values = req.query.includes('host') ? ['h1'] : ['prod'];
    return Promise.resolve({ planned: { label: '', match: null }, values, truncated: false });
  });
  const envs = 'label_values(up, env)';
  const hosts = 'label_values(up{env="$env"}, host)';
  const seed = stubBoard('b-1', {
    title: 'Board',
    variables: [variable('env', envs), variable('host', hosts)],
    panels: [
      panel('p-1', 'By env', 'sum(up{env="$env"})', 'line'),
      panel('p-2', 'By host', 'sum(up{host="$host"})', 'line'),
    ],
    sections: [],
  });
  const t = openBoard([], { seed: seedWith({ boards: [seed] }) });
  await ready('By env', 'By host');
  show('By env', 'By host');
  await waitFor(() => {
    expect(asked).toEqual([envs]);
  });
  const said = new Set<string>();
  await waitFor(
    () => {
      for (const p of ['By env', 'By host']) said.add(panelOf(p).textContent);
      expect(asked).toEqual([envs, envs, hosts]);
      expect(new Set(reqs(t).map((r) => r.query)).size).toBe(2);
    },
    { timeout: 3_000 },
  );
  expect([...said].some((s) => s.includes('Loading'))).toBe(true);
  expect([...said].filter((s) => s.includes('Set a value'))).toEqual([]);
  expect(within(panelOf('By env')).queryByText(/went wrong/)).toBeNull();
  expect(screen.queryByText(/Values unavailable/)).toBeNull();
});
