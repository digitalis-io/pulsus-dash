/**
 * The keyboard script's steps (plan #57 §5.3; plan #61 Part B Appendix B-A §A.5): focus by Tab,
 * operate, menus, text replacement, and the `drain` and `shellAfter` coverage helpers. Input goes
 * only through the harness's `press` and `type` (ESLint bans other input in the keyboard files).
 */
import {
  expect,
  type ElementHandle,
  type Locator,
  type Page,
  type Request,
} from '@playwright/test';
import { namesOfKey, OUTSIDE_TREE, type KeyboardHarness } from './keyboardCoverage.ts';

export type Target = string | RegExp;

function matches(focus: string, target: Target): boolean {
  return typeof target === 'string' ? focus === target : target.test(focus);
}

export const TRIGGER = 'button "<time range>"';
const POPOVER = '[data-trigger]:not([data-trigger="TooltipTrigger"])';

/** The element that is there now: `count` and then a read would wait for one that goes in between. */
async function firstOf(el: Locator): Promise<ElementHandle<Element> | null> {
  const [first] = await el.elementHandles();
  return (first as ElementHandle<Element> | undefined) ?? null;
}

/** The script's steps over one page and harness. Input only through the harness's press and type. */
/**
 * `elsewhere`: the selector of the regions other parts drain (`drainElsewhere`); this script's drains
 * pass over their controls.
 */
