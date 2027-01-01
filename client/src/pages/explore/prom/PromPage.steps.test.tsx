// unit:applied-steps, unit:pattern-form, unit:two-metrics: the values and the order of the functions, two metrics together, a
// label of another metric, patterns, and the Inspector's Only and Not (T09 §4.9, SRF-029).
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stubPromBrowse } from '../../../api/stub/promBrowse';
import type { PlannedRank } from '../../../data/decode';
import { HOLD, plannedAs, range, ready, ser, spyRange } from '../../../test/exploreTestKit';
import { installResizeObserver, resizeAll } from '../../../test/fakeResizeObserver';
import {
  listApi,
  openProm,
  press,
  row,
  rows,
  said,
  search,
  waitText,
} from '../../../test/promPageKit';

vi.mock('../../../editor/editor', () => import('../../../test/fakeEditor'));

beforeEach(() => {
  installResizeObserver();
});
afterEach(() => {
  cleanup();
});

const R = 'rate(http_requests_total[w])';
const G = 'http_requests_in_flight';
const steps = () => screen.findByRole('list', { name: /^Functions of the query/ });
/** A field by what it is, which its value follows. */
const field = async (name: string) =>
  within(await steps()).findByRole('button', { name: (all) => all.startsWith(`${name}: `) });
const input = async (name: string) => within(await steps()).findByRole('textbox', { name });
const long = (s: string) => s.replaceAll('[w]', '[$__rate_interval]');

/** Opens a field, and chooses in it. */
async function choose(name: string, option: string | RegExp): Promise<void> {
  const user = userEvent.setup();
  await user.click(await field(name));
  await user.click(
    await within(await screen.findByRole('dialog')).findByRole('option', { name: option }),
  );
}
async function type(name: string, text: string): Promise<void> {
  const el = await input(name);
  fireEvent.change(el, { target: { value: text } });
  fireEvent.keyDown(el, { key: 'Enter' });
}

