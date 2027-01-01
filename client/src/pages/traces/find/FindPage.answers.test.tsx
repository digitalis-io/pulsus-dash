/**
 * `unit:traces-find-page` (SRF-040, SRF-084, T09-025): what an answer on the page that finds traces belongs to, its query, time
 * and selection, and what shows until the next one is there; the slowest of many; and presses that are refused, or come
 * before the numbers do.
 */
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../../../test/editorDom';
import type { StubApi } from '../../../api/StubApi';
import { requests } from '../../../api/stub/traces/made';
import { ApiError, type Annotation } from '../../../api/types';
import { installResizeObserver } from '../../../test/fakeResizeObserver';
import {
  apiWith,
  chips,
  list,
  old,
  open,
  page,
  picture,
  q,
  traces,
  valve,
} from '../../../test/findPageKit';

beforeEach(() => {
  localStorage.clear();
  installResizeObserver();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const MIN = 60_000;
const at = (h: number, m: number) => Date.UTC(2026, 10, 18, h, m);
/** The day before the hour of the tests, and what is before it. */
const isBefore = (req: { to: number }) => req.to < at(13, 0);
const refused = () => Promise.reject(new ApiError('queryInvalid', 'no such field'));

/** All reads wait while the valve is shut. */
function slowly() {
  const reads = valve();
  const api = apiWith((own) => ({
    range: async (...a) => {
      await reads.pass();
      return own.range(...a);
    },
    groups: async (...a) => {
      await reads.pass();
      return own.groups(...a);
    },
  }));
  return { reads, api };
}

const box = async (user: Awaited<ReturnType<typeof open>>['user'], attribute: string) => {
  await user.click(screen.getByRole('button', { name: 'Add a condition' }));
  const own = within(await screen.findByRole('dialog', { name: 'Add a condition' }));
  await user.click(await own.findByRole('button', { name: attribute }));
  return own;
};

describe('unit:traces-find-page: what an answer belongs to', () => {
  it('another time: what was there stays pale with its own time and rates, until the new answers are there', async () => {
    const { reads, api } = slowly();
    const { router } = await open('', api);
    await screen.findByText('4 need a look');
    await traces().findByText('50 most recent, sorted by duration');
    const rates = () =>
      list()
        .getAllByText(/^[\d.,]+\/(s|min|h)/)
        .map((x) => x.textContent);
    const before = rates();
    reads.hold();
    await act(() =>
      router.navigate(page('', 'from=2026-11-17T14:35:00.000Z&to=2026-11-18T14:35:00.000Z')),
    );
    expect(old()).toEqual(['groups', 'picture', 'traces']);
    expect(rates()).toEqual(before);
    expect(picture().getByText(/^What was asked before, 18 Nov 13:35 to 14:35$/)).toBeVisible();
    expect(picture().queryByText('900 requests')).toBeNull();
    await reads.go();
    await waitFor(() => {
      expect(old()).toEqual([]);
    });
    expect(picture().getByText(/^2\d,\d{3} requests$/)).toBeInTheDocument();
  });

  it('a selection of the same durations at another time: its traces are pale until the new ones are there', async () => {
    const { reads, api } = slowly();
    const sel = (from: number, to: number) => `&sel=${[from, to, 2 ** 29, 2 ** 32].join(',')}`;
    const { router } = await open(sel(at(14, 0), at(14, 5)), api);
    await traces().findByText(/^all \d+, the slowest first$/);
    reads.hold();
    await act(() => router.navigate(page(sel(at(14, 10), at(14, 20)))));
    expect(old()).toEqual(['traces']);
    await reads.go();
    await waitFor(() => {
      expect(old()).toEqual([]);
    });
  });

  it('a refresh: nothing goes pale, and the day before and our events stay until they are read anew', async () => {
    const late = valve();
    const api = apiWith((own) => ({
      groups: async (tenant, req, signal) => {
        if (isBefore(req)) await late.pass();
        return own.groups(tenant, req, signal);
      },
    }));
    const noted = vi.spyOn(api, 'listAnnotations').mockImplementation(async () => {
      await late.pass();
      return answer([event('deploy', at(14, 0))]);
    });
    const { user } = await open('', api);
    await screen.findByText('4 need a look');
    expect(await picture().findByText('deploy')).toBeInTheDocument();
    const rows = () =>
      list()
        .getAllByRole('button')
        .map((b) => b.dataset['row']);
    const before = rows();
    late.hold();
    const asked = noted.mock.calls.length;
    await user.click(screen.getByRole('button', { name: 'Refresh now' }));
    await waitFor(() => {
      expect(noted.mock.calls.length).toBeGreaterThan(asked);
    });
    await waitFor(() => {
      expect(picture().getByText('900 requests')).toBeInTheDocument();
    });
    expect(old()).toEqual([]);
    expect(list().getByText('4 need a look')).toBeInTheDocument();
    expect(rows()).toEqual(before);
    expect(picture().getByText('deploy')).toBeInTheDocument();
    await late.go();
    expect(list().getByText('4 need a look')).toBeInTheDocument();
  });

  it('the day before of another attribute compares nothing', async () => {
    const late = valve();
    const api = apiWith((own) => ({
      groups: async (tenant, req, signal) => {
        if (isBefore(req)) await late.pass();
        return own.groups(tenant, req, signal);
      },
    }));
    const { router } = await open('&by=resource.service.name', api);
    await screen.findByText('4 need a look');
    late.hold();
    await act(() => router.navigate(page('&by=resource.cloud.region')));
    await list().findByRole('button', { name: /^eu-west/ });
    expect(list().getByText('Comparing with the day before…')).toBeInTheDocument();
    await late.go();
  });
});

describe('unit:traces-find-page: the slowest', () => {
  const DAY = 'from=2026-11-18T00:00:00.000Z&to=2026-11-18T23:59:00.000Z';
  const QUERY = '{ nestedSetParent < 0 && duration < 4.2s }';

  it('of more than one search gives: the durations above which they fit are looked for, and then all are there', async () => {
    const { user, router } = await open('', undefined, page(q(QUERY), DAY));
    await traces().findByText('50 most recent, sorted by duration');
    await user.click(await traces().findByRole('button', { name: 'Show the slowest' }));
    const said = await traces().findByText(/^all [\d,]+, the slowest first$/);
    const n = Number(/\d+/.exec(said.textContent)?.[0]);
    expect(n).toBeGreaterThanOrEqual(50);
    expect(n).toBeLessThan(1000);
    expect(router.state.location.search).toContain('sel=');
    // The same that a look at every request finds.
    const all = requests(at(0, 0), at(23, 59)).of.filter((r) => r.ns < 4.2e9);
    const slowest = all.sort((a, b) => b.ns - a.ns).slice(0, n);
    const ids = traces()
      .getAllByRole('link')
      .map((a) => a.dataset['row']?.slice(16));
    expect(ids).toEqual(slowest.map((r) => r.sec.toString(16).padStart(16, '0')));
    // The picture says how many that are, though they are a part of a row.
    expect(picture().getByText(`${String(n)} requests`)).toBeInTheDocument();
  });

  it.each(['a selection made and dropped', 'another query, and this one again'])(
    'the search ends with %s while it reads, and can be begun again',
    async (way) => {
      const { reads, api } = slowly();
      const { user, router } = await open('', api, page(q(QUERY), DAY));
      await traces().findByText('50 most recent, sorted by duration');
      reads.hold();
      await user.click(await traces().findByRole('button', { name: 'Show the slowest' }));
      expect(traces().getByRole('button', { name: 'Looking for the slowest…' })).toBeDisabled();
      const sel = `&sel=${[at(0, 0), at(6, 0), 2 ** 29, 2 ** 30].join(',')}`;
      const other = way.startsWith('a selection') ? q(QUERY) + sel : q('{ name = "x" }');
      await act(() => router.navigate(page(other, DAY)));
      await act(() => router.navigate(page(q(QUERY), DAY)));
      await reads.go();
      await user.click(await traces().findByRole('button', { name: 'Show the slowest' }));
      expect(await traces().findByText(/^all [\d,]+, the slowest first$/)).toBeInTheDocument();
    },
  );

  it('a count that the source stopped early is none: it says so, and nothing is selected', async () => {
    const { user, router } = await open(
      '',
      apiWith((own) => ({
        range: async (tenant, req, signal) => {
          const a = await own.range(tenant, req, signal);
          if (a.kind !== 'series' || !/duration > /.test(req.query)) return a;
          const frames = a.frames.map((f) => ({
            ...f,
            values: (f.values as number[]).map((n) => Math.round(n / 5)),
          }));
          return {
            ...a,
            frames,
            completeness: { truncated: true, warnings: ['it stopped early'], infos: [] },
          };
        },
      })),
      page(q(QUERY), DAY),
    );
    await traces().findByText('50 most recent, sorted by duration');
    await user.click(await traces().findByRole('button', { name: 'Show the slowest' }));
    expect(await traces().findByRole('alert')).toHaveTextContent(
      'The slowest can’t be found: the source stopped counting early.',
    );
    expect(router.state.location.search).not.toContain('sel=');
  });

  it('a link with many selected asks for as many as it shows, never for more first', async () => {
    const limits: (number | undefined)[] = [];
    const sel = `&sel=${[at(0, 0), at(23, 59), 0, 2 ** 33].join(',')}`;
    await open(
      '',
      apiWith((own) => ({
        range: (tenant, req, signal) => {
          if (!req.query.includes('histogram')) limits.push(req.limit);
          return own.range(tenant, req, signal);
        },
      })),
      page(q(QUERY) + sel, DAY),
    );
    await traces().findByText(/most recent, sorted by duration$/);
    expect(limits[0]).toBe(50);
  });

  it('when they can’t be read it says so, and nothing is selected', async () => {
    const { user, router } = await open(
      '',
      apiWith((own) => ({
        range: (tenant, req, signal) =>
          /duration > .*histogram/.test(req.query)
            ? Promise.reject(new ApiError('timeout', 'late'))
            : own.range(tenant, req, signal),
      })),
      page(q(QUERY), DAY),
    );
    await traces().findByText('50 most recent, sorted by duration');
    await user.click(await traces().findByRole('button', { name: 'Show the slowest' }));
    expect(await traces().findByRole('alert')).toHaveTextContent('The slowest couldn’t be found.');
    expect(router.state.location.search).not.toContain('sel=');
  });
});

describe('unit:traces-find-page: presses', () => {
  const FIRST = '{ nestedSetParent < 0 && resource.cloud.region = "eu-west" }';

  it.each([
    ['are late', () => new Promise<never>(() => undefined)],
    ['have failed', () => Promise.reject(new ApiError('timeout', 'late'))],
    [
      'were cut',
      () =>
        Promise.resolve({
          rows: [],
          stopped: false,
          completeness: { truncated: true, warnings: ['only some'], infos: [] },
        }),
    ],
  ] as const)('a value while its numbers %s is asked of the first step', async (_, counts) => {
    const { user, query } = await open(
      '&by=resource.service.name',
      apiWith((own) => ({
        // Those of the box alone have no line.
        groups: (tenant, req, signal) =>
          req.points === undefined && req.query === '{ nestedSetParent < 0 }'
            ? counts()
            : own.groups(tenant, req, signal),
      })),
    );
    const own = await box(user, 'cloud.region');
    await user.click(await own.findByRole('button', { name: 'eu-west' }));
    expect(query()).toBe(FIRST);
  });

  it('numbers that were cut: what isn’t among them has no number, and isn’t called none', async () => {
    const { user } = await open(
      '&by=resource.service.name',
      apiWith((own) => ({
        groups: async (tenant, req, signal) => {
          const a = await own.groups(tenant, req, signal);
          return req.points !== undefined || isBefore(req)
            ? a
            : {
                ...a,
                rows: a.rows.slice(0, 1),
                completeness: { truncated: true, warnings: ['only the first'], infos: [] },
              };
        },
      })),
    );
    const own = await box(user, 'cloud.region');
    expect(await own.findByRole('button', { name: /^[a-z-]+, 300 steps$/ })).toBeInTheDocument();
    expect(own.queryByRole('button', { name: /, 0 steps$/ })).toBeNull();
  });

  it('a day before with values left out still compares those that are there', async () => {
    await open(
      '',
      apiWith((own) => ({
        groups: async (tenant, req, signal) => ({
          ...(await own.groups(tenant, req, signal)),
          completeness: { truncated: true, warnings: ['only the first 500'], infos: [] },
        }),
      })),
    );
    expect(await list().findByText('4 need a look')).toBeInTheDocument();
    expect(list().queryByText(/couldn’t be read/)).toBeNull();
    expect(
      list().getByText(/^Of the day before only the values with the most steps/),
    ).toBeVisible();
  });

  it('a query that is refused: no part says that it still reads', async () => {
    await open(
      q('{ name =~ "[" }'),
      apiWith(() => ({ range: refused, groups: refused })),
    );
    expect(await screen.findByText(/no such field/)).toBeInTheDocument();
    await waitFor(() => {
      expect(document.querySelector('main [aria-busy="true"]')).toBeNull();
    });
    expect(screen.queryByText('Counting…')).toBeNull();
    expect(screen.queryByText(/^Still reading/)).toBeNull();
  });

  it('what the list counts, and which conditions it leaves out, opens by a press and by a key', async () => {
    const { user } = await open(
      q('{ nestedSetParent < 0 && status = error && name = "POST /checkout" && duration > 1ms }'),
    );
    const button = await list().findByRole('button', { name: 'What is counted' });
    await user.click(button);
    const said = () => screen.findByRole('dialog', { name: 'What is counted' });
    expect(await said()).toHaveTextContent(
      'Counted are the steps that answer a call or a message with duration of the whole request over 1ms.',
    );
    expect(await said()).toHaveTextContent('Left out: failed, name is POST /checkout.');
    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    button.focus();
    await user.keyboard('{Enter}');
    expect(await said()).toBeInTheDocument();
  });

  it.each([
    ['resource.cloud.region != nil', 'Change: has cloud.region'],
    ['resource.cloud.region = nil', 'Change: has no cloud.region'],
    ['resource.cloud.region =~ "(?s).*eu.*"', /^Change: cloud\.region contains/],
  ])(
    'from %s to “is”: the box stays, and the condition until a value is ticked',
    async (c, chip) => {
      const text = `{ nestedSetParent < 0 && ${c} }`;
      const { user, query } = await open(q(text));
      await user.click(screen.getByRole('button', { name: chip }));
      const own = within(await screen.findByRole('dialog', { name: 'Change the condition' }));
      await user.click(own.getByRole('radio', { name: 'is' }));
      expect(query()).toBe(text);
      await user.click(await own.findByRole('button', { name: /^eu-west/ }));
      expect(query()).toBe(FIRST);
    },
  );

  it('the only value is unticked: the condition goes, the box stays, and another value may follow', async () => {
    const { user, query } = await open(q('{ name = "x" && resource.cloud.region = "eu-west" }'));
    await user.click(screen.getByRole('button', { name: 'Change: cloud.region is eu-west' }));
    const own = within(await screen.findByRole('dialog'));
    await user.click(await own.findByRole('button', { name: /^eu-west/ }));
    expect(query()).toBe('{ name = "x" }');
    expect(chips()).toEqual(['name is x']);
    await user.click(await own.findByRole('button', { name: /^us-east/ }));
    expect(query()).toBe('{ name = "x" && resource.cloud.region = "us-east" }');
  });

  it.each([
    ['{ resource.cloud.region = "eu-west" }', '{ resource.cloud.region = "us-east" }'],
    [
      '{ resource.cloud.region = "eu-west" } && { kind = client }',
      '{ resource.cloud.region = "us-east" } && { kind = client }',
    ],
  ])('another value in place of the only one: %s stays what it is', async (text, want) => {
    const { user, query } = await open(q(text));
    await user.click(screen.getByRole('button', { name: 'Change: cloud.region is eu-west' }));
    const own = within(await screen.findByRole('dialog'));
    await user.click(await own.findByRole('button', { name: /^eu-west/ }));
    expect(query()).not.toContain('eu-west');
    await user.click(await own.findByRole('button', { name: /^us-east/ }));
    expect(query()).toBe(want);
    await user.click(own.getByRole('button', { name: /^eu-north/ }));
    expect(query()).toContain('|| resource.cloud.region = "eu-north")');
  });

  it.each([
    ['{ resource.cloud.region != "eu-west" }', '{ resource.cloud.region != "us-east" }'],
    [
      '{ nestedSetParent < 0 && resource.cloud.region != "eu-west" }',
      '{ nestedSetParent < 0 && resource.cloud.region != "us-east" }',
    ],
    [
      '{ kind = client } && { resource.cloud.region != "eu-west" }',
      '{ kind = client } && { resource.cloud.region != "us-east" }',
    ],
  ])('“is not” stays “is not” with another value: %s', async (text, want) => {
    const { user, query } = await open(q(text));
    await user.click(screen.getByRole('button', { name: 'Change: cloud.region is not eu-west' }));
    const own = within(await screen.findByRole('dialog'));
    await user.click(await own.findByRole('button', { name: /^eu-west/ }));
    expect(query()).not.toContain('eu-west');
    await user.click(await own.findByRole('button', { name: /^us-east/ }));
    expect(query()).toBe(want);
  });

  it.each([
    ['service.name != nil', 'has service.name'],
    ['service.name = nil', 'has no service.name'],
  ])('from %s to a value that only steps inside have: the old condition goes', async (c, chip) => {
    const { user, query } = await open(q(`{ nestedSetParent < 0 && resource.${c} }`));
    await user.click(screen.getByRole('button', { name: `Change: ${chip}` }));
    const own = within(await screen.findByRole('dialog'));
    await user.click(own.getByRole('radio', { name: 'is' }));
    await user.click(await own.findByRole('button', { name: /^made-up-orders, [\d,]+ inside$/ }));
    expect(query()).toBe('{ resource.service.name = "made-up-orders" }');
  });

  it('a part of a second with a comma, and from counted steps to two of a request', async () => {
    const { reads, api } = slowly();
    const { user, query, router } = await open('', api);
    const own = await box(user, 'duration');
    await user.type(own.getByRole('textbox', { name: 'Over' }), '0,500s{Enter}');
    expect(query()).toBe('{ nestedSetParent < 0 && duration > 500ms }');
    await user.click(own.getByRole('button', { name: 'Done' }));
    reads.hold();
    await act(() => router.navigate(page(q('{ status = error } && { span.attempt = 1 }'))));
    expect(traces().getByText('Looking for traces…')).toBeInTheDocument();
    await reads.go();
    expect(await traces().findAllByRole('link')).not.toHaveLength(0);
  });

  it('words that the query can’t take stay in the box, and the reason is said', async () => {
    const text = '{ .a = 1 } >> { .b = 2 }';
    const { user, query } = await open(q(text));
    const words = screen.getByRole('textbox', { name: /^Find by words/ });
    await user.type(words, 'checkout{Enter}');
    expect(query()).toBe(text);
    expect(words).toHaveValue('checkout');
    expect(
      within(screen.getByRole('region', { name: 'What to find' })).getByRole('alert'),
    ).toHaveTextContent('Written by hand, so change it in the text');
  });

  it('rows of the list that the query can’t take are off, with the reason', async () => {
    const text = '{ nestedSetParent < 0 } | rate()';
    const { user, query } = await open(q(text));
    const row = await list().findByRole('button', { name: /^made-up-cart/ });
    expect(row).toHaveAttribute('aria-disabled', 'true');
    expect(list().getByText('Can’t be counted over two steps')).toBeVisible();
    await user.click(row);
    expect(query()).toBe(text);
  });

  it('a typed number may be a text or a number, as the attribute has it', async () => {
    const { user, query } = await open();
    const own = await box(user, 'attempt');
    await own.findByRole('button', { name: /^3, / });
    await user.type(own.getByLabelText('Find a value'), '7');
    await user.click(await own.findByRole('button', { name: 'Use “7”' }));
    expect(query()).toContain('span.attempt = 7 }');
  });

  it('a comma stands between thousands', async () => {
    const { user, query } = await open();
    const own = await box(user, 'duration');
    await user.type(own.getByRole('textbox', { name: 'Over' }), '1,000ms{Enter}');
    expect(query()).toBe('{ nestedSetParent < 0 && duration > 1s }');
    await user.clear(own.getByRole('textbox', { name: 'Over' }));
    await user.type(own.getByRole('textbox', { name: 'Over' }), '1,5 s{Enter}');
    expect(query()).toBe('{ nestedSetParent < 0 && duration > 1.5s }');
  });

  it('of a search that stopped early it says how many traces there were', async () => {
    await open(
      q('{ status = error } && { span.attempt = 1 }'),
      apiWith((own) => ({
        range: async (tenant, req, signal) => {
          const a = await own.range(tenant, req, signal);
          const completeness = { truncated: true, warnings: ['it stopped early'], infos: [] };
          return a.kind === 'traces'
            ? { ...a, traces: a.traces.slice(0, 7), completeness }
            : { ...a, completeness };
        },
      })),
    );
    expect(await picture().findByText(/from the 7 most recent/)).toBeInTheDocument();
    expect(traces().getByText('7 of the 7 most recent, the slowest first')).toBeInTheDocument();
  });
});

const event = (text: string, ms: number): Annotation =>
  ({ id: text, text, at: ms }) as unknown as Annotation;
const answer = (items: Annotation[]): Awaited<ReturnType<StubApi['listAnnotations']>> => ({
  items,
  truncated: false,
  applied: {},
  next: null,
  orgWideHidden: 0,
});

describe('unit:traces-find-page: the picture', () => {
  /** A canvas that takes all that is drawn, of 1000 by 400. */
  function drawn() {
    const g = new Proxy(
      {},
      {
        get: (_, k) => (k === 'measureText' ? () => ({ width: 10 }) : () => undefined),
        set: () => true,
      },
    );
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => g as never);
    for (const [k, n] of Object.entries({ clientWidth: 1000, clientHeight: 400, offsetWidth: 60 }))
      vi.spyOn(HTMLElement.prototype, k as 'clientWidth', 'get').mockReturnValue(n);
  }
  const x = (ms: number) => 62 + ((ms - at(13, 35)) / (60 * MIN)) * (1000 - 62 - 18);
  const point = (type: string, clientX: number, clientY: number, pointerType = 'mouse') => {
    const e = new MouseEvent(type, { bubbles: true, clientX, clientY, button: 0 });
    Object.defineProperties(e, { pointerType: { value: pointerType }, pointerId: { value: 1 } });
    fireEvent(picture().getByRole('application'), e);
  };
  beforeEach(() => {
    drawn();
    HTMLElement.prototype.setPointerCapture = () => undefined;
  });

  async function withEvents(...events: Annotation[]) {
    const api = apiWith(() => ({}));
    vi.spyOn(api, 'listAnnotations').mockResolvedValue(answer(events));
    const app = await open('', api);
    await picture().findByText('900 requests');
    return app;
  }

  it('each event has its words where there is room, whichever order they come in', async () => {
    await withEvents(
      event('newest', at(14, 30)),
      event('middle', at(14, 10)),
      event('close', at(14, 9)),
      event('oldest', at(13, 50)),
    );
    await waitFor(() => {
      expect(screen.getByText('middle')).toHaveAttribute('data-out');
    });
    for (const own of ['newest', 'close', 'oldest'])
      expect(screen.getByText(own)).not.toHaveAttribute('data-out');
  });

  it('words without room are said on pointing at the line, and by the keys', async () => {
    const { user } = await withEvents(event('middle', at(14, 10)), event('close', at(14, 9)));
    await waitFor(() => {
      expect(screen.getByText('middle')).toHaveAttribute('data-out');
    });
    point('pointermove', x(at(14, 10)) + 1, 200);
    expect(screen.getByRole('tooltip')).toHaveTextContent('middle, 18 Nov 14:10');
    const canvas = picture().getByRole('application');
    canvas.focus();
    // To the beginning, and 35 minutes on from there.
    await user.keyboard('{ArrowLeft>120/}{ArrowRight>35/}');
    await waitFor(() => {
      expect(document.querySelector('main [aria-live="polite"]')).toHaveTextContent(
        /Your events: middle, 18 Nov 14:10$/,
      );
    });
  });

  it('events that can’t be read are said to be missing', async () => {
    const api = apiWith(() => ({}));
    vi.spyOn(api, 'listAnnotations').mockRejectedValue(new ApiError('unavailable', 'gone'));
    await open('', api);
    expect(await picture().findByText('Your events couldn’t be read.')).toBeInTheDocument();
  });

  it('what a tap has said stays when the finger leaves', async () => {
    await withEvents();
    const y = await waitFor(() => {
      for (let y = 40; y < 370; y += 10) {
        point('pointerdown', 500, y, 'touch');
        point('pointerup', 500, y, 'touch');
        if (screen.queryByRole('tooltip') !== null) return y;
      }
      throw new Error('no cell has anything');
    });
    point('pointerout', 500, y, 'touch');
    expect(screen.getByRole('tooltip')).toBeInTheDocument();
    point('pointerout', 500, y);
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('a selection that was begun and not ended goes when the table opens', async () => {
    const { user } = await withEvents();
    picture().getByRole('application').focus();
    await user.keyboard('s{ArrowUp}');
    expect(document.querySelector('[data-selected]')).not.toBeNull();
    await user.keyboard('{Shift>}T{/Shift}');
    expect(document.querySelector('[data-selected]')).toBeNull();
  });
});

it('the table is of steps where steps are counted', async () => {
  const { user } = await open(q('{ status = error }'));
  await screen.findByText(/^[\d,]+ steps$/);
  await user.keyboard('{Shift>}T{/Shift}');
  expect(
    await screen.findByRole('grid', { name: 'Steps by time and duration' }),
  ).toBeInTheDocument();
});