export function script(page: Page, h: KeyboardHarness, elsewhere?: string) {
  const { press, type } = h;
  // Leaving a board with unsaved changes asks through `beforeunload` (the app opens no other browser
  // dialog); a `goto` to the next state accepts it (dismissed, the navigation would never finish).
  page.on('dialog', (d) => {
    void d.accept();
  });

  const loading = new Set<Request>();
  page.on('request', (r) => loading.add(r));
  page.on('requestfinished', (r) => loading.delete(r));
  page.on('requestfailed', (r) => loading.delete(r));

  /** Waits for what the page still loads, and for the page to be the same for a while: 5 s at most. */
  async function arrived(): Promise<void> {
    const until = Date.now() + 5_000;
    for (let same = 0; same < 3 && Date.now() < until;) {
      const before = h.print();
      await page.waitForTimeout(80);
      await h.state();
      same = loading.size === 0 && h.print() === before ? same + 1 : 0;
    }
  }

  /** Navigates (not input): the state the next rows start from. */
  async function goto(url: string): Promise<void> {
    loading.clear();
    await page.goto(url, { timeout: 30_000 });
    await ready();
  }

  async function ready(): Promise<void> {
    const path = new URL(page.url()).pathname;
    if (path.startsWith('/t/')) await page.locator('html[data-shell-ready="true"]').waitFor();
    await expect(page.getByRole('heading', { level: 1 })).not.toHaveText('');
    await expect(page.getByRole('heading', { level: 1 })).not.toHaveText(/^Loading/);
  }

  /**
   * A check of whether `target` has focus. A key of a control on the page is checked on its element
   * (one round trip per key press); a pattern, or a key not on the page yet, by the focused
   * control's name. The element is looked up again only when the page has other controls.
   */
  async function focusCheck(
    target: Target,
    /** What the control was asked for by: its name may change meanwhile. */
    wanted = target,
  ): Promise<() => Promise<boolean>> {
    const byName = async (): Promise<boolean> => matches(await h.focusName(), wanted);
    if (typeof target !== 'string') return byName;
    const { scope } = await scopes();
    const el = resolve(scope, target);
    if ((await el.count()) === 0) return byName;
    let found: ElementHandle<Element> | null = null;
    /** What was on the page when it was looked up: the names, where they are known. */
    let on = '';
    return async () => {
      const now = h.keys().join('\n') || h.print();
      if (found === null || on !== now || !(await found.evaluate((e) => e.isConnected))) {
        on = now;
        found = await firstOf(el);
      }
      return found === null
        ? byName()
        : found.evaluate((e) => {
            // Into open shadow roots: the editor's textbox is focused inside its host (plan #63 R2).
            let a = document.activeElement;
            while (a?.shadowRoot?.activeElement) a = a.shadowRoot.activeElement;
            return a !== null && (e === a || e.contains(a));
          });
    };
  }

  /**
   * From the start of a page (nothing focused, as after a `goto`) to a control of its body: the skip
   * link (Tab, Enter: focus moves to `main`), as a person goes, and not through the sidebar and the header
   * each time. L1 goes through all of them.
   */
  async function skipToMain(target: Locator): Promise<void> {
    const main = page.getByRole('main');
    if (!(await inside(main, target))) return;
    const start = () =>
      page.evaluate(
        () => document.activeElement === null || document.activeElement === document.body,
      );
    if (!(await start())) return;
    // Tab lands on the skip link only when the page's focus starting point is its top.
    await press('Tab');
    if ((await h.focusName()) === 'link "Skip to main content"') await press('Enter');
  }

  /**
   * Whether `target` is fewer tab stops away backwards than forwards, round the end of the page or the
   * dialog. Only a first guess: who asks goes the other way too when the control isn't there.
   */
  async function isNearerBack(scope: Locator, target: Locator): Promise<boolean> {
    const to = await firstOf(target);
    if (to === null) return false;
    return scope.evaluate((root, el) => {
      const stops = [
        ...root.querySelectorAll<HTMLElement>(
          'a[href], button, input, select, textarea, summary, [tabindex], [contenteditable="true"]',
        ),
      ].filter((e) => e.tabIndex >= 0 && !e.matches(':disabled') && e.checkVisibility());
      /** The last stop up to `e`, which may be out of the tab order itself. */
      const place = (e: Element | null): number =>
        e === null || e === document.body
          ? -1
          : stops.findLastIndex(
              (x) =>
                x === e || (x.compareDocumentPosition(e) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
            );
      const [from, goal] = [place(document.activeElement), place(el)];
      const ahead = (goal - from + stops.length) % stops.length;
      return stops.length - ahead < ahead;
    }, to);
  }

  /**
   * To a radio that is not its group's tab stop (a segmented control, #198 Part 3a), once Tab has reached
   * the group: the arrow keys move within it. A group may also have another tab stop when it is entered from behind.
   */
  async function throughGroup(
    key: Target,
    target: Locator,
    at: () => Promise<boolean>,
  ): Promise<boolean> {
    if (typeof key !== 'string' || !key.startsWith('radio ')) return false;
    const inside = await target.evaluateAll(([t]) => {
      const group = t?.closest('[role="radiogroup"]') ?? null;
      const a = document.activeElement;
      return group !== null && a !== null && a !== t && group.contains(a);
    });
    if (!inside) return false;
    for (const arrow of ['ArrowRight', 'ArrowLeft']) {
      for (let j = 0; j < 8; j++) {
        // On the way only: each option is still to be chosen by a key of its own.
        await press(arrow, { moves: true });
        if (await at()) return true;
      }
    }
    return false;
  }

  /**
   * Tabs, the shorter way (backwards with `back`), until the focused control matches; if `max` presses
   * do not reach it, goes the other way (twice as far: back past the start).
   */
  async function focus(wanted: Target, o: { back?: boolean; max?: number } = {}): Promise<void> {
    const max = o.max ?? 45;
    // The one control that a pattern is for is as good as its name.
    const like = typeof wanted === 'string' ? [] : h.keys().filter((k) => wanted.test(k));
    const target = like.length === 1 ? (like[0] ?? wanted) : wanted;
    const at = await focusCheck(target, wanted);
    let first = o.back === true;
    let el: Locator | undefined;
    if (typeof target === 'string' && o.back === undefined && !(await at())) {
      const { scope, region } = await scopes();
      el = resolve(scope, target);
      if (await region.evaluate((r) => r.tagName === 'MAIN')) await skipToMain(el);
      first = await isNearerBack(scope, el);
    }
    for (const [back, n] of [
      [first, max],
      [!first, 2 * max],
    ] as const) {
      for (let i = 0; i <= n; i++) {
        if (await at()) return;
        if (el !== undefined && (await throughGroup(target, el, at))) return;
        await press(back ? 'Shift+Tab' : 'Tab');
      }
    }
    throw new Error(
      `cannot reach ${String(target)} by keyboard; focus is on ${await h.focusName()}`,
    );
  }

  /** Focuses `target` and presses `key` on it. */
  async function on(
    target: Target,
    key = 'Enter',
    o: { back?: boolean; max?: number } = {},
  ): Promise<void> {
    await focus(target, o);
    await press(key);
  }

  function path(): string {
    return new URL(page.url()).pathname;
  }

  function search(): Record<string, string> {
    return Object.fromEntries(new URL(page.url()).searchParams);
  }

  function dialog() {
    return page.getByRole('dialog', { name: 'Time range' });
  }

  /** Opens the time range dialog; focus lands in the Quick ranges list box. */
  async function openPicker(): Promise<void> {
    await on(TRIGGER);
    const list = dialog().getByRole('listbox', { name: 'Quick ranges' });
    await expect
      .poll(() => list.evaluate((l) => l.contains(document.activeElement)).catch(() => false))
      .toBe(true);
  }

  /** Operates, with Enter, every link of the current page not yet operated here (Back after each). */
  async function everyLink(
    url: string,
    filter: (key: string) => boolean = () => true,
  ): Promise<void> {
    for (let guard = 0; guard < 40; guard++) {
      await goto(url);
      await press('Tab');
      const link = (await h.pendingHere()).find((k) => k.startsWith('link ') && filter(k));
      if (link === undefined) return;
      await on(link);
      await ready();
    }
    throw new Error(`links on ${url} keep changing`);
  }

  async function quickRange(i: number): Promise<void> {
    await openPicker();
    await press('Home');
    for (let k = 0; k < i; k++) await press('ArrowDown');
    await press('Enter');
    await expect(dialog()).toBeHidden();
  }

  /**
   * Opens a menu from its button and chooses an item: the one named `item` (found with ArrowDown
   * from the first, so a new item elsewhere in the menu does not move it), or the item `item` steps
   * below the first.
   */
  async function menuItem(
    button: Target,
    item: number | string,
    o: { max?: number } = {},
  ): Promise<void> {
    await on(button, 'Enter', o);
    const menu = page.getByRole('menu');
    await expect(menu).toBeVisible();
    await press('Home');
    if (typeof item === 'number') {
      for (let k = 0; k < item; k++) await press('ArrowDown');
    } else {
      const count = await menu.locator('[role^="menuitem"]').count();
      const named = (focus: string): boolean =>
        /^menuitem(?:radio|checkbox)? "/.test(focus) && focus.endsWith(`"${item}"`);
      for (let k = 0; !named(await h.focusName()); k++) {
        if (k >= count) {
          throw new Error(`no menu item "${item}"; focus is on ${await h.focusName()}`);
        }
        await press('ArrowDown');
      }
    }
    await press('Enter');
  }

  /** Replaces a field's text by keyboard: select all, then type. */
  async function replaceText(target: Target, text: string): Promise<void> {
    await focus(target);
    await press('ControlOrMeta+A');
    await type(text);
  }

  /** The harness scope (body, or the top overlay) and the drained region (main, or the overlay). */
  async function scopes(): Promise<{ scope: Locator; region: Locator }> {
    const kind = await page.evaluate((popover) => {
      const roots = [...document.querySelectorAll(`${popover}, [role="dialog"]`)].filter(
        (el) =>
          el.closest('#root') === null && el.closest('[data-trigger="TooltipTrigger"]') === null,
      );
      const top = roots.at(-1);
      return top === undefined ? 'none' : top.matches(popover) ? 'popover' : 'modal';
    }, POPOVER);
    if (kind === 'none') return { scope: page.locator('body'), region: page.getByRole('main') };
    const overlay =
      kind === 'popover' ? page.locator(POPOVER).last() : page.locator('[role="dialog"]').last();
    return { scope: overlay, region: overlay };
  }

  /**
   * The element of a `role "name" #n` key in `scope`. Keys hold the accessible name as it is, so a
   * name may itself contain quotes (a legend row's series name, `m{job="a"}`; #64 Part B).
   */
  function resolve(scope: Locator, key: string): Locator {
    const m = /^([a-z]+) "(.*)"(?: #(\d+))?$/s.exec(key);
    if (m === null) throw new Error(`bad key ${key}`);
    const name = namesOfKey(m[2] ?? '');
    return scope
      .getByRole(m[1] as Parameters<Page['getByRole']>[0], { name, exact: true })
      .and(page.locator(OUTSIDE_TREE))
      .nth(Number(m[3] ?? '1') - 1);
  }

  async function inside(region: Locator, el: Locator): Promise<boolean> {
    const handle = await firstOf(el);
    return handle !== null && region.evaluate((r, e) => r.contains(e), handle);
  }

  /**
   * The arrow that goes to `target`, a control out of the tab order, from the focused one: the one that the
   * focused control of the same row names in its description ("Left arrow: colour", #888), which is what a
   * person gets to know. No description, no way there.
   */
  async function arrowFromRow(target: Locator): Promise<string | undefined> {
    const side = await target.evaluateAll(([t]) => {
      const a = document.activeElement;
      if (!(t instanceof HTMLElement) || t.tabIndex >= 0) return undefined;
      if (a === null || a === t || t.parentElement?.contains(a) !== true) return undefined;
      const hint = (a.getAttribute('aria-describedby') ?? '')
        .split(' ')
        .map((id) => document.getElementById(id)?.textContent ?? '')
        .join(' ');
      return /\b(left|right|up|down) arrow:/i.exec(hint)?.[1]?.toLowerCase();
    });
    if (side === undefined) return undefined;
    return `Arrow${side.charAt(0).toUpperCase()}${side.slice(1)}`;
  }

  /**
   * Tabs to the control of `key`, the shorter way (by its element, one cheap check per key press).
   */
  async function reach(name: string, key: string): Promise<void> {
    const { scope, region } = await scopes();
    // Re-resolved on each check: the lazy Edit grid replaces its fallback's elements.
    const at = await focusCheck(key);
    if (await at()) return;
    if (await region.evaluate((r) => r.tagName === 'MAIN')) await skipToMain(resolve(scope, key));
    const target = resolve(scope, key);
    const first = await isNearerBack(scope, target);
    for (const [back, n] of [
      [first, 90],
      [!first, 180],
    ] as const) {
      for (let i = 0; i <= n; i++) {
        if (await at()) return;
        if (await throughGroup(key, target, at)) return;
        const arrow = await arrowFromRow(target);
        if (arrow !== undefined) {
          await press(arrow, { moves: true });
          if (await at()) return;
        }
        await press(back ? 'Shift+Tab' : 'Tab');
      }
    }
    throw new Error(`drain ${name}: cannot reach ${key}; focus is on ${await h.focusName()}`);
  }

  /** The operating key of each role that can occur in a drained region (Appendix B-A §A.5). */
  async function operate(name: string, key: string): Promise<void> {
    const role = key.split(' ')[0] ?? '';
    if (
      role === 'menuitem' ||
      role === 'menuitemcheckbox' ||
      role === 'menuitemradio' ||
      role === 'option'
    ) {
      // Menus and list boxes move focus with the arrow keys; Tab leaves them. The Logs panel's
      // Display menu holds checkbox items (Minimap) and radio items (Dedupe, #372).
      // The chart's alert lanes (T27-013) are a list on the page itself, in time: Tab, then →.
      const lanes = page.locator('[data-alert-layer] [role="listbox"]');
      const inLanes = role === 'option' && (await lanes.count()) > 0;
      if (inLanes) {
        const at = () => lanes.first().evaluate((e) => e === document.activeElement);
        for (let i = 0; i < 120 && !(await at()); i++) await press('Tab');
      } else await press('Home');
      const next = inLanes ? 'ArrowRight' : 'ArrowDown';
      for (let i = 0; i < 40 && (await h.focusName()) !== key; i++) await press(next);
      if ((await h.focusName()) !== key) throw new Error(`drain ${name}: cannot reach ${key}`);
    } else {
      await reach(name, key);
    }
    // Enter on a checkbox or radio item sets it and closes its menu (the Display menu, #368, #372).
    if (
      ['link', 'button', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option'].includes(role)
    ) {
      await press('Enter');
    } else if (/^radio "Patterns"(?: #\d+)?$/.test(key)) {
      // Show › Patterns (#376) would put a log list in Patterns, whose Baseline and Sort a replayed
      // drain cannot reach (each round enters the state afresh, in Lines): the arrow operates the
      // option and moves focus back to Lines without selecting (a toggle group). K3's L34 and K5's
      // L33 switch to Patterns and operate its controls.
      await press('ArrowLeft');
    } else if (['checkbox', 'switch', 'radio'].includes(role)) await press('Space');
    else if (role === 'slider') {
      await press('End');
      await press('Escape');
    } else if (role === 'textbox' || role === 'searchbox') await press('End');
    else if (role === 'combobox') {
      // The metric picker (plan #64): its list opens on focus; ArrowDown moves in it, Escape closes.
      await press('ArrowDown');
      await press('Escape');
    } else if (role === 'tree') await press('ArrowDown');
    else throw new Error(`drain ${name}: no operation for ${key}`);
  }

  /**
   * The first pending control of the region, if any, outside the regions other parts drain. `only`
   * narrows the page's region (no overlay); `within` narrows an overlay's region that holds it.
   */
  async function nextPending(only?: Locator, within?: Locator): Promise<string | undefined> {
    const s0 = await scopes();
    const onPage = await s0.region.evaluate((r) => r.tagName === 'MAIN');
    const region =
      only !== undefined && onPage
        ? only
        : within !== undefined && !onPage && (await inside(s0.region, within.first()))
          ? within
          : s0.region;
    for (const key of await h.pendingHere()) {
      const el = resolve(s0.scope, key);
      if (!(await inside(region, el))) continue;
      if (
        elsewhere !== undefined &&
        (await el.evaluateAll(([e], sel) => e === undefined || e.closest(sel) !== null, elsewhere))
      )
        continue;
      return key;
    }
    return undefined;
  }

  /**
   * Operates every pending control of one state's region. Each round enters the state afresh and
   * operates its first pending control; while an operation leaves the route, the overlay and the
   * URL as they were, the next pending control is operated from there (the state is the same), so
   * not every control costs a replay. The drain ends only when a fresh entry finds nothing pending.
   * When an operation opens an overlay on the same route (a dialog, menu or list box), that overlay
   * is drained next, entered by the same replay plus that operation (two levels deep at most). When
   * a fresh entry lacks that control, the replay holds the round's earlier operations too: a
   * control's name can hold a value they set (the rule editor's `B Condition query` once query A is
   * removed, #735).
   */
  async function drain(
    name: string,
    enter: () => Promise<void>,
    depth = 0,
    /** At the top level, only this part of the page (a panel copy, plan #64). */
    only?: Locator,
    /**
     * At every level, only this part of an overlay that holds it (the editor's Style section,
     * #411): a list box that closes back to the dialog drains the section again, not the dialog.
     */
    within?: Locator,
  ): Promise<void> {
    for (let round = 0; round < 80; round++) {
      await enter();
      // The round's operations so far that left the state as it was (`escape`: closed by Escape).
      const done: { key: string; escape: boolean }[] = [];
      let next = await nextPending(only, within);
      if (next === undefined) {
        // Nothing yet, where a part of the page is still to come, isn't the end.
        await arrived();
        next = await nextPending(only, within);
      }
      if (next === undefined) return;
      while (next !== undefined) {
        const before = await h.state();
        const url = page.url();
        const key = next;
        await operate(name, key);
        const after = await h.state();
        if (after !== before || page.url() !== url) {
          const sameRoute = before.split(' + ')[0] === after.split(' + ')[0];
          const overlay = sameRoute && !after.endsWith(' + none');
          if (depth < 2 && overlay) {
            const replay = [...done];
            await drain(
              `${name} › ${key}`,
              async () => {
                await enter();
                // Only when a fresh entry lacks the control: the replay costs a key run per step.
                if ((await resolve((await scopes()).scope, key).count()) === 0) {
                  for (const d of replay) {
                    await operate(name, d.key);
                    if (d.escape) await press('Escape');
                  }
                }
                await operate(name, key);
              },
              depth + 1,
              undefined,
              within,
            );
          } else if (overlay && page.url() === url) {
            // An overlay past the depth limit is not drained: close it, and go on from here when
            // that restores the state (a select's list box in the panel editor, #64 Part B), so
            // it costs no replay.
            await press('Escape');
            if ((await h.state()) === before) {
              done.push({ key, escape: true });
              next = await nextPending(only, within);
              continue;
            }
          }
          break;
        }
        done.push({ key, escape: false });
        next = await nextPending(only, within);
      }
    }
    throw new Error(`drain ${name}: still pending ${(await h.pendingHere()).join(', ')}`);
  }

  /** Link keys of the sidebar and the page body now. */
  async function linkKeys(): Promise<string[]> {
    const { scope } = await scopes();
    const nav = page.getByRole('navigation', { name: 'Main' });
    const main = page.getByRole('main');
    const out: string[] = [];
    for (const key of await h.pendingHere()) {
      if (!key.startsWith('link ')) continue;
      const el = resolve(scope, key);
      if ((await inside(nav, el)) || (await inside(main, el))) out.push(key);
    }
    return out;
  }

  /**
   * Operates, in this page session, each link that an action added (Appendix B-A §A.5, review r3):
   * Enter on it, then back with `back` (keyboard only).
   */
  async function shellAfter(before: readonly string[], back: () => Promise<void>): Promise<void> {
    for (let guard = 0; guard < 20; guard++) {
      const key = (await linkKeys()).find((k) => !before.includes(k));
      if (key === undefined) return;
      const state = await h.state();
      await on(key);
      expect([...h.operated()]).toContain(`${state} › ${key}`);
      await ready();
      await back();
      await ready();
    }
    throw new Error('shellAfter: links keep appearing');
  }

  return {
    page,
    h,
    goto,
    ready,
    focus,
    on,
    path,
    search,
    dialog,
    openPicker,
    everyLink,
    quickRange,
    menuItem,
    replaceText,
    reach,
    drain,
    shellAfter,
    linkKeys,
  };
}

export type Script = ReturnType<typeof script>;