describe('unit:applied-steps values', () => {
  it.each<readonly [string, string, string | RegExp, string]>([
    [R, 'Time of rate', '5m', 'rate(http_requests_total[5m])'],
    [R, 'Unit of rate', 'per minute', `${R} * 60`],
    [`sum(${R} * 60)`, 'Unit of rate', 'per second', `sum(${R})`],
    [`sum(${R})`, 'Labels of sum', 'route', `sum by (route) (${R})`],
    [`topk(3, ${G})`, 'Labels of topk', 'service', `topk by (service) (3, ${G})`],
    [`${G} > 5`, 'What > gives', '1 or 0', `${G} > bool 5`],
    [`${G} offset 1d`, 'How far offset goes back', '7d', `${G} offset 7d`],
    [`${G} @ end()`, 'Moment', 'the start', `${G} @ start()`],
    [
      `max_over_time(sum(${G})[1h:])`,
      'How often max_over_time looks',
      '1m',
      `max_over_time(sum(${G})[1h:1m])`,
    ],
    [
      `predict_linear(${G}[1h], 14400)`,
      'How far predict_linear looks ahead',
      '1d',
      `predict_linear(${G}[1h], 86400)`,
    ],
    // What is compared with itself stays so.
    [
      `(${R} / ${R.replace(']', '] offset 1d')} - 1) * 100`,
      'Time of rate',
      '5m',
      '(rate(http_requests_total[5m]) / rate(http_requests_total[5m] offset 1d) - 1) * 100',
    ],
    [
      `(${G} / ${G} offset 1d - 1) * 100`,
      'How far / offset goes back',
      '7d',
      `(${G} / ${G} offset 7d - 1) * 100`,
    ],
  ])('%s, %s: %s', async (q, name, option, want) => {
    const p = await openProm(long(q));
    await choose(name, option);
    await waitText(p, want);
  });

  it.each<readonly [string, string, string, string]>([
    [`topk(10, ${G})`, 'Number of topk', '3', `topk(3, ${G})`],
    [`quantile(0.95, ${G})`, 'Number of quantile', '0.5', `quantile(0.5, ${G})`],
    [`${G} > 5`, 'Number of >', '1e3', `${G} > 1e3`],
    [`clamp(${G}, 0, 100)`, 'Highest of clamp', '50', `clamp(${G}, 0, 50)`],
    [`round(${G})`, 'Number of round', '5', `round(${G}, 5)`],
    [`count_values("value", ${G})`, 'New label of count_values', 'n', `count_values("n", ${G})`],
  ])('%s, %s: %s', async (q, name, text, want) => {
    const p = await openProm(q);
    await type(name, text);
    await waitText(p, want);
  });

  it('takes no text that is no number, and brings back what was there', async () => {
    const p = await openProm(`topk(10, ${G})`);
    const el = await input('Number of topk');
    fireEvent.change(el, { target: { value: 'ten' } });
    expect(el).toHaveAttribute('aria-invalid', 'true');
    fireEvent.blur(el);
    expect(el).toHaveValue('10');
    fireEvent.change(el, { target: { value: '3' } });
    fireEvent.keyDown(el, { key: 'Escape' });
    expect(el).toHaveValue('10');
    expect(p.text()).toBe(`topk(10, ${G})`);
  });

  it('a time and a moment of one’s own', async () => {
    const user = userEvent.setup();
    const p = await openProm(long(R));
    await user.click(await field('Time of rate'));
    const own = await screen.findByRole('textbox', { name: 'Other' });
    await user.type(own, 'soon{Enter}');
    expect(screen.getByText('A number and s, m, h, d or w')).toBeInTheDocument();
    await user.clear(own);
    await user.type(own, '90s{Enter}');
    await waitText(p, 'rate(http_requests_total[90s])');
    search('function', 'moment');
    await press('function', /^@, /);
    await waitText(p, 'rate(http_requests_total[90s] @ end())');
    await user.click(await field('Moment'));
    await user.type(
      await screen.findByRole('textbox', { name: 'Other' }),
      '2026-01-31 14:00{Enter}',
    );
    await waitFor(() => {
      expect(p.text()).toMatch(/@ 17698\d{5}\)$/);
    });
    expect(await field('Moment')).toHaveAccessibleName('Moment: 2026-01-31 14:00');
  });

  it('by some labels, or by all but some; several without closing', async () => {
    const user = userEvent.setup();
    const p = await openProm(long(`sum by (route) (${R})`));
    await user.click(await field('Labels of sum'));
    const list = await screen.findByRole('dialog');
    await user.click(within(list).getByRole('option', { name: 'method' }));
    await waitText(p, `sum by (route, method) (${R})`);
    await user.click(within(list).getByRole('option', { name: 'route' }));
    await waitText(p, `sum by (method) (${R})`);
    await user.click(within(list).getByRole('radio', { name: 'All but' }));
    await waitText(p, `sum without (method) (${R})`);
    // Not one that the metric hasn't, and the limit of a bucket is none to split by.
    expect(within(list).queryByRole('option', { name: 'node' })).toBeNull();
    // Escape closes the list, and what is ticked stays.
    await user.click(within(list).getByRole('option', { name: 'route' }));
    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    expect(p.text()).toBe(long(`sum without (method, route) (${R})`));
  });
});

describe('unit:applied-steps the limit of a bucket', () => {
  const H = 'rate(http_request_duration_seconds_bucket[w])';
  const user = userEvent.setup();
  const tick = async (name: string) => {
    await user.click(within(await screen.findByRole('dialog')).getByRole('option', { name }));
  };
  it.each<readonly [string, string, string, string]>([
    [`sum by (le) (${H})`, 'by le', 'route', `sum by (le, route) (${H})`],
    [`sum by (le, route) (${H})`, 'by le, route', 'method', ''],
    [`sum without (le) (${H})`, 'all but le', 'route', `sum without (le, route) (${H})`],
  ])('%s says so, and keeps it', async (q, says, more, want) => {
    const p = await openProm(long(q));
    const labels = await field('Labels of sum');
    expect(labels).toHaveAccessibleName(`Labels of sum: ${says}`);
    if (want === '') return;
    await user.click(labels);
    await tick(more);
    await waitText(p, want);
  });
  it('is unticked by who doesn’t want it, and can be had again', async () => {
    const p = await openProm(long(`sum by (le, route) (${H})`));
    await user.click(await field('Labels of sum'));
    await tick('le');
    await waitText(p, `sum by (route) (${H})`);
    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    await user.click(await field('Labels of sum'));
    await tick('le');
    await waitText(p, `sum by (route, le) (${H})`);
  });
  it('isn’t shown under the percentile that needs it', async () => {
    const p = await openProm(long(`histogram_quantile(0.95, sum by (le) (${H}))`));
    expect(await field('Labels of sum')).toHaveAccessibleName('Labels of sum: all together');
    await user.click(await field('Labels of sum'));
    expect(screen.queryByRole('option', { name: 'le' })).toBeNull();
    await tick('route');
    await waitText(p, `histogram_quantile(0.95, sum by (le, route) (${H}))`);
  });
});

