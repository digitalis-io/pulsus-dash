/**
 * Failed requests of a build's files (#769), and the state of its stylesheets on a page (#752): how many links each has, whether its
 * rules loaded, and whether one of them styles an element of `root`.
 */
import { expect, type Locator, type Page } from '@playwright/test';

/** Aborts the requests of `url` until the returned function is called; `count` says how many. */
export async function abort(
  page: Page,
  url: RegExp,
): Promise<{ count: () => number; end: () => Promise<void> }> {
  let n = 0;
  await page.route(url, async (r) => {
    n += 1;
    await r.abort('failed');
  });
  return { count: () => n, end: () => page.unroute(url) };
}

/** Marks the page, so the end of the test can tell that it was never reloaded. */
export const mark = (page: Page): Promise<void> =>
  page.evaluate(() => {
    document.documentElement.dataset['stayed'] = '';
  });
export const expectStayed = (page: Page): Promise<void> =>
  expect(page.locator('html')).toHaveAttribute('data-stayed', '');

export interface SheetState {
  readonly links: number;
  readonly loaded: number;
  /** An element of the root has a computed value that a rule of the stylesheet sets. */
  readonly applied: boolean;
}

/** The state of the stylesheet `/assets/<sheet>-<hash>.css`. */
export function sheetState(root: Locator, sheet: string): Promise<SheetState> {
  return root.evaluate((el, name) => {
    const PROPS = [
      'display',
      'position',
      'flex-direction',
      'align-items',
      'justify-content',
      'overflow',
      'gap',
      'grid-template-columns',
    ];
    // A failed request leaves a sheet whose rules cannot be read: not loaded.
    const rulesOf = (l: HTMLLinkElement): CSSRule[] => {
      try {
        return l.sheet === null ? [] : [...l.sheet.cssRules];
      } catch {
        return [];
      }
    };
    const links = [
      ...document.head.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]'),
    ].filter((l) => new URL(l.href).pathname.startsWith(`/assets/${name}-`));
    const loaded = links.filter((l) => rulesOf(l).length > 0);
    const elements = [el, ...el.querySelectorAll('*')];
    const applied = loaded.flatMap(rulesOf).some(
      (rule) =>
        rule instanceof CSSStyleRule &&
        elements.some((e) => {
          if (!e.matches(rule.selectorText)) return false;
          const cs = getComputedStyle(e);
          return PROPS.some((p) => {
            const v = rule.style.getPropertyValue(p);
            return v !== '' && cs.getPropertyValue(p) === v;
          });
        }),
    );
    return { links: links.length, loaded: loaded.length, applied };
  }, sheet);
}

/** Each stylesheet has one link, with its rules; those of `applied` style an element of `root`. */
export async function expectStyled(
  root: Locator,
  sheets: readonly string[],
  applied: readonly string[] = [],
): Promise<void> {
  for (const sheet of sheets) {
    const s = await sheetState(root, sheet);
    expect(s, `${sheet}: one link, loaded`).toMatchObject({ links: 1, loaded: 1 });
    if (applied.includes(sheet)) expect(s.applied, `${sheet}: applied`).toBe(true);
  }
}
