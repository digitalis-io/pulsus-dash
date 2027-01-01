import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { t } from '../src/i18n/t.ts';
import { LEVEL_NAME } from '../src/logs/levels.ts';
import { scanLabelInName } from '../src/test/labelInName.ts';
import { createAnnotation, deleteAnnotations } from './annotationApi.ts';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { createBoard, deleteBoard } from './boardApi.ts';
import { AREAS, DEEP, many, openTree, rowOf, seedTree } from './boardTreeKit.ts';
import {
  ALL_PAGES,
  dropTreeLabels,
  EXPLORE_RESULT,
  LOGS_RESULT,
  frame,
  GALLERY_IDS,
  GALLERY_URL,
  galleryReady,
  open,
  openPicker,
  openUserMenu,
  SHELL_PAGES,
} from './helpers.ts';
import { contactSeeds, seedContacts } from './contactSeeds.ts';
import { ruleSeeds, seedRules } from './ruleSeeds.ts';
import { seedSilences } from './silenceSeeds.ts';

const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

/** axe's label-in-name rule (WCAG 2.5.3): it must run in every state (#145). */
const LABEL_RULE = 'label-content-name-mismatch';

/**
 * Rules not run in one engine and state, with the reason. Firefox's page crashes inside axe's
 * `label` rule once a kit text field has been typed into or focused by the pointer (reproduced
 * with the panel editor's Title, in its field-errors state too, and the filter dialog's Label as
 * well); Chromium and WebKit run every rule in these states.
 */
const ENGINE_SKIPS: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>> = {
  firefox: {
    'b-1 edit with sections': ['label'],
    'b-1 add filter with error': ['label'],
    'b-1 edit, editor field errors': ['label'],
    // The same crash with the panel editor's PromQL editor loaded (plan #64).
    'b-1 edit, PromQL editor': ['label'],
    'b-1 edit, metric picker open': ['label'],
    'b-1 edit, partial data popover': ['label'],
    // The same crash with the panel editor's threshold rows (#64 Part B).
    'b-1 edit, thresholds': ['label'],
  },
};

/**
 * Waits for the page's running animations (a popover's scale-in, a dialog's fade, #282): mid-way
 * an element is translucent or scaled, so its contrast and box are not its settled ones.
 */
async function settled(page: Page): Promise<void> {
  await page.evaluate(() =>
    Promise.all(
      document
        .getAnimations()
        // A list's fade (VL-029) follows its scroll position and never finishes.
        .filter((a) => a.timeline === document.timeline)
        .filter((a) => a.effect?.getComputedTiming().iterations !== Infinity)
        .map((a) => a.finished.catch(() => undefined)),
    ).then(() => undefined),
  );
}