describe('unit:applied-steps a time that is none', () => {
  it.each<readonly [string, string, string, string]>([
    [R, 'Time of rate', '0s', 'Longer than nothing'],
    [R, 'Time of rate', '5m1h', 'The longest unit first, as 1h30m'],
    [`${G} offset 1d`, 'How far offset goes back', '$__range', 'A number and s, m, h, d or w'],
    [`${G} offset 1d`, 'How far offset goes back', '0s', 'Longer than nothing'],
  ])('%s, %s: %s', async (q, name, text, why) => {
    const user = userEvent.setup();
    const p = await openProm(long(q));
    await user.click(await field(name));
    fireEvent.change(await screen.findByRole('textbox', { name: 'Other' }), {
      target: { value: text },
    });
    await user.click(screen.getByRole('textbox', { name: 'Other' }));
    await user.keyboard('{Enter}');
    expect(await screen.findByText(why)).toBeInTheDocument();
    expect(p.text()).toBe(long(q));
  });
});

describe('unit:applied-steps one side of two', () => {
  it('has no labels to choose alone, and says why', async () => {
    const user = userEvent.setup();
    await openProm(`sum(${G}) / sum(payments_pool_waiting)`);
    await user.click(
      (
        await within(await steps()).findAllByRole('button', { name: /^Labels of sum: / })
      )[0] as Element,
    );
    expect(await screen.findByRole('dialog')).toHaveTextContent(
      'The two sides would no longer find each other. Group by in Labels does it for both.',
    );
  });
});

describe('unit:applied-steps order', () => {
  const button = async (name: string) => within(await steps()).findByRole('button', { name });
  it('earlier and later, by the buttons and by Alt with an arrow', async () => {
    const p = await openProm(`abs(sum by (service) (${G}))`);
    fireEvent.click(await button('Later: sum'));
    await waitText(p, `sum by (service) (abs(${G}))`);
    (await button('Later: abs')).focus();
    fireEvent.keyDown(await button('Later: abs'), { key: 'ArrowDown', altKey: true });
    await waitText(p, `abs(sum by (service) (${G}))`);
    // It keeps the focus where it went; one that is gone gives it to the next.
    await waitFor(() => {
      expect(document.activeElement).toHaveAccessibleName('Take abs out');
    });
    fireEvent.click(document.activeElement as Element);
    await waitText(p, `sum by (service) (${G})`);
    await waitFor(() => {
      expect(document.activeElement).toHaveAccessibleName('Take sum out');
    });
  });
  it('a rate comes first, so nothing moves before it; why, is said', async () => {
    const p = await openProm(long(`abs(sum(${R}))`));
    const no = await button('Earlier: sum');
    expect(no).toHaveAttribute('aria-disabled', 'true');
    expect(no.dataset['tip']).toBe('The rate of a counter comes before anything else.');
    fireEvent.click(no);
    expect(p.text()).toBe(long(`abs(sum(${R}))`));
    expect(within(await steps()).queryByRole('button', { name: 'Later: rate' })).toBeNull();
  });
  it('one more round the others', async () => {
    const p = await openProm(`sum by (service) (${G})`);
    await press('function', 'max after the others');
    await waitText(p, `max(sum by (service) (${G}))`);
  });
  it('taken out goes as it came: a change, a share, a label of another metric', async () => {
    let p = await openProm(`(${G} / ${G} offset 1d - 1) * 100`);
    await press('function', 'Take / offset out');
    await waitText(p, G);
    expect(said()).toBe('');
    cleanup();
    p = await openProm(
      'sum by (version) (cache_hits_total * on (service) group_left (version) group by (service, version) (app_build_info))',
    );
    search('function', 'group_left');
    await press('function', /^group_left, .*, on$/);
    await waitText(p, 'sum(cache_hits_total)');
  });
});

