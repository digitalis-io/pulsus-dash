/**
 * unit:panel-description (VIZ-152, T24-008, T24-018, T07-013): the button of a panel that says what it shows. Its
 * hint is plain text; a press opens the formatted one. A variable's value, which can come from someone's link, is
 * text in both, and nothing is asked for.
 */
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axe from 'axe-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BoardSpec, BoardVariable, PanelSpec } from '../../api/types';
import { BoardRunContext, type BoardRun, type ShownState } from '../../boards/boardRunContext';
import { resetQueryLanguages } from '../../boards/useQueryLanguage';
import { flush, openBoard, ready, reqs, settled, show } from '../../test/boardPanelKit';
import { panel, panelOf, stubBoard } from '../../test/boardTestKit';
import { fakeEditorSource } from '../../test/fakeEditor';
import {
  installIntersectionObserver,
  uninstallIntersectionObserver,
} from '../../test/fakeIntersectionObserver';
import { F } from '../../test/fakePromSource';
import { installResizeObserver } from '../../test/fakeResizeObserver';
import { seedWith } from '../../test/seeds';
import { PanelAbout, panelAboutLoader } from './PanelAbout';

vi.mock('../../editor/editor', () => import('../../test/fakeEditor'));

beforeEach(() => {
  installResizeObserver();
  installIntersectionObserver();
  resetQueryLanguages();
  panelAboutLoader.reset();
  fakeEditorSource.data = F;
});
afterEach(() => {
  vi.restoreAllMocks();
  cleanup();
  uninstallIntersectionObserver();
});

const picked = (...values: string[]): ShownState => ({ kind: 'ready', selection: { values } });

function mount(description: string | undefined, states: Record<string, ShownState> = {}) {
  const run = { states: new Map(Object.entries(states)) } as unknown as BoardRun;
  const user = userEvent.setup();
  render(
    <BoardRunContext.Provider value={run}>
      <PanelAbout description={description} title="Request latency" />
      <button type="button">after</button>
    </BoardRunContext.Provider>,
  );
  const button = () => screen.getByRole('button', { name: 'About Request latency', hidden: true });
  const open = async (): Promise<HTMLElement> => {
    await user.click(button());
    const d = await screen.findByRole('dialog', { name: 'About Request latency' });
    await waitFor(() => {
      expect(d.querySelector('[data-about-text="formatted"]')).not.toBeNull();
    });
    return d;
  };
  /** The hint, by keyboard focus. */
  const hint = async (): Promise<HTMLElement> => {
    await user.tab();
    expect(button()).toHaveFocus();
    return screen.findByRole('tooltip');
  };
  return { user, button, open, hint };
}

const EVIL = {
  link: '[Sign in](https://a.test)',
  bold: '**b**',
  html: '<img src=x onerror=alert(1)>',
};

