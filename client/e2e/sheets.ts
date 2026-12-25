/**
 * The state of a build's stylesheets on a page (#752, #769): how many links each has, whether its
 * rules loaded, and whether one of them styles an element of `root`.
 */
import { expect, type Locator } from '@playwright/test';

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