describe('unit:applied-steps histograms', () => {
  const H = 'http_request_duration_seconds';
  const part = (name: string, more = '') => `sum by (route) (rate(${H}_${name}${more}[w]))`;
  it('compared with before, both sides change alike', async () => {
    const side = (offset: string) =>
      `sum by (route) (rate(${H}_sum[w]${offset})) / sum by (route) (rate(${H}_count[w]${offset}))`;
    const p = await openProm(long(`(${side('')} / (${side(' offset 1d')}) - 1) * 100`));
    await press('function', 'Take sum out');
    const bare = (offset: string) => `rate(${H}_sum[w]${offset}) / rate(${H}_count[w]${offset})`;
    await waitText(p, `(${bare('')} / (${bare(' offset 1d')}) - 1) * 100`);
    expect(said()).toBe('');
  });
  it('average, share under one of its own limits, how many, and back to the percentile', async () => {
    const user = userEvent.setup();
    const p = await openProm(
      long(`histogram_quantile(0.95, sum by (le, route) (rate(${H}_bucket[w])))`),
    );
    search('function', '_count');
    await press('function', /^_sum \/ _count, /);
    await waitText(p, `${part('sum')} / ${part('count')}`);
    // One row for both sides: the time goes for both.
    await choose('Time of rate', '5m');
    await waitText(p, `${part('sum')} / ${part('count')}`.replaceAll('[w]', '[5m]'));
    await user.click(await row('function', /^_bucket \/ _count, /));
    const list = await screen.findByRole('listbox', { name: 'Share of those up to' });
    expect(
      within(list)
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual(['0.1', '0.25', '0.5', '1']);
    await user.click(within(list).getByRole('option', { name: '0.25' }));
    await waitText(
      p,
      `${part('bucket', '{le="0.25"}')} / ${part('count')}`.replaceAll('[w]', '[5m]'),
    );
    await choose('Limit', '0.5');
    await waitText(
      p,
      `${part('bucket', '{le="0.5"}')} / ${part('count')}`.replaceAll('[w]', '[5m]'),
    );
    await press('function', /^_count, /);
    await waitText(p, part('count').replaceAll('[w]', '[5m]'));
  });
});

/** Opens what a function asks for. */
async function ask(words: string, name: RegExp) {
  const user = userEvent.setup();
  search('function', words);
  await user.click(await row('function', name));
  return { user, dialog: await screen.findByRole('dialog') };
}

describe('unit:two-metrics', () => {
  it('nothing to say: one press on the metric writes it', async () => {
    const p = await openProm(long('rate(cache_hits_total[w])'));
    const { user, dialog } = await ask('ratio share', /^\/ … /);
    await user.type(within(dialog).getByRole('searchbox'), 'cache misses');
    await user.click(await within(dialog).findByRole('option', { name: /^cache_misses_total/ }));
    await waitText(p, 'rate(cache_hits_total[w]) / rate(cache_misses_total[w]) * 100');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(await field('How they pair')).toHaveAccessibleName('How they pair: 9 of 9');
  });

  it('says before the press how many have a partner, and after it', async () => {
    const part = async (...a: Parameters<typeof stubPromBrowse.pairing>) => ({
      ...(await stubPromBrowse.pairing(...a)),
      left: 683,
      paired: 612,
    });
    const { api } = listApi({ pairing: part });
    const p = await openProm(long('rate(cache_hits_total[w])'), { api });
    const { user, dialog } = await ask('divided', /^\/, divided by another/);
    await user.type(within(dialog).getByRole('searchbox'), 'cache misses');
    await user.click(await within(dialog).findByRole('option', { name: /^cache_misses_total/ }));
    expect(
      await screen.findByText('612 of 683 series have a partner. The other 71 don’t show.'),
    ).toBeInTheDocument();
    expect(screen.getByText('Paired by service')).toBeInTheDocument();
    expect(p.text()).toBe(long('rate(cache_hits_total[w])'));
    await user.click(screen.getByRole('button', { name: 'Add' }));
    await waitText(p, 'rate(cache_hits_total[w]) / rate(cache_misses_total[w])');
    expect(said()).toContain('71 series have no partner in cache_misses_total.');
  });

  it('the filters go along, and any can be left out', async () => {
    const q = 'http_requests_total{service="checkout",code="500"}';
    const p = await openProm(`sum by (service) (rate(${q}[5m]))`);
    const { user, dialog } = await ask('ratio share', /^\/ … /);
    // The metric itself, but for one of its filters.
    await user.click(within(dialog).getByRole('option', { name: /without code/ }));
    expect(await screen.findByRole('checkbox', { name: 'service checkout' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'code 500' })).not.toBeChecked();
    await user.click(await screen.findByRole('button', { name: 'Add' }));
    await waitText(
      p,
      `sum by (service) (rate(${q}[5m])) / sum by (service) (rate(http_requests_total{service="checkout"}[w])) * 100`,
    );
  });

  it('several on both sides: each is added up, and it says so first', async () => {
    const p = await openProm(G);
    const { user, dialog } = await ask('divided', /^\/, divided by another/);
    await user.type(within(dialog).getByRole('searchbox'), 'gateway client');
    await user.click(await within(dialog).findByRole('option', { name: /^gateway_client/ }));
    const add = await screen.findByRole('button', { name: 'Add up both' });
    expect(screen.getByText(/each side is added up by job, service/)).toBeInTheDocument();
    await user.click(add);
    await waitText(
      p,
      `sum by (job, service) (${G}) / sum by (job, service) (rate(gateway_client_requests_total[w]))`,
    );
  });

  it('no value in common: it can’t be added, and it says why', async () => {
    const p = await openProm(G);
    const { user, dialog } = await ask('divided', /^\/, divided by another/);
    await user.type(within(dialog).getByRole('searchbox'), 'node memory free');
    await user.click(await within(dialog).findByRole('option', { name: /^node_memory_free/ }));
    expect(await screen.findByText('No series has a partner there.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Another metric' }));
    expect(await screen.findByRole('searchbox')).toBeInTheDocument();
    expect(p.text()).toBe(G);
  });

  it('without: not by a metric that holds all of it', async () => {
    const q = `topk(3, ${G}{service="checkout"})`;
    const p = await openProm(q);
    const { user, dialog } = await ask('unless', /^unless, /);
    await user.click(within(dialog).getByRole('option', { name: /without service/ }));
    expect(await screen.findByText('Nothing would be left.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add' })).toBeDisabled();
    expect(p.text()).toBe(q);
  });

  it.each<readonly [string, RegExp]>([
    [
      `(${G}{service="cart"} and queue_depth) * 100`,
      /The query has several metrics, so how many lines have a partner isn’t known before\./,
    ],
    [
      `label_replace(${G}{service="cart"}, "service", "$1", "namespace", "(.*)")`,
      /The query writes service itself, so how many lines have a partner isn’t known before\./,
    ],
  ])('promises no partners that it can’t count: %s', async (q, words) => {
    const p = await openProm(q);
    const { user, dialog } = await ask('divided', /^\/, divided by another/);
    await user.type(within(dialog).getByRole('searchbox'), 'cache hits');
    await user.click(await within(dialog).findByRole('option', { name: /^cache_hits_total/ }));
    expect(await screen.findByText(words)).toBeInTheDocument();
    expect(screen.queryByText(/series have a partner/)).toBeNull();
    // It is written only when it was read.
    expect(p.text()).toBe(q);
  });

  it('without a metric there is nothing to put together', async () => {
    await openProm('');
    search('function', 'divided');
    await press('function', /^\/, divided by another/);
    await waitFor(() => {
      expect(said()).toBe('Choose a metric first.');
    });
  });
});