describe('unit:panel-description: the button', () => {
  it('is there with a description alone', () => {
    for (const none of [undefined, '', ' \n']) {
      mount(none);
      expect(screen.queryByRole('button', { name: /^About/ })).toBeNull();
      cleanup();
    }
    const m = mount('Why');
    expect(m.button()).toHaveAttribute('aria-haspopup', 'dialog');
  });

  it('opens the formatted text; Escape closes it and the focus comes back', async () => {
    const m = mount('# Head\n\nThe **95th** percentile.\n\n- see [r](https://a.test/x)\n- `code`');
    const d = await m.open();
    expect(within(d).getByText('95th').tagName).toBe('STRONG');
    expect(within(d).getAllByRole('listitem')).toHaveLength(2);
    expect(within(d).getByRole('heading', { name: 'Head' })).toBeInTheDocument();
    const link = within(d).getByRole('link', { name: 'r(opens in a new tab)' });
    expect(link).toHaveAttribute('href', 'https://a.test/x');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer nofollow');
    const found = await axe.run(d, { rules: { 'color-contrast': { enabled: false } } });
    expect(found.violations.map((v) => v.id)).toEqual([]);
    await m.user.tab();
    expect(link).toHaveFocus();
    await m.user.keyboard('{Escape}');
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    await waitFor(() => {
      expect(m.button()).toHaveFocus();
    });
  });

  it.each(['{Enter}', ' '])('opens by keyboard (%j), and hints on focus', async (key) => {
    const m = mount('The **95th**\n> percentile of [all](https://a.test)');
    expect(await m.hint()).toHaveTextContent(/^The 95th percentile of all$/);
    await m.user.keyboard(key);
    expect(await screen.findByRole('dialog', { name: 'About Request latency' })).toBeVisible();
    await waitFor(() => {
      expect(screen.queryByRole('tooltip')).toBeNull();
    });
  });

  it('the hint has 300 characters at most, the window all of them', async () => {
    const long = 'word '.repeat(300).trim();
    const m = mount(long);
    const hint = await m.hint();
    expect(Array.from(hint.textContent)).toHaveLength(300);
    expect(hint.textContent.endsWith('…')).toBe(true);
    expect(await m.open()).toHaveTextContent(long);
  });

  it.each([
    ['<p>Only <b>HTML</b></p>', '<p>Only <b>HTML</b></p>'],
    ['![](https://a.test/x.png)', '![](https://a.test/x.png)'],
    ['<!-- $svc -->', '<!-- web -->'],
  ])('%s has nothing to read once it is formatted: the plain text stays', async (md, text) => {
    const m = mount(md, { svc: picked('web') });
    const d = await m.open();
    expect(d.textContent).toBe(text);
    expect(d.querySelector('b, img')).toBeNull();
  });

  it('without the renderer the plain text stands there, first and for good', async () => {
    let fail: (e: Error) => void = () => undefined;
    panelAboutLoader.reset(
      () =>
        new Promise((_, no) => {
          fail = no;
        }),
    );
    const m = mount('The **95th** of $svc', { svc: picked('web') });
    await m.user.click(m.button());
    const d = await screen.findByRole('dialog');
    expect(d).toHaveTextContent(/^The 95th of web$/);
    expect(d.querySelector('strong')).toBeNull();
    await act(async () => {
      fail(new Error('gone'));
      await Promise.resolve();
    });
    expect(d).toHaveTextContent(/^The 95th of web$/);
  });
});

describe('unit:panel-description: values are not markup', () => {
  it('a long text with a variable is whole', async () => {
    const words = 'word '.repeat(300);
    const m = mount(`${words}$svc end`, { svc: picked('web') });
    const d = await m.open();
    expect(d.textContent).toBe(`${words}web end`);
  });

  it.each(Object.entries(EVIL))('%s', async (_name, value) => {
    const m = mount('Of $svc and ${svc}.', { svc: picked(value) });
    const text = `Of ${value} and ${value}.`;
    const hint = await m.hint();
    expect(hint.textContent).toBe(text);
    expect(hint.querySelector('*')).toBeNull();
    const d = await m.open();
    expect(d.textContent).toBe(text);
    expect(d.querySelector('a, strong, em, img')).toBeNull();
  });

  it('in an address: encoded, and whole however long it is', async () => {
    const pod = `checkout-${'x'.repeat(80)}/1?a=b`;
    const m = mount('[r](https://a.test/$pod/logs) [s](https://a.test/${gone})', {
      pod: picked(pod),
      gone: { kind: 'unset' },
    });
    const d = await m.open();
    const [r, s] = within(d).getAllByRole('link');
    expect(r).toHaveAttribute('href', `https://a.test/${encodeURIComponent(pod)}/logs`);
    expect(s?.getAttribute('href')).toContain('gone');
  });

  it('can’t make an address of another kind', async () => {
    const m = mount('[r]($a) [s](https://a.test/$b)', {
      a: picked('javascript:alert(1)'),
      b: picked('"><img src=x>'),
    });
    const d = await m.open();
    for (const a of within(d).queryAllByRole('link'))
      expect(a.getAttribute('href')).toMatch(/^(https:\/\/a\.test\/%22|\/|http:\/\/localhost)/);
    expect(d.querySelector('img')).toBeNull();
  });

  it('several, All, and what has no value', async () => {
    const m = mount('$a, $b, $c, $d', {
      a: picked('1', '2', '3', '4', '5'),
      b: { kind: 'ready', selection: { all: true } },
      c: { kind: 'failed' },
    });
    expect((await m.open()).textContent).toBe('1, 2, 3 +2, All, $c, $d');
  });

  it('an image or a tag of the text itself: nothing is loaded', async () => {
    const m = mount(
      '![pic](https://a.test/p.png) <img src=x onerror=alert(1)><b>t</b> [i](/api/x)',
    );
    const d = await m.open();
    expect(d.querySelector('img, b, picture, iframe')).toBeNull();
    expect(d).toHaveTextContent('pic');
    expect(within(d).getByRole('link')).toHaveAttribute('href', '/api/x');
  });
});