async function seriousViolations(
  page: Page,
  state = '',
  o: { include?: string; skip?: readonly string[] } = {},
): Promise<string[]> {
  await settled(page);
  const engine = page.context().browser()?.browserType().name() ?? '';
  const skip = [...(ENGINE_SKIPS[engine]?.[state] ?? []), ...(o.skip ?? [])];
  const include = o.include;
  const builder = new AxeBuilder({ page }).withTags(TAGS).disableRules(skip);
  const r = await (include === undefined ? builder : builder.include(include)).analyze();
  dropTreeLabels(r.violations);
  const out = r.violations
    .filter((v) => v.nodes.length > 0)
    .filter((v) => v.impact === 'serious' || v.impact === 'critical')
    .map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`);
  const ran = [r.violations, r.passes, r.incomplete, r.inapplicable].some((l) =>
    l.some((x) => x.id === LABEL_RULE),
  );
  if (!ran) out.push(`${LABEL_RULE}: did not run`);
  // The strict scan (#145): axe skips one-letter and "aa"/"abc" visible text; this does not.
  // `undefined` scans the default root, document.body.
  out.push(...(await page.evaluate(scanLabelInName, undefined)));
  return out;
}

async function smallTargets(page: Page, except: string | null = null): Promise<string[]> {
  await settled(page);
  return page.evaluate((except) => {
    const sel =
      'a, button, input, [role^=menuitem], [role=checkbox], [role=option], [role=gridcell] button, [role=gridcell] [role=button]';
    const out: string[] = [];
    // Screen-reader-only content (React Aria's VisuallyHidden: clip-path inset(50%)) is not a target.
    const visuallyHidden = (el: Element): boolean => {
      for (let e: Element | null = el; e !== null; e = e.parentElement) {
        const s = getComputedStyle(e);
        if (s.clipPath === 'inset(50%)') return true;
      }
      return false;
    };
    for (const el of document.querySelectorAll<HTMLElement>(sel)) {
      if (visuallyHidden(el) || (except !== null && el.closest(except) !== null)) continue;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      const visible =
        r.width > 0 &&
        r.height > 0 &&
        s.visibility !== 'hidden' &&
        el.closest('[aria-hidden="true"]') === null;
      if (!visible || el.closest('[data-outside-month]') !== null) continue;
      if (r.width < 24 || r.height < 24) {
        out.push(
          `${el.tagName.toLowerCase()} "${el.getAttribute('aria-label') ?? el.textContent}" ${String(Math.round(r.width))}×${String(Math.round(r.height))}`,
        );
      }
    }
    return out;
  }, except);
}

test.describe('e2e:a11y-rooms axe', () => {
  for (const theme of ['dark', 'light'] as const) {
    for (const url of ALL_PAGES) {
      test(`${theme} ${url}`, async ({ page }) => {
        await page.addInitScript((t) => {
          localStorage.setItem('pulsus-dash.theme', t);
        }, theme);
        await open(page, url);
        expect(await seriousViolations(page)).toEqual([]);
      });
    }
  }

  // The rule editor (T16-003): a window that is too short for its data and the press that lengthens it, missing data
  // told of only when asked, and what a failing query does, unfolded.
  for (const theme of ['dark', 'light'] as const) {
    test(`${theme} rule editor: a short window, missing data`, async ({ page }) => {
      await page.addInitScript((t) => {
        localStorage.setItem('pulsus-dash.theme', t);
      }, theme);
      await open(page, '/t/demo/alerts/rules/new');
      const query = page.getByRole('textbox', { name: 'Query A' });
      await query.click();
      await page.keyboard.insertText('sum(rate(process_cpu_seconds_total[1m])) by (namespace)');
      await page.getByRole('textbox', { name: 'Title' }).click();
      const note = page.locator('[data-short-window="A"]');
      await expect(note).toContainText('arrives about every 30s');
      const tell = page.getByRole('checkbox', { name: 'Also tell me when the data stops' });
      await expect(tell).not.toBeChecked();
      await page.getByText('When the query fails', { exact: true }).first().click();
      await expect(page.getByRole('button', { name: /Tell me after two failed/ })).toBeVisible();
      expect(await seriousViolations(page)).toEqual([]);
      expect(await smallTargets(page, 'p')).toEqual([]);
      await note.getByRole('button', { name: 'Use 5m in A' }).click();
      await expect(query).toContainText('[5m]');
      await expect(note).toBeHidden();
    });
  }

  // Contact points (#763 §5.3): the list, a new one with every kind's form, and one with errors.
  for (const theme of ['dark', 'light'] as const) {
    test(`${theme} contact points: list, editor, errors`, async ({ page }) => {
      await page.addInitScript((t) => {
        localStorage.setItem('pulsus-dash.theme', t);
      }, theme);
      await open(page, '/t/demo/alerts/contact-points');
      await expect(page.getByRole('link', { name: 'Ops webhook' })).toBeVisible();
      expect(await seriousViolations(page)).toEqual([]);
      expect(await smallTargets(page)).toEqual([]);
      await open(page, '/t/demo/alerts/contact-points/new');
      await page.getByRole('button', { name: /^Slack/ }).click();
      for (const kind of [
        'Microsoft Teams',
        'PagerDuty',
        'incident\\.io',
        'Jira',
        'Email',
        'Webhook',
        'Web push',
      ]) {
        await page.getByRole('button', { name: 'Add integration' }).click();
        await page.getByRole('menuitem', { name: new RegExp(`^${kind}`) }).click();
      }
      for (const more of await page.getByRole('button', { name: 'Advanced' }).all()) {
        await more.click();
      }
      expect(await seriousViolations(page)).toEqual([]);
      expect(await smallTargets(page)).toEqual([]);
      await page.getByRole('button', { name: 'Save', exact: true }).click();
      await expect(page.getByRole('alert')).toBeFocused();
      expect(await seriousViolations(page)).toEqual([]);
    });
  }

  // Routing (#764 §5.3): the page, a form with errors, Try it, and a conflict.
  for (const theme of ['dark', 'light'] as const) {
    test(`${theme} routing: list, form, Try it, conflict`, async ({ page }) => {
      await page.addInitScript((t) => {
        localStorage.setItem('pulsus-dash.theme', t);
      }, theme);
      const clean = async (): Promise<void> => {
        expect(await seriousViolations(page)).toEqual([]);
        expect(await smallTargets(page)).toEqual([]);
      };
      const panel = page.locator('[data-panel]');
      const add = async (parent: string | null, value: string): Promise<void> => {
        if (parent === null) await page.getByRole('button', { name: 'Add route' }).click();
        else {
          await page.getByRole('button', { name: `Actions for route ${parent}` }).click();
          await page.getByRole('menuitem', { name: 'Add a route inside' }).click();
        }
        await panel.getByRole('combobox', { name: 'Label 1' }).fill('team');
        await panel.getByRole('combobox', { name: 'Value 1' }).fill(value);
        await panel.getByRole('button', { name: 'Save route' }).click();
        await expect(page.getByText(/^Saved as v/)).toBeVisible();
      };
      await open(page, '/t/demo/alerts/routing');
      await expect(page.getByText('All alerts go to one place.')).toBeVisible();
      await clean();
      await add(null, 'payments');
      await add('1', 'cards');
      const tryIt = page.locator('[data-try]');
      await tryIt.getByRole('combobox', { name: 'Label 1' }).fill('team');
      await tryIt.getByRole('combobox', { name: 'Value 1' }).fill('payments');
      await expect(tryIt.getByText('Goes to')).toBeVisible();
      await clean();
      await page.getByRole('button', { name: 'Add route' }).click();
      await expect(panel.locator('[data-impact]')).toHaveAttribute('aria-busy', 'false');
      await clean();
      // The suggestions of a rule's own labels are open while a label is typed.
      await panel.getByRole('button', { name: 'Remove label 1' }).click();
      await expect(panel.getByText('This route takes every alert.')).toBeVisible();
      await clean();
    });
  }

  // The list of rules (T08 §4.7): its filters as chips, one open, and nothing found; also on a phone.
  for (const theme of ['dark', 'light'] as const) {
    test(`${theme} alert rules: list, filters, empty, narrow`, async ({ page }) => {
      await page.addInitScript((t) => {
        localStorage.setItem('pulsus-dash.theme', t);
      }, theme);
      await seedRules(page);
      const clean = async (): Promise<void> => {
        expect(await seriousViolations(page)).toEqual([]);
        expect(await smallTargets(page)).toEqual([]);
      };
      await open(page, '/t/demo/alerts/rules?severity=SEV2&team=storefront');
      await expect(page.locator('[data-rule-row]')).toHaveCount(1);
      await clean();
      await page.getByRole('button', { name: /^Kind/ }).click();
      await expect(page.getByRole('option', { name: 'Absence' })).toBeVisible();
      await clean();
      await page.getByRole('option', { name: 'Absence' }).click();
      await expect(page.getByText('No rule matches')).toBeVisible();
      await clean();
      await page.setViewportSize({ width: 390, height: 844 });
      await open(page, '/t/demo/alerts/rules');
      await expect(page.locator('[data-rule-row]')).toHaveCount(ruleSeeds.length);
      await clean();
      await seedSilences(page);
      await open(page, '/t/demo/alerts/silences');
      await expect(page.locator('[data-silence]')).toHaveCount(6);
      await clean();
      await seedContacts(page);
      for (const width of [390, 1440]) {
        await page.setViewportSize({ width, height: 844 });
        await open(page, '/t/demo/alerts/contact-points');
        await expect(page.locator('tbody tr')).toHaveCount(contactSeeds.length);
        await clean();
        await open(page, '/t/demo/alerts/routing');
        await expect(page.locator('[data-route]')).toHaveCount(5);
        await clean();
      }
      // The pages of one thing: a contact point with its forms open, and a rule, whose link in a sentence is no target by itself.
      await open(page, '/t/demo/alerts/contact-points/payments');
      for (const more of await page.locator('[data-integration] h3 button').all()) {
        await more.click();
      }
      await clean();
      await open(page, '/t/demo/alerts/rules');
      await page.locator('[data-rule-row] a').first().click();
      await expect(page.locator('[data-rule-yaml]')).toBeVisible();
      expect(await seriousViolations(page)).toEqual([]);
      expect(await smallTargets(page, 'p')).toEqual([]);
    });
  }

  // Silences (ALR-077, ALR-078): the list, the form with the week, and the dialog over an alert, each with what it asks.
  for (const theme of ['dark', 'light'] as const) {
    test(`${theme} silences: list, form, dialog`, async ({ page }) => {
      await page.addInitScript((t) => {
        localStorage.setItem('pulsus-dash.theme', t);
      }, theme);
      await seedSilences(page);
      const clean = async (): Promise<void> => {
        expect(await seriousViolations(page)).toEqual([]);
        expect(await smallTargets(page)).toEqual([]);
      };
      await open(page, '/t/demo/alerts/silences');
      await expect(page.locator('[data-silence]')).toHaveCount(6);
      await clean();
      await open(page, '/t/demo/alerts/silences/patch');
      await page.getByRole('button', { name: /turn into/ }).click();
      await expect(page.locator('[data-muted-count]')).not.toHaveText('0');
      await clean();
      await page.getByRole('button', { name: /^Start day/ }).click();
      await expect(page.getByRole('dialog', { name: 'Start day' })).toBeVisible();
      await clean();
      await open(page, '/t/demo/alerts/history?from=now-6h&to=now&refresh=off');
      await page.locator('[data-silence]').first().click();
      const form = page.getByRole('dialog', { name: /^Silence: / });
      await form.getByRole('button', { name: /^Another time/ }).click();
      for (const line of await form.locator('label').all()) await line.click();
      await expect(form.locator('[data-muted-count]')).toHaveText('5');
      await form.getByRole('button', { name: 'Restart' }).click();
      await clean();
      await form.getByRole('button', { name: /^Silence until/ }).click();
      await expect(form.getByRole('alertdialog')).toBeVisible();
      await clean();
    });
  }

  // Alert history (#792 §5): the list, its filters, nothing found, and the narrow page.
  for (const theme of ['dark', 'light'] as const) {
    test(`${theme} alert history: list, filters, empty, narrow`, async ({ page }) => {
      await page.addInitScript((t) => {
        localStorage.setItem('pulsus-dash.theme', t);
      }, theme);
      const clean = async (): Promise<void> => {
        expect(await seriousViolations(page)).toEqual([]);
        expect(await smallTargets(page)).toEqual([]);
      };
      const url = '/t/demo/alerts/history?from=now-6h&to=now&refresh=off';
      await open(page, url);
      await expect(page.locator('[data-event]')).toHaveCount(10);
      await clean();
      // Share (#794): the answer in its row, and the link to copy by hand.
      const share = page
        .locator('[data-event]')
        .nth(1)
        .getByRole('button', { name: /^Share / });
      for (const works of [true, false]) {
        await page.evaluate((ok) => {
          const writeText = () => (ok ? Promise.resolve() : Promise.reject(new Error('denied')));
          Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: { writeText },
          });
        }, works);
        await share.click();
        await expect(
          page.getByText(works ? 'Link copied' : 'Could not copy the link'),
        ).toBeVisible();
        await clean();
      }
      await page.keyboard.press('Escape');
      await page.getByRole('button', { name: 'Label', exact: true }).click();
      await expect(page.getByRole('combobox', { name: 'Label name' })).toBeVisible();
      await clean();
      await page.keyboard.press('Escape');
      await open(page, `${url}&q=nothing&label=env%3Dprod`);
      await expect(page.getByText(/^No alerts match these filters/)).toBeVisible();
      await clean();
      await page.setViewportSize({ width: 600, height: 900 });
      await open(page, url);
      await expect(page.locator('[data-event]')).toHaveCount(10);
      await clean();
      await page.getByRole('button', { name: 'Filters' }).click();
      await clean();
      // The page of one alert (#792 part 2): one that fires, one that was resolved.
      await page.keyboard.press('Escape');
      for (const n of [0, 4]) {
        for (const width of [600, 1440]) {
          await page.setViewportSize({ width, height: 900 });
          await open(page, url);
          await page.locator('[data-event]').nth(n).getByRole('link').click();
          await expect(page.getByRole('region', { name: 'Notifications' })).toBeVisible();
          await expect(page.locator('[data-alert-layer]')).toBeVisible();
          // The boards' alert layer on the chart has an 18 px chip and a 4 px lane list. What they lead to
          // and say is below at full size (WCAG 2.5.8, equivalent): the rule's link, and what happened.
          expect(await seriousViolations(page, '', { skip: ['target-size'] })).toEqual([]);
          expect(await smallTargets(page, '[data-alert-layer]')).toEqual([]);
        }
      }
    });
  }

  // The board tree (#877): rows, a row's menu, and the dialogs.
  for (const theme of ['dark', 'light'] as const) {
    test(`${theme} board tree, menu and dialogs`, async ({ page }) => {
      await seedTree(page, DEEP, ['infra', 'kafka'], theme);
      await openTree(page, '/t/demo/board/k-1');
      const check = async (what: string): Promise<void> => {
        expect(await seriousViolations(page), what).toEqual([]);
        expect(await smallTargets(page), what).toEqual([]);
      };
      await check('five levels');
      for (const what of ['Rename', 'Move to…', 'Delete…']) {
        await rowOf(page, 'Postgres').click({ button: 'right' });
        await page.getByRole('menu', { name: 'Actions for Postgres' }).waitFor();
        if (what === 'Rename') await check('menu');
        await page.getByRole('menuitem', { name: what }).click();
        await page.getByRole('dialog').waitFor();
        await expect(page.locator('[data-lazy-dialog]')).toHaveCount(0);
        await check(what);
        await page.keyboard.press('Escape');
        await expect(page.getByRole('dialog')).toHaveCount(0);
      }
    });
  }

  for (const theme of ['dark', 'light'] as const) {
    test(`${theme} Shared and Personal, the question and Undo`, async ({ page }) => {
      await seedTree(page, { ...AREAS, private: true }, ['drafts'], theme);
      await openTree(page, '/t/demo/board/n-1');
      const check = async (what: string): Promise<void> => {
        expect(await seriousViolations(page), what).toEqual([]);
        expect(await smallTargets(page), what).toEqual([]);
      };
      const move = async (name: string, to: string): Promise<void> => {
        await rowOf(page, name).click({ button: 'right' });
        await page.getByRole('menuitem', { name: 'Move to…' }).click();
        const dialog = page.getByRole('dialog');
        await dialog.getByRole('treeitem', { name: to, exact: true }).click();
        await dialog.getByRole('button', { name: 'Move', exact: true }).click();
      };
      await check('both areas');
      await move('Infrastructure', 'Personal');
      await expect(page.getByRole('button', { name: 'Move to Personal' })).toBeEnabled();
      await check('the question');
      await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await move('My morning look', 'Shared');
      await expect(page.getByRole('dialog')).toHaveCount(0);
      // Undo stays while it is pointed at.
      await page.getByRole('button', { name: 'Undo' }).hover();
      await check('Undo');
    });
  }

  for (const theme of ['dark', 'light'] as const) {
    test(`${theme} Personal and what says that it is not private`, async ({ page }) => {
      await seedTree(page, AREAS, [], theme);
      await openTree(page, '/t/demo/boards');
      await rowOf(page, 'Personal').locator('[data-tree-about]').click();
      await page.getByRole('tooltip').waitFor();
      expect(await seriousViolations(page), 'the notice').toEqual([]);
      await rowOf(page, 'Personal').click({ button: 'right' });
      await page.getByRole('menuitem', { name: 'New folder here' }).click();
      await expect(page.getByRole('dialog', { name: 'New folder' })).toContainText(
        'Not private yet.',
      );
      expect(await seriousViolations(page), 'New folder').toEqual([]);
      expect(await smallTargets(page), 'New folder').toEqual([]);
    });
  }

  for (const theme of ['dark', 'light'] as const) {
    test(`${theme} the Boards page, a board’s place, a copy and the boards beside the rail`, async ({
      page,
    }) => {
      await seedTree(page, many(), [], theme);
      const check = async (what: string): Promise<void> => {
        expect(await seriousViolations(page), what).toEqual([]);
        expect(await smallTargets(page), what).toEqual([]);
      };
      await open(page, '/t/demo/boards?folder=eu');
      await page.getByRole('table', { name: 'Boards in Europe west' }).waitFor();
      await check('a folder');
      await page.getByRole('searchbox', { name: 'Search boards' }).fill('con');
      await page.getByRole('table', { name: 'Boards and folders found' }).waitFor();
      await check('a search');
      await open(page, '/t/demo/board/eu-0-1');
      await page.getByRole('button', { name: 'Move or copy this board' }).click();
      await check('a board’s place');
      await page.getByRole('menuitem', { name: 'Make a copy…' }).click();
      await page.getByRole('dialog').getByRole('textbox', { name: 'Name' }).waitFor();
      await check('a copy');
      await page.keyboard.press('Escape');
      await page.getByRole('button', { name: 'Collapse sidebar' }).click();
      await page
        .getByRole('navigation', { name: 'Main' })
        .getByRole('button', { name: 'Boards', exact: true })
        .click();
      await page.getByRole('dialog', { name: 'Boards' }).getByRole('tree').waitFor();
      await check('beside the rail');
    });
  }

  test('dark, picker and user menu open', async ({ page }) => {
    await open(page, '/t/demo/boards');
    await openPicker(page);
    expect(await seriousViolations(page)).toEqual([]);
    await page.keyboard.press('Escape');
    await openUserMenu(page);
    expect(await seriousViolations(page)).toEqual([]);
  });
});

// A board with event markers (plan #64 Part C): the stub has no annotations, so the http-mode BFF.
// Annotations are the organisation's: these sit at 01:30, after every window other specs open on the
// same database (`board-events.spec.ts`, `board-thresholds.spec.ts` end at 01:00).
test.describe('e2e:a11y-rooms axe, board with markers', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF });
  for (const theme of ['dark', 'light'] as const) {
    test(`${theme} board with markers`, async ({ page, request }, info) => {
      const from = Date.parse('2026-01-01T00:00:00.000Z');
      const uid = await createBoard(request, `A11y ${info.project.name} ${crypto.randomUUID()}`, [
        {
          id: 'p-1',
          title: 'Memory',
          text: 'node_memory_free_bytes',
          grid: [0, 0, 8, 10],
          vis: { kind: 'line' },
        },
      ]);
      const ids = [
        await createAnnotation(request, { at: from + 90 * 60_000, kind: 'deploy', text: 'v2.31' }),
        await createAnnotation(request, {
          at: from + 90 * 60_000 + 1_000,
          kind: 'flag',
          text: 'checkout',
        }),
      ];
      try {
        await page.addInitScript((t) => {
          localStorage.setItem('pulsus-dash.theme', t);
        }, theme);
        await page.goto(
          `/t/demo/board/${uid}?from=2026-01-01T00%3A00%3A00.000Z&to=2026-01-01T02%3A30%3A00.000Z&refresh=off`,
        );
        // At least this test's chip; markers other specs post at the same time may show too.
        await expect(page.locator('[data-event-hit][aria-label*="checkout"]')).toHaveCount(1);
        expect(await seriousViolations(page, 'board with markers')).toEqual([]);
      } finally {
        await deleteAnnotations(request, ids);
        await deleteBoard(request, uid);
      }
    });
  }

  // The http-mode user's initials (`LU`) are evaluated by axe's label-in-name rule; the stub's
  // `AA` is skipped as symbolic text. Each scan is on a fresh page, the menu opened before its scan:
  // Firefox's page crashes on a pointer click after an axe run in the same page.
  const httpShell = async (page: Page): Promise<void> => {
    await page.goto('/t/demo/boards');
    await page.locator('html[data-shell-ready="true"]').waitFor();
  };

  test('http shell, user menu closed', async ({ page }) => {
    await httpShell(page);
    await page.getByRole('button', { name: 'LU, user menu: Local user' }).waitFor();
    expect(await seriousViolations(page)).toEqual([]);
  });

  test('http shell, user menu open', async ({ page }) => {
    await httpShell(page);
    await page.getByRole('button', { name: 'LU, user menu: Local user' }).click();
    await page.getByRole('menu', { name: 'LU, user menu: Local user', exact: true }).waitFor();
    expect(await seriousViolations(page)).toEqual([]);
  });
});

/**
 * The board states of plan #61 Part B §5.3; `check` runs in each. Each state is entered afresh:
 * Firefox's page crashes on a pointer click after an axe run in the same page.
 */
async function boardStates(page: Page, check: (state: string) => Promise<void>): Promise<void> {
  await open(page, '/t/demo/boards');
  await page.getByRole('button', { name: 'New board', exact: true }).click();
  await page.getByRole('dialog', { name: 'New board' }).waitFor();
  await check('boards, New board dialog');

  await open(page, '/t/demo/board/b-1');
  // On screen: Request rate and Error ratio; Request latency, below the fold, does not query (T07-012).
  await expect(page.locator('[data-chart-frame][data-frame-ready="true"]')).toHaveCount(2);
  await check('b-1 view');

  const editor = page.getByRole('dialog', { name: 'Edit panel' });
  const edit = async (): Promise<void> => {
    await open(page, '/t/demo/board/b-1');
    await page.getByRole('button', { name: 'Edit board' }).click();
    // The Edit chrome on every panel (one grid serves both modes, #111).
    await expect(page.locator('[data-drag-handle]')).toHaveCount(4);
    await page.getByRole('button', { name: 'Panel menu: Request rate' }).click();
    await page.getByRole('menuitem', { name: 'Edit panel' }).click();
    await editor.waitFor();
  };
  await edit();
  await check('b-1 edit, editor open');

  // #64 Part B (B.3 A1): legends, the stat chip, the compact legend's table and the thresholds.
  await open(page, '/t/demo/board/b-1');
  await expect(page.locator('[data-chart-frame][data-frame-ready="true"]')).toHaveCount(2);
  await page.locator('[data-panel-legend]').first().waitFor();
  await page.locator('[data-stat-chip]').first().waitFor();
  await check('b-1 view, legend and stat chip');

  await open(page, '/t/demo/board/b-1');
  await page.getByRole('button', { name: 'Edit board' }).click();
  await expect(page.locator('.react-grid-item')).toHaveCount(4);
  await page.getByRole('button', { name: 'Move or resize: Request rate' }).focus();
  for (let i = 0; i < 4; i++) await page.keyboard.press('Shift+ArrowUp');
  const short = page.locator('[data-panel="p-1"]');
  await expect(short).toHaveAttribute('data-grid', /,4$/);
  await short.locator('[data-panel-legend="compact"]').waitFor();
  await short.getByRole('button', { name: 'Legend table' }).click();
  await page.getByRole('dialog', { name: /^Legend\. / }).waitFor();
  await check('b-1 edit, compact legend table');

  await edit();
  await expect(editor.getByRole('textbox', { name: 'Value', exact: true })).toHaveCount(2);
  await check('b-1 edit, thresholds');

  // #565: an override with a unit chosen from its list, and a new one that is not saved yet.
  const overrides = editor.locator('[data-overrides-section]');
  for (const n of [1, 2]) {
    await overrides.getByRole('button', { name: 'Add override' }).click();
    // On from the name: its list closes, if it is open.
    await expect(overrides.getByRole('combobox', { name: 'Name' }).last()).toBeFocused();
    await page.keyboard.press('Tab');
    if (n === 2) break;
    await overrides.getByRole('button', { name: 'Add property' }).click();
    await page.getByRole('menuitem', { name: 'Unit' }).click();
    await overrides.getByRole('button', { name: /^(?!Remove).*Unit$/ }).click();
    await page.getByRole('option', { name: /^Bits \(SI\)/ }).click();
  }
  await expect(overrides.getByText(/^Not saved yet/)).toHaveCount(1);
  await check('b-1 edit, overrides');

  // Plan #67: the LogQL stream panel (the stub's 30 lines), then its editor with Bars chosen.
  await open(page, '/t/demo/board/b-1');
  const errors = page.locator('[data-panel]', {
    has: page.getByRole('heading', { level: 3, name: 'Errors', exact: true }),
  });
  await errors.scrollIntoViewIfNeeded();
  // The stub's 30 lines; 24 px rows (#282 Part 2a) mount fewer of them in the panel at once.
  await expect(
    page.getByRole('list', { name: 'Log lines: Errors' }).locator('[data-log-row]').first(),
  ).toHaveAttribute('aria-setsize', '30');
  await check('b-1 view, log panel');

  await open(page, '/t/demo/board/b-1');
  await page.getByRole('button', { name: 'Edit board' }).click();
  await expect(page.locator('[data-drag-handle]')).toHaveCount(4);
  await page.getByRole('button', { name: 'Panel menu: Errors' }).click();
  await page.getByRole('menuitem', { name: 'Edit panel' }).click();
  await editor.waitFor();
  await editor.getByRole('button', { name: /Visualisation$/ }).click();
  await page.getByRole('option', { name: 'Bars', exact: true }).click();
  await expect(editor.locator('[data-panel-preview]')).toHaveAttribute('data-panel-vis', 'bars');
  // With the editor open, except in Firefox: its page crashes inside axe with the panel editor open
  // on a LogQL panel (in any rule set). Then, in every engine, with the editor closed.
  if (page.context().browser()?.browserType().name() !== 'firefox') {
    await check('b-1 edit, log panel editor on bars');
  }
  await editor.getByRole('button', { name: 'Done' }).click();
  await expect(editor).toBeHidden();
  await expect(errors).toHaveAttribute('data-panel-vis', 'bars');
  await check('b-1 edit, log panel as bars');

  // Plan #64 A.3: the PromQL editor and the metric picker in the dialog.
  await edit();
  await editor.getByRole('textbox', { name: 'Query' }).waitFor();
  await check('b-1 edit, PromQL editor');

  await edit();
  await editor.getByRole('combobox', { name: 'Metric' }).focus();
  await page.getByRole('listbox').waitFor();
  await check('b-1 edit, metric picker open');

  // A panel with partial data: its badge's popover.
  await open(page, '/t/demo/board/b-1');
  await page.getByRole('button', { name: 'Edit board' }).click();
  await expect(page.locator('[data-drag-handle]')).toHaveCount(4);
  await page.getByRole('button', { name: 'Add panel', exact: true }).click();
  await editor.getByRole('textbox', { name: 'Query' }).click();
  await page.keyboard.insertText('topk(1000, up)');
  await page.keyboard.press('Shift+Enter');
  await editor.getByRole('button', { name: 'Done' }).click();
  await expect(editor).toBeHidden();
  await page.getByRole('button', { name: 'Partial data: Untitled panel' }).click();
  await page.getByRole('status', { name: 'Query notices' }).waitFor();
  await check('b-1 edit, partial data popover');

  // A panel whose query failed: the error view.
  await page.addInitScript(() => {
    if (sessionStorage.getItem('a11y-failQuery') === null) {
      sessionStorage.setItem('a11y-failQuery', '1');
      localStorage.setItem(
        'pulsus-dash.stub.failQuery',
        JSON.stringify({ query: 'sum(rate(http_requests_total[5m]))', times: 1 }),
      );
    }
  });
  await open(page, '/t/demo/board/b-1');
  await page.getByText('Something went wrong').first().waitFor();
  await check('b-1 view, panel error');

  await edit();
  await editor.getByRole('button', { name: /Visualisation$/ }).click();
  await page.getByRole('listbox').waitFor();
  await check('b-1 edit, select open');

  // #90: field errors from a save, shown under the dialog's fields.
  await edit();
  await editor.getByRole('textbox', { name: 'Title' }).fill('x'.repeat(201));
  await page.keyboard.press('ControlOrMeta+S');
  await editor.getByText('Use at most 200 characters').waitFor();
  await check('b-1 edit, editor field errors');

  await edit();
  await page.keyboard.press('Escape');
  await expect(editor).toBeHidden();
  await page.getByRole('button', { name: 'Add panel', exact: true }).click();
  await editor.waitFor();
  await page.keyboard.press('Escape');
  await expect(editor).toBeHidden();
  await page
    .getByRole('navigation', { name: 'Main' })
    .getByRole('link', { name: 'Boards', exact: true })
    .click();
  await page.getByRole('dialog', { name: 'Discard unsaved changes?' }).waitFor();
  await check('b-1 guard dialog');

  // Plan #61 Part C, Appendix C-A §A.3.
  await open(page, '/t/demo/board/b-1');
  await page.getByRole('button', { name: 'Latency', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Latency', exact: true })).toHaveAttribute(
    'aria-expanded',
    'false',
  );
  await check('b-1 section collapsed');

  await open(page, '/t/demo/board/b-1');
  await page.getByRole('button', { name: 'Edit board' }).click();
  await expect(page.locator('[data-drag-handle]')).toHaveCount(4);
  await page.getByRole('button', { name: 'Add section' }).click();
  await page.getByRole('textbox', { name: 'Section 2 title' }).waitFor();
  await check('b-1 edit with sections');

  await open(page, '/t/demo/board/b-3');
  await page.getByRole('button', { name: 'Variable region: not set' }).click();
  await page.getByRole('dialog', { name: 'Variable region' }).waitFor();
  await check('b-3 variable dialog');

  await open(page, '/t/demo/board/b-1');
  await page.getByRole('button', { name: 'Filter', exact: true }).click();
  const add = page.getByRole('dialog', { name: 'Add filter' });
  await add.getByRole('textbox', { name: 'Label' }).fill('9x');
  await add.getByRole('button', { name: 'Add' }).click();
  await add.getByText(/^Use a label name: /).waitFor();
  await check('b-1 add filter with error');

  await open(
    page,
    '/t/demo/board/b-3?from=now-1h&to=now&refresh=off&f=service%3Dcheckout&var-env=prod',
  );
  await page.getByRole('button', { name: 'Filter service: checkout' }).waitFor();
  await check('b-3 chips set');

  // A failed star: the stub's test hook fails the next star change (`pulsus-dash.stub.failStar`).
  await open(page, '/t/demo/board/b-1');
  await page.evaluate(() => {
    localStorage.setItem('pulsus-dash.stub.failStar', '1');
  });
  await page.getByRole('button', { name: 'Star board' }).click();
  await page.getByText('Could not update Starred. Try again.').waitFor();
  await check('b-1 star failed');

  await valueAxisPinned(page);
  await check('b-1 view, value axis pinned');
}

/** b-1 in View mode with `Request rate`'s value axis pinned by `Alt`+`Shift`+wheel (#93, #324). */
async function valueAxisPinned(page: Page): Promise<void> {
  await open(page, '/t/demo/board/b-1');
  // On screen: Request rate and Error ratio; Request latency, below the fold, does not query (T07-012).
  await expect(page.locator('[data-chart-frame][data-frame-ready="true"]')).toHaveCount(2);
  const f = page.locator('[data-chart-frame]', {
    has: page.getByRole('slider', { name: 'Crosshair: Request rate', exact: true }),
  });
  await expect(f).toHaveAttribute('data-plot', /,/);
  const [x = 0, y = 0, w = 0, h = 0] = ((await f.getAttribute('data-plot')) ?? '')
    .split(',')
    .map(Number);
  const box = await f.boundingBox();
  if (box === null) throw new Error('Request rate has no box');
  await page.mouse.move(box.x + x + w / 2, box.y + y + h / 2);
  await page.keyboard.down('Alt');
  await page.keyboard.down('Shift');
  await page.mouse.wheel(0, -200);
  await page.keyboard.up('Shift');
  await page.keyboard.up('Alt');
  await page.getByRole('button', { name: 'Reset Y axis: Request rate' }).waitFor();
}

test.describe('e2e:a11y-rooms boards', () => {
  for (const theme of ['dark', 'light'] as const) {
    test(`${theme} board list and board states`, async ({ page }) => {
      // About thirty states, each with an axe scan: 1.4 min alone on Chromium, up to 2 min on
      // WebKit, so 2 min left no margin once the walk reached its last state again (#324).
      test.setTimeout(240_000);
      await page.addInitScript((t) => {
        localStorage.setItem('pulsus-dash.theme', t);
      }, theme);
      await boardStates(page, async (state) => {
        expect(await seriousViolations(page, state), state).toEqual([]);
      });
    });
  }

  test('board targets are at least 24 × 24 px', async ({ page }) => {
    test.setTimeout(120_000);
    await boardStates(page, async (state) => {
      expect(await smallTargets(page), state).toEqual([]);
    });
  });
});

/** The PromQL page with a result: its lists, the editor and its completion popup. */
async function exploreResult(page: Page): Promise<void> {
  await open(page, EXPLORE_RESULT);
  await expect(page.getByRole('table').getByRole('row')).toHaveCount(4);
}

test.describe('e2e:a11y-rooms explore', () => {
  for (const theme of ['dark', 'light'] as const) {
    test(`${theme} explore with a result`, async ({ page }) => {
      await page.addInitScript((t) => {
        localStorage.setItem('pulsus-dash.theme', t);
      }, theme);
      await exploreResult(page);
      expect(await seriousViolations(page)).toEqual([]);
    });
  }

  test('dark, completion popup open', async ({ page }) => {
    await exploreResult(page);
    await page.getByRole('textbox', { name: 'PromQL query' }).click();
    await page.keyboard.press('End');
    await page.keyboard.press('Control+Space');
    await page.locator('.cm-tooltip-autocomplete').waitFor();
    expect(await seriousViolations(page)).toEqual([]);
  });

  for (const theme of ['dark', 'light'] as const) {
    test(`${theme} explore before a metric, filtered and with a search`, async ({ page }) => {
      await page.addInitScript((t) => {
        localStorage.setItem('pulsus-dash.theme', t);
      }, theme);
      await open(page, '/t/demo/query/promql');
      const values = page.locator('[data-tray="value"]');
      await values.getByRole('button', { name: /^namespace platform/ }).waitFor();
      expect(await seriousViolations(page), 'start').toEqual([]);
      await values.getByRole('button', { name: /^namespace platform/ }).click();
      await page
        .getByText(/metrics$/)
        .first()
        .waitFor();
      await page.getByRole('button', { name: 'Function', exact: true }).click();
      await page.getByRole('button', { name: 'Find a function' }).click();
      await page.getByRole('searchbox', { name: 'Find a function' }).fill('percent');
      expect(await seriousViolations(page), 'filtered').toEqual([]);
    });
  }

  test('explore targets are at least 24 × 24 px', async ({ page }) => {
    await exploreResult(page);
    expect(await smallTargets(page)).toEqual([]);
  });
});

/** Explore › Logs with the stub's 30 entries (plan #66 Part C §5.3). */
async function logsResult(page: Page): Promise<void> {
  await open(page, LOGS_RESULT);
  await expect(page.getByRole('list', { name: 'Log lines' }).locator('[data-log-row]')).toHaveCount(
    30,
  );
}

test.describe('e2e:a11y-rooms logs', () => {
  for (const theme of ['dark', 'light'] as const) {
    test(`${theme} explore logs with a result`, async ({ page }) => {
      await page.addInitScript((t) => {
        localStorage.setItem('pulsus-dash.theme', t);
      }, theme);
      await logsResult(page);
      expect(await seriousViolations(page)).toEqual([]);
    });
  }

  test('dark, logs completion popup open', async ({ page }) => {
    await logsResult(page);
    await page.getByRole('textbox', { name: 'LogQL query' }).click();
    // Inside the selector, after `{`: the label names.
    await page.keyboard.press('Home');
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('Control+Space');
    await page.locator('.cm-tooltip-autocomplete').waitFor();
    expect(await seriousViolations(page)).toEqual([]);
  });

  test('logs targets are at least 24 × 24 px', async ({ page }) => {
    await logsResult(page);
    expect(await smallTargets(page)).toEqual([]);
  });

  test('the first log line is announced with its level; the glyph is hidden', async ({ page }) => {
    await logsResult(page);
    const first = page.getByRole('list', { name: 'Log lines' }).locator('[data-log-row]').first();
    const names = Object.values(LEVEL_NAME).map((id) => t(id));
    const spoken = await first.evaluate((el) => {
      const parts: string[] = [];
      const walk = (n: Node): void => {
        if (n instanceof Element && n.getAttribute('aria-hidden') === 'true') return;
        if (n.nodeType === Node.TEXT_NODE) parts.push(n.textContent ?? '');
        for (const c of n.childNodes) walk(c);
      };
      walk(el);
      return parts.join('');
    });
    expect(
      names.some((n) => spoken.startsWith(n)),
      spoken,
    ).toBe(true);
    await expect(first.locator('[data-log-glyph]')).toHaveAttribute('aria-hidden', 'true');
  });
});

/**
 * WCAG 2.5.3, label in name (#145): the checks catch a mismatch axe misses (one letter) and one
 * it finds, and the collapsed sidebar's org-initial tenant badge passes them.
 */
/** Opens the Inspector on the stub board's "Request rate" chart (T25, #192). */
async function openInspector(page: Page): Promise<void> {
  // Drawn, not only laid out (`data-frame-ready`): the GPU engine's first picture comes up to 200 ms later, and
  // until then there is no mark to click.
  const frame = page.locator('[data-panel-id="p-1"] [data-chart-frame][data-frame-drawn="true"]');
  await frame.waitFor();
  const box = await frame.boundingBox();
  const [px = 0, py = 0, pw = 0, ph = 0] =
    (await frame.getAttribute('data-plot'))?.split(',').map(Number) ?? [];
  if (box === null) throw new Error('no chart box');
  for (let f = 0.1; f < 0.95; f += 0.05) {
    await page.mouse.click(box.x + px + pw * 0.7, box.y + py + ph * f);
    // The engine answers a click from its worker, a moment later.
    const opened = await page
      .locator('[data-inspector]')
      .waitFor({ timeout: 1_000 })
      .then(
        () => true,
        () => false,
      );
    if (opened) break;
  }
  await expect(page.locator('[data-inspector]')).toHaveCount(1);
}

test.describe('e2e:a11y-rooms inspector', () => {
  for (const theme of ['dark', 'light', 'forced'] as const) {
    for (const collapsed of [false, true]) {
      test(`${theme} inspector ${collapsed ? 'collapsed' : 'open'}`, async ({ page }) => {
        if (theme === 'forced') await page.emulateMedia({ forcedColors: 'active' });
        await page.addInitScript(
          (t) => {
            localStorage.setItem('pulsus-dash.theme', t);
          },
          theme === 'light' ? 'light' : 'dark',
        );
        await open(page, '/t/demo/board/b-1');
        await openInspector(page);
        if (collapsed) {
          await page.getByRole('button', { name: 'Collapse Inspector' }).click();
          await expect(page.locator('[data-inspector]')).toHaveAttribute('data-collapsed', '');
        }
        // Under emulated forced colours axe pairs the authored text colour with the forced
        // background, so its contrast rule reads every text as failing (the whole page does): the
        // forced scan covers the sheet and every rule but colour-contrast, which dark and light check.
        expect(
          await seriousViolations(
            page,
            '',
            theme === 'forced' ? { include: '[data-inspector]', skip: ['color-contrast'] } : {},
          ),
        ).toEqual([]);
        expect(await smallTargets(page)).toEqual([]);
      });
    }
  }
});

test.describe('e2e:a11y-rooms label in name', () => {
  test('label in name: the checks catch a mismatch', async ({ page }) => {
    await open(page, '/t/demo/boards');
    // Built node by node: the page enforces Trusted Types (T18-004).
    await page.evaluate(() => {
      const el = (tag: string, attrs: Record<string, string>, text: string): HTMLElement => {
        const e = document.createElement(tag);
        for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
        e.textContent = text;
        return e;
      };
      const badge = el('button', { 'aria-label': 'Switch tenant' }, '');
      badge.append(el('span', { 'aria-hidden': 'true' }, 'Q'));
      document
        .querySelector('main')
        ?.append(
          el('button', { 'aria-label': 'Open settings' }, 'Edit'),
          badge,
          el('span', { id: 'lin-q', 'aria-label': 'Open' }, 'Q'),
          el('button', { 'aria-labelledby': 'lin-q' }, 'Q'),
        );
    });
    const v = await seriousViolations(page);
    expect(v.some((e) => e.startsWith(`${LABEL_RULE}:`))).toBe(true);
    expect(v.filter((e) => e.startsWith('label-in-name:'))).toEqual([
      'label-in-name: button "Edit" not in "Open settings"',
      'label-in-name: button "Q" not in "Switch tenant"',
      'label-in-name: button "Q" not in "Open"',
    ]);
  });

  const collapsedDark = async (page: Page): Promise<void> => {
    await page.addInitScript(() => {
      localStorage.setItem('pulsus-dash.sidebar', 'collapsed');
      localStorage.setItem('pulsus-dash.theme', 'dark');
    });
    await open(page, '/t/demo/boards');
  };
  const BADGE = 'D, switch tenant, current: Demo';

  test('label in name: dark, sidebar collapsed', async ({ page }) => {
    await collapsedDark(page);
    await page.getByRole('button', { name: BADGE, exact: true }).waitFor();
    expect(await seriousViolations(page, 'sidebar collapsed')).toEqual([]);
  });

  test('label in name: dark, collapsed tenant menu open', async ({ page }) => {
    await collapsedDark(page);
    await page.getByRole('button', { name: BADGE, exact: true }).click();
    await page.getByRole('menu', { name: BADGE, exact: true }).waitFor();
    expect(await seriousViolations(page, 'collapsed tenant menu')).toEqual([]);
  });
});

test.describe('e2e:a11y-rooms target size', () => {
  test('every visible target is at least 24 × 24 px', async ({ page }) => {
    for (const url of ALL_PAGES) {
      await open(page, url);
      expect(await smallTargets(page), url).toEqual([]);
      if ((SHELL_PAGES as readonly string[]).includes(url)) {
        const dialog = await openPicker(page);
        await dialog.getByRole('grid').waitFor();
        expect(await smallTargets(page), `${url} picker`).toEqual([]);
        await page.keyboard.press('Escape');
        await openUserMenu(page);
        expect(await smallTargets(page), `${url} user menu`).toEqual([]);
        await page.keyboard.press('Escape');
        await page.getByRole('button', { name: /Switch tenant/ }).click();
        expect(await smallTargets(page), `${url} tenant menu`).toEqual([]);
        await page.keyboard.press('Escape');
        await page.getByRole('button', { name: /Auto-refresh interval/ }).click();
        expect(await smallTargets(page), `${url} refresh menu`).toEqual([]);
        await page.keyboard.press('Escape');
      }
    }
    await valueAxisPinned(page);
    expect(await smallTargets(page), 'b-1 view, value axis pinned').toEqual([]);
  });
});

test.describe('e2e:a11y-rooms gallery', () => {
  test('gallery canvases expose their summary', async ({ page }) => {
    await open(page, GALLERY_URL);
    await galleryReady(page);
    // One canvas per gallery frame.
    await expect(page.locator('canvas[role="img"]')).toHaveCount(GALLERY_IDS.length);
    const label = (id: string) => frame(page, id).locator('canvas').getAttribute('aria-label');
    const range = '12:00 – 13:00 GMT';
    expect(await label('line-50')).toMatch(
      new RegExp(
        `^Request latency, 50 series × 1 440 points: line chart, 50 series, ${range}\\. Min [\\d.]+ ms, max [\\d.]+ ms, last [\\d.]+ ms\\.$`,
      ),
    );
    expect(await label('stat')).toBe(
      `p99 latency: stat, 1 series, ${range}. Min 2.84 s, max 2.84 s, last 2.84 s.`,
    );
    expect(await label('heatmap')).toMatch(
      new RegExp(
        `^Request latency distribution: heatmap, 12 buckets, ${range}\\. Min .+, max .+, last .+\\.$`,
      ),
    );
    expect(await label('bars')).toMatch(
      new RegExp(
        `^Log volume by level: stacked bar chart, 5 series, ${range}\\. Min .+, max .+, last .+\\.$`,
      ),
    );
    await expect(frame(page, 'line-600').getByRole('status')).toHaveText(
      'Showing 500 of 600 series',
    );
    // #173 Part 2: a bar chart counts its bars; its meter is outside the frame.
    expect(await label('barchart')).toBe('Requests by version: 5 bars');
    // Review r1, ADR-0029: the canvas is described by the mirror listbox of every bar, full name
    // and value; the listbox is the chart's one tab stop.
    const listId = await frame(page, 'barchart').locator('canvas').getAttribute('aria-describedby');
    expect(listId).not.toBeNull();
    const list = page.locator(`[id="${listId ?? ''}"]`);
    await expect(list).toHaveRole('listbox');
    await expect(list).toHaveAttribute('tabindex', '0');
    await expect(list.getByRole('option')).toHaveText([
      '2.31: 120',
      '2.29: 40',
      '2.33: 15',
      '2.30: 7',
      '2.32: 3',
    ]);
    await expect(
      frame(page, 'barchart-thresholds').locator('[data-bar-list] [role=option]').first(),
    ).toHaveText('2.31: 120, Failing');
    await expect(page.locator('[data-gallery-id="barchart"] [data-coverage-meter]')).toHaveCount(0);
  });
});