describe('unit:two-metrics a label of another metric', () => {
  const LENT = 'group_left (firmware) group by (press, firmware) (press_firmware_info)';
  it.each(['Labels', 'Functions'])('found under %s, in any source', async (where) => {
    const p = await openProm(long('rate(press_strokes_total[w])'), { tenant: 'sandbox' });
    await screen.findByText('By joining another metric');
    if (where === 'Labels') await press('label', /^firmware from press_firmware_info/);
    else {
      const { user, dialog } = await ask('group_left', /^group_left, /);
      await user.click(await within(dialog).findByRole('option', { name: /^firmware/ }));
    }
    await waitText(p, `rate(press_strokes_total[w]) * on (press) ${LENT}`);
    expect(await field('Labels of group_left')).toHaveAccessibleName(
      'Labels of group_left: firmware',
    );
    search('function', 'group_left');
    expect(rows('function')).toEqual(['group_left, a label from another metric, on']);
  });
  it('of a metric that isn’t 1: the values stay', async () => {
    const q = 'rate(container_network_receive_bytes_total[w])';
    const { api } = listApi({
      pairing: async (...a) => ({
        ...(await stubPromBrowse.pairing(...a)),
        brings: ['node'],
        clash: [],
      }),
    });
    const p = await openProm(long(q), { api });
    const { user, dialog } = await ask('group_left', /^group_left, /);
    await user.type(within(dialog).getByRole('searchbox'), 'container memory working');
    await user.click(
      await within(dialog).findByRole('option', {
        name: 'Labels of container_memory_working_set_bytes',
      }),
    );
    await user.click(await screen.findByRole('option', { name: 'node' }));
    await waitText(
      p,
      `${q} * on (cluster, namespace, pod) group_left (node) group by (cluster, namespace, pod, node) (container_memory_working_set_bytes)`,
    );
    await press('function', 'Take group_left out');
    await waitText(p, q);
  });
  it('several of its series for one of these: they are one if they agree', async () => {
    const { api } = listApi({
      pairing: async (...a) => ({ ...(await stubPromBrowse.pairing(...a)), many: 'both' }),
    });
    const p = await openProm(long('rate(press_strokes_total[w])'), { tenant: 'sandbox', api });
    const { user, dialog } = await ask('group_left', /^group_left, /);
    await user.type(within(dialog).getByRole('searchbox'), 'firmware info');
    await user.click(
      await within(dialog).findByRole('option', { name: 'Labels of press_firmware_info' }),
    );
    await user.click(await screen.findByRole('option', { name: 'firmware' }));
    await waitText(p, `rate(press_strokes_total[w]) * on (press) ${LENT}`);
  });
  it('group by it in one press', async () => {
    const p = await openProm(long('rate(press_strokes_total[w])'), { tenant: 'sandbox' });
    await press('label', 'Group by firmware');
    await waitText(p, `sum by (firmware) (rate(press_strokes_total[w]) * on (press) ${LENT})`);
  });
  it('some have no partner: the row says so before, the page after', async () => {
    const { api } = listApi({
      lenders: async (...a) =>
        (await stubPromBrowse.lenders(...a)).map((x) => ({ ...x, left: 683, paired: 612 })),
    });
    await openProm(long('rate(press_strokes_total[w])'), { tenant: 'sandbox', api });
    const offer = await row('label', 'firmware from press_firmware_info, 612 of 683');
    expect(offer.dataset['tip']).toBe(
      'From press_firmware_info. 71 of 683 series have no partner there and won’t show.',
    );
    fireEvent.click(offer);
    await waitFor(() => {
      expect(said()).toContain('71 series have no partner in press_firmware_info.');
    });
  });
  it('a label that would clash is narrowed by the filters, and that is said', async () => {
    const { api } = listApi({
      pairing: async (t, a, s) => {
        const x = await stubPromBrowse.pairing(t, a, s);
        return a.with.matchers.length > 0 ? x : { ...x, brings: [], clash: ['firmware'] };
      },
    });
    const q = 'press_strokes_total{press="press-1"}';
    const p = await openProm(long(`rate(${q}[w])`), { tenant: 'sandbox', api });
    const { user, dialog } = await ask('group_left', /^group_left, /);
    await user.type(within(dialog).getByRole('searchbox'), 'firmware info');
    await user.click(
      await within(dialog).findByRole('option', { name: 'Labels of press_firmware_info' }),
    );
    const label = await screen.findByRole('option', { name: 'firmware' });
    expect(screen.getByText(/press_firmware_info is filtered by press too\./)).toBeInTheDocument();
    await user.click(label);
    await waitText(
      p,
      `rate(${q}[w]) * on (press) ${LENT.replace('_info)', '_info{press="press-1"})')}`,
    );
  });
});