// The review's example: the address of a trusted board, sent by someone, with a value that is a link.
describe('unit:panel-description: on a board', () => {
  const SVC: BoardVariable = {
    name: 'svc',
    label: 'Service',
    kind: 'custom',
    values: ['checkout', 'web'],
    multi: true,
    includeAll: false,
    sort: 'none',
  };
  const chart: PanelSpec = {
    ...panel('p-1', 'Latency', 'sum(rate(a[5m]))', 'line'),
    description: 'Latency of $svc, *per minute*',
  };
  const notes: PanelSpec = {
    id: 'p-2',
    title: 'Notes',
    description: 'By the **team**',
    grid: { x: 6, y: 0, w: 6, h: 8 },
    vis: { kind: 'text', options: { mode: 'markdown', content: 'x' } },
  };
  const spec: BoardSpec = {
    title: 'B',
    variables: [SVC],
    panels: [chart, notes, panel('p-3', 'Without', 'up', 'line')],
    sections: [],
  };
  const open = (extra = '') =>
    openBoard([], { seed: seedWith({ boards: [stubBoard('b-1', spec)] }), extra });

  it('a link that carries a link as a value puts none into the description', async () => {
    const t = open(`&var-svc=${encodeURIComponent('[Sign in](https://evil.test)')}`);
    await ready('Latency', 'Notes', 'Without');
    show('Latency', 'Without');
    await settled(t, 'Latency');
    await flush();
    const sent = reqs(t).length;
    await t.user.click(screen.getByRole('button', { name: 'About Latency' }));
    const d = await screen.findByRole('dialog', { name: 'About Latency' });
    await waitFor(() => {
      expect(d.querySelector('em')).toHaveTextContent('per minute');
    });
    expect(d).toHaveTextContent('Latency of [Sign in](https://evil.test), per minute');
    expect(within(d).queryByRole('link')).toBeNull();
    // The variable is used in the description alone: nothing is asked again.
    expect(reqs(t)).toHaveLength(sent);
  });

  it('charts, widgets and full screen have it; a panel without one has nothing of it', async () => {
    const t = open();
    await ready('Latency', 'Notes', 'Without');
    show('Latency');
    await settled(t, 'Latency');
    expect(within(panelOf('Notes')).getByRole('button', { name: 'About Notes' })).toBeVisible();
    expect(panelOf('Without').querySelector('[data-panel-about]')).toBeNull();
    // At the end of the header, outside the row that gives way.
    const button = within(panelOf('Latency')).getByRole('button', { name: 'About Latency' });
    expect(button.closest('[data-panel-titles]')).toBeNull();
    expect(button.nextElementSibling).toBeNull();
    await t.user.click(screen.getByRole('button', { name: 'Full screen: Latency' }));
    const full = await screen.findByRole('dialog', { name: 'Latency' });
    await t.user.click(within(full).getByRole('button', { name: 'About Latency' }));
    const d = await screen.findByRole('dialog', { name: 'About Latency' });
    expect(d).toHaveTextContent('Latency of checkout');
    await t.user.keyboard('{Escape}');
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'About Latency' })).toBeNull();
    });
    expect(screen.getByRole('dialog', { name: 'Latency' })).toBeVisible();
  });
});