describe('unit:applied-steps labels made of others', () => {
  it('a part of one, with what it gives', async () => {
    const p = await openProm('node_memory_free_bytes');
    const { user, dialog } = await ask('label_replace', /^label_replace, /);
    await user.click(within(dialog).getByRole('button', { name: /^From: / }));
    await user.click(await screen.findByRole('option', { name: 'instance' }));
    await user.click(await screen.findByRole('button', { name: /^Part: / }));
    await user.click(await screen.findByRole('option', { name: 'up to the :' }));
    expect(await screen.findByText(/^(10\.0\.\d\.\d+):9100 gives \1$/)).toBeInTheDocument();
    await user.type(screen.getByRole('textbox', { name: 'New label' }), 'host{Enter}');
    const text = 'label_replace(node_memory_free_bytes, "host", "$1", "instance", "([^:]*).*")';
    await waitText(p, text);
    await user.click(await field('Values of label_replace'));
    const name = await screen.findByRole('textbox', { name: 'New label' });
    await user.clear(name);
    await user.type(name, 'cluster');
    expect(screen.getByText('Takes the place of cluster.')).toBeInTheDocument();
    await user.clear(name);
    await user.type(name, 'box{Enter}');
    await waitText(p, text.replace('host', 'box'));
  });
  it('a pattern that only the database can read is taken, one that is none isn’t', async () => {
    const p = await openProm('node_memory_free_bytes');
    const { user, dialog } = await ask('label_replace', /^label_replace, /);
    await user.click(within(dialog).getByRole('button', { name: /^From: / }));
    await user.click(await screen.findByRole('option', { name: 'instance' }));
    await user.click(await screen.findByRole('button', { name: /^Part: / }));
    await user.click(await screen.findByRole('option', { name: 'a pattern' }));
    await user.type(screen.getByRole('textbox', { name: 'New label' }), 'host');
    const pattern = await screen.findByRole('textbox', { name: 'Pattern' });
    fireEvent.change(pattern, { target: { value: '(10' } });
    expect(screen.getByRole('button', { name: 'Add' })).toBeDisabled();
    expect(pattern).toHaveAttribute('aria-invalid', 'true');
    fireEvent.change(pattern, { target: { value: '(?U)(10.*):.*' } });
    expect(pattern).not.toHaveAttribute('aria-invalid');
    expect(screen.queryByText(/ gives /)).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Add' }));
    await waitText(
      p,
      'label_replace(node_memory_free_bytes, "host", "$1", "instance", "(?U)(10.*):.*")',
    );
  });
  it('several joined', async () => {
    const p = await openProm(G);
    const { user, dialog } = await ask('label_join', /^label_join, /);
    for (const l of ['service', 'namespace'])
      await user.click(within(dialog).getByRole('option', { name: l }));
    await user.type(within(dialog).getByRole('textbox', { name: 'New label' }), 'both{Enter}');
    await waitText(p, `label_join(${G}, "both", "-", "service", "namespace")`);
  });
});

describe('unit:pattern-form', () => {
  const open = async (q = G) => {
    const p = await openProm(q);
    await press('label', /^service/);
    await press('value', 'Pattern');
    return { p, text: await screen.findByRole('textbox', { name: 'Text to look for in service' }) };
  };
  it.each<readonly [string, string, string]>([
    ['contains', 'c.h', '=~".*c\\\\.h.*"'],
    ['starts with', 'c', '=~"c.*"'],
    ['ends with', 't', '=~".*t"'],
    ['matches', 'c(art|heckout)', '=~"c(art|heckout)"'],
  ])('%s', async (how, words, want) => {
    const user = userEvent.setup();
    const { p, text } = await open();
    if (how !== 'contains') {
      await user.click(screen.getByRole('button', { name: /^How it fits: / }));
      await user.click(await screen.findByRole('option', { name: how }));
    }
    fireEvent.change(text, { target: { value: words } });
    await user.click(screen.getByRole('button', { name: 'Add' }));
    await waitText(p, `${G}{service${want}}`);
  });
  it('says how much fits, and is changed where it stands', async () => {
    const user = userEvent.setup();
    const { p, text } = await open(`${G}{namespace="shop",service=~"ca.*"}`);
    fireEvent.change(text, { target: { value: 'rt' } });
    expect(await screen.findByText(/^Fits \d+ of \d+ series$/)).toBeInTheDocument();
    fireEvent.keyDown(text, { key: 'Escape' });
    expect(screen.queryByRole('textbox', { name: /^Text to look for/ })).toBeNull();
    await user.click(await screen.findByRole('button', { name: 'Change: starts with ca' }));
    const old = await screen.findByRole('textbox', { name: /^Text to look for/ });
    expect(old).toHaveValue('ca');
    fireEvent.change(old, { target: { value: 'ch' } });
    await user.click(screen.getByRole('button', { name: 'Not' }));
    await user.click(screen.getByRole('button', { name: 'Change' }));
    await waitText(p, `${G}{namespace="shop",service!~"ch.*"}`);
  });
  it('all that a search finds', async () => {
    const p = await openProm(G);
    await press('label', /^service/);
    await row('value', /^service checkout/);
    search('value', 'ca');
    await press('value', 'All with “ca”');
    await waitText(p, `${G}{service=~".*ca.*"}`);
  });
  it('opens by P', async () => {
    await openProm(G);
    const service = await row('label', /^service/);
    act(() => {
      service.focus();
    });
    fireEvent.keyDown(service, { key: 'p' });
    expect(
      await screen.findByRole('textbox', { name: 'Text to look for in service' }),
    ).toHaveFocus();
  });
});

describe('unit:prom-page-line the Inspector', () => {
  const LINE = ser(1, { service: 'cart', namespace: 'shop' }, [1, 2]);
  const inspect = async (q: string) => {
    const { api } = listApi();
    spyRange(api, [range([LINE])]);
    const p = await openProm(q, { api });
    await ready();
    await waitFor(() => {
      act(() => {
        resizeAll(1000, 240);
      });
      expect(p.engine.frames.length).toBeGreaterThan(0);
    });
    act(() => {
      p.engine.frames.at(-1)?.emit('select', {
        source: 'pointer',
        item: { kind: 'point', key: LINE.key, tMs: LINE.timestamps[0] ?? 0, value: 1 },
      });
    });
    return {
      ...p,
      sheet: await waitFor(() => {
        const el = document.querySelector<HTMLElement>('[data-inspector]');
        if (el === null) throw new Error('no Inspector');
        return el;
      }),
    };
  };
  it('Only leaves just this value of the label', async () => {
    const { sheet, ...p } = await inspect(`${G}{service=~"cart|checkout"}`);
    fireEvent.click(await within(sheet).findByRole('button', { name: 'Only service cart' }));
    await waitText(p, `${G}{service="cart"}`);
  });
  it('Not leaves it out', async () => {
    const { sheet, ...p } = await inspect(G);
    fireEvent.click(await within(sheet).findByRole('button', { name: 'Not service cart' }));
    await waitText(p, `${G}{service!="cart"}`);
  });
});

describe('unit:prom-page-rank which lines a top keeps', () => {
  const q = `topk(5, ${G})`;
  const open = async (rank: PlannedRank | null, text = q, extra = '') => {
    const { api } = listApi();
    const planned = plannedAs(G, rank === null ? {} : { rank });
    const calls = spyRange(api, [range([ser(1, { service: 'cart' }, [1, 2])], undefined, planned)]);
    const p = await openProm(text, { api, extra });
    act(() => {
      resizeAll(1000, 240);
    });
    await screen.findByRole('table');
    return { ...p, calls };
  };
  const BY_MEAN = { applied: true, op: 'topk', k: 5, grouped: false, by: 'mean' } as const;
  it('is one small menu in plain words', async () => {
    const user = userEvent.setup();
    const p = await open(BY_MEAN);
    const menu = await screen.findByRole('button', { name: 'Lines kept: Top 5 by average' });
    expect(screen.queryByText('Rank series by')).toBeNull();
    expect(screen.queryByRole('note')).toBeNull();
    await user.click(menu);
    const names = screen.getAllByRole('menuitemradio').map((o) => o.textContent);
    expect(names).toEqual([
      'by average',
      'by highest value',
      'by 95th percentile',
      'by latest value',
      'chosen anew at each moment',
    ]);
    await user.click(screen.getByRole('menuitemradio', { name: 'by highest value' }));
    await waitFor(() => {
      expect(p.router.state.location.search).toContain('rank=max');
    });
  });
  it('of each group, and the lowest', async () => {
    await open({ ...BY_MEAN, op: 'bottomk', grouped: true, by: 'last' }, q, '&rank=last');
    await screen.findByRole('button', { name: 'Lines kept: Lowest 5 of each by latest value' });
  });
  it('says that they are chosen anew at each moment', async () => {
    await open(null, q, '&rank=step');
    await screen.findByRole('button', { name: 'Lines kept: Top at each moment' });
  });
  it('says nothing of the highest or lowest before the answer', async () => {
    const { api } = listApi();
    spyRange(api, [HOLD]);
    await openProm(`bottomk(5, ${G})`, { api });
    act(() => {
      resizeAll(1000, 240);
    });
    await screen.findByRole('button', { name: 'Lines kept: by average' });
  });
  it('offers nothing where it would change nothing, and says why', async () => {
    await open({ applied: false, by: 'mean', reason: 'shape' }, `sum(${q})`);
    const note = await screen.findByRole('note');
    expect(note).toHaveTextContent('Top at each moment');
    expect(note).toHaveAccessibleName(
      'Top at each moment: more is done with the lines after they are chosen',
    );
    expect(screen.queryByRole('button', { name: /^Lines kept/ })).toBeNull();
    // By the keys the reason shows too.
    fireEvent.keyDown(document.body, { key: 'Tab' });
    act(() => {
      note.focus();
    });
    expect(await screen.findByRole('tooltip')).toHaveTextContent(
      'more is done with the lines after they are chosen',
    );
  });
  it('isn’t there without a top', async () => {
    await open(null, G);
    expect(screen.queryByRole('button', { name: /^Lines kept/ })).toBeNull();
  });
});
