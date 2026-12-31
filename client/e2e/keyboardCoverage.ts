/**
 * Keyboard coverage for `e2e:a11y-rooms` (plan #57 §5.3). `press(keys)` and `type(text)` are the
 * only input paths of the keyboard script. After every keystroke the harness collects every
 * interactive control in the accessibility snapshot, keyed by state (route pattern + open overlay);
 * before an operating keystroke it records the focused control as operated. The script passes only
 * when every collected control was operated and every required state was visited, so a new control
 * or overlay that no loop operates fails without editing a list.
 *
 * Snapshot scope: with an overlay open (a React Aria popover or a modal dialog) the snapshot is the
 * overlay's, because React Aria popovers leave the page behind them in the accessibility tree. With
 * none open it is `#root` (else `body`): React Aria portals every overlay outside `#root`, so a
 * dialog's controls are never collected under `+ none` (#130).
 *
 * Stable reads (#130): a state and what is read under it (the snapshot, the focused control) come
 * from one `stableRead`, so a dialog that opens during a read is not attributed to the state before
 * it. A collect that cannot get a stable read in three tries collects nothing (the next keystroke
 * collects again); a drain or an operating keystroke that cannot throws.
 */
import type { Locator, Page } from '@playwright/test';
import { drainPending, stableRead } from './keyboardParts.ts';

export const INTERACTIVE_ROLES: ReadonlySet<string> = new Set([
  'link',
  'button',
  'checkbox',
  'radio',
  'switch',
  'textbox',
  'searchbox',
  'combobox',
  'spinbutton',
  'slider',
  'tab',
  'menuitem',
  'menuitemradio',
  'menuitemcheckbox',
  'option',
  'grid',
  'tree',
]);

/** Keys that operate the focused control. Tab, Shift+Tab, F6 and modifiers only move focus. */
const OPERATING =
  /^(?:Shift\+)?(?:Enter|Space| |ArrowUp|ArrowDown|ArrowLeft|ArrowRight|Home|End|PageUp|PageDown)$/;

const SILENCE_TIME = /^(?:((?:Start|End|Last) day): .*|Silence (?:until|from|every) .*)$/;
const TIME_RANGE_NAME =
  /^(?:Last \d+ (?:minutes?|hours?|days?)|\d{1,2} [A-Z][a-z]{2,3} \d{4}, \d{2}:\d{2}:\d{2} – |now[-/\w]* to )/;

/** The names on the page that a name of `parseSnapshot` stands for, where it isn't the name itself. */
export function namesOfKey(name: string): string | RegExp {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (name.endsWith(': <reason>')) return new RegExp(`^${escaped.replace('<reason>', '')}`);
  if (/ alerts? now$/.test(name)) return new RegExp(`^${escaped}(?:, not silenced)?$`);
  if (name === '<silence>') return /^Silence (?:until|from|every) /;
  if (/^(?:Start|End|Last) day$/.test(name)) return new RegExp(`^${name}: `);
  return name;
}

/** What is done to a silence is named by its reason: one control, whichever silence it is of. */
const OF_SILENCE = /^(End now|Cancel it|Change|Copy|Make again|\+30 min|\+1 hour): .*$/;
/** A value that a silence leaves out is the same checkbox. */
const LEFT_OUT = /^(.* alerts? now), not silenced$/;

/** The dialog of a silence is one dialog, wherever it was opened. */
const stateKey = (route: string, overlay: string): string =>
  `${overlay.startsWith('dialog "Silence: ') ? 'silence' : route} + ${overlay}`;

export interface SnapshotEntry {
  role: string;
  name: string;
}

/** Everything but the rows of a tree, which `parseSnapshot` leaves out. */
export const OUTSIDE_TREE = ':not([role="tree"] *)';

/**
 * A table's sort button while the crosshair is set: it has its own name again as soon as the focus leaves the chart, so
 * the keys never meet it under this one.
 */
const AT_CROSSHAIR = /^Value at \d/;

/** The control that duplicates a board panel (plan #64 §3.6). */
const DUPLICATE = /^(?:menuitem|button) "Duplicate\b/;

/** A key without its `#n`. */
function baseKey(k: string): string {
  return k.replace(/ #\d+$/, '');
}

/** `role "name"` keys of an ARIA snapshot; duplicates get `#2`, `#3`; grid cells count as the grid,
 *  the rows of a tree as the tree (one tab stop with its own keys). */
export function parseSnapshot(yaml: string): string[] {
  const keys: string[] = [];
  const seen = new Map<string, number>();
  let gridIndent = -1;
  for (const raw of yaml.split('\n')) {
    const m = /^(\s*)- (.*)$/.exec(raw);
    if (m === null) continue;
    const indent = m[1]?.length ?? 0;
    if (gridIndent >= 0 && indent > gridIndent) continue;
    gridIndent = -1;
    let rest = m[2] ?? '';
    if (rest.startsWith("'")) {
      const end = rest.indexOf("':", 1) === -1 ? rest.lastIndexOf("'") : rest.indexOf("':", 1);
      rest = rest.slice(1, end).replace(/''/g, "'");
    }
    const e = /^([a-z]+)(?: "((?:[^"\\]|\\.)*)")?(.*)$/.exec(rest);
    if (e === null) continue;
    const role = e[1] ?? '';
    if (!INTERACTIVE_ROLES.has(role)) continue;
    if (/\[disabled\]/.test(e[3] ?? '')) continue;
    let name = e[2] === undefined ? '' : (JSON.parse(`"${e[2]}"`) as string);
    if (role === 'grid' || role === 'tree') gridIndent = indent;
    if (role === 'grid') {
      // The calendar grid's name carries the month; the grid is one control whatever the month.
      name = name.split(', ')[0] ?? name;
    }
    if (role === 'button' && AT_CROSSHAIR.test(name)) continue;
    // The time range trigger is named by the current range; every range is the same control.
    if (role === 'button' && TIME_RANGE_NAME.test(name)) name = '<time range>';
    // The days and the Save of a silence are named by the time that is chosen: each is one control.
    if (role === 'button')
      name = name.replace(SILENCE_TIME, (_, day?: string) => day ?? '<silence>');
    if (role === 'button' || role === 'link') name = name.replace(OF_SILENCE, '$1: <reason>');
    if (role === 'checkbox') name = name.replace(LEFT_OUT, '$1');
    const base = `${role} "${name}"`;
    if (name.endsWith(': <reason>') && seen.has(base)) continue;
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    keys.push(n === 1 ? base : `${base} #${String(n)}`);
  }
  return keys;
}

const ROUTES: readonly (readonly [RegExp, string])[] = [
  [/^\/t\/[^/]+\/boards$/, '/t/:tenant/boards'],
  [/^\/t\/[^/]+\/board\/[^/]+$/, '/t/:tenant/board/:uid'],
  [/^\/t\/[^/]+\/query\/promql$/, '/t/:tenant/query/promql'],
  [/^\/t\/[^/]+\/query\/logql$/, '/t/:tenant/query/logql'],
  [/^\/t\/[^/]+\/admin$/, '/t/:tenant/admin'],
  [/^\/t\/[^/]+\/alerts\/rules$/, '/t/:tenant/alerts/rules'],
  [/^\/t\/[^/]+\/alerts\/rules\/new$/, '/t/:tenant/alerts/rules/new'],
  [/^\/t\/[^/]+\/alerts\/rules\/[^/]+$/, '/t/:tenant/alerts/rules/:uid'],
  [/^\/t\/[^/]+\/alerts\/history$/, '/t/:tenant/alerts/history'],
  [
    /^\/t\/[^/]+\/alerts\/history\/[^/]+\/[^/]+\/[^/]+$/,
    '/t/:tenant/alerts/history/:rule/:instance/:at',
  ],
  [/^\/t\/[^/]+\/alerts\/silences$/, '/t/:tenant/alerts/silences'],
  [/^\/t\/[^/]+\/alerts\/silences\/new$/, '/t/:tenant/alerts/silences/new'],
  [/^\/t\/[^/]+\/alerts\/silences\/[^/]+$/, '/t/:tenant/alerts/silences/:uid'],
  [/^\/t\/[^/]+\/alerts\/routing$/, '/t/:tenant/alerts/routing'],
  [/^\/t\/[^/]+\/alerts\/contact-points$/, '/t/:tenant/alerts/contact-points'],
  [/^\/t\/[^/]+\/alerts\/contact-points\/new$/, '/t/:tenant/alerts/contact-points/new'],
  [/^\/t\/[^/]+\/alerts\/contact-points\/[^/]+$/, '/t/:tenant/alerts/contact-points/:uid'],
  [/^\/t\/[^/]+\/dev\/gallery$/, '/t/:tenant/dev/gallery'],
];

/** The route pattern of `path` (§3.4), or `not-found` / `session-error` from the page heading. */
export function routeOf(path: string, h1: string): string {
  if (h1 === 'Pulsus Dash could not load your session') return 'session-error';
  for (const [re, name] of ROUTES) if (re.test(path)) return name;
  if (h1 === 'Page not found') return path.startsWith('/t/') ? '/t/:tenant/*' : 'not-found';
  return path;
}

const POPOVER = '[data-trigger]:not([data-trigger="TooltipTrigger"])';

type Overlay = { key: string; kind: 'none' | 'popover' | 'modal' };

/**
 * One page round trip (#130 plan 7 §3.2): the h1 text and the topmost open overlay, `dialog
 * "<name>"`, `menu "<name>"`, `listbox "<name>"` or `none`.
 */
async function readState(page: Page): Promise<{ h1: string; overlay: Overlay }> {
  return page.evaluate((popover) => {
    const h1 = document.querySelector('h1')?.textContent ?? '';
    const roots = [
      ...document.querySelectorAll(
        '[data-trigger]:not([data-trigger="TooltipTrigger"]), [role="dialog"]',
      ),
    ].filter(
      (el) =>
        el.closest('#root') === null &&
        el.closest('[data-trigger="TooltipTrigger"]') === null &&
        // A closing overlay (its exit animation) is no longer the state.
        el.closest('[data-exiting]') === null,
    );
    const top = roots.at(-1);
    if (top === undefined) return { h1, overlay: { key: 'none', kind: 'none' as const } };
    // The overlay's own widget: a menu inside a popover, else the dialog, else a list box.
    const el =
      top.querySelector('[role="menu"]') ??
      (top.matches('[role="dialog"]') ? top : top.querySelector('[role="dialog"]')) ??
      top.querySelector('[role="listbox"]');
    const role = el?.getAttribute('role') ?? 'dialog';
    const labelledBy = el?.getAttribute('aria-labelledby');
    const name =
      el?.getAttribute('aria-label') ??
      (labelledBy ? (document.getElementById(labelledBy)?.textContent ?? '') : '');
    return {
      h1,
      overlay: {
        key: `${role} "${name}"`,
        kind: top.matches(popover) ? ('popover' as const) : ('modal' as const),
      },
    };
  }, POPOVER);
}

/**
 * Keys of the controls inside `root` that are not keyboard targets of their own: React Aria's
 * screen-reader-only controls, empty buttons with `tabindex="-1"` whose parent is React Aria's
 * VisuallyHidden wrapper (the popover "Dismiss" buttons, the calendar's second "Next"), which exist
 * for a screen reader's virtual cursor, Escape and the visible buttons being their keyboard
 * equivalents; and a kit Stepper's − and + (`tabindex="-1"` in `[data-stepper]`, #411), whose
 * keyboard equivalents are ArrowDown and ArrowUp in its field. Any other control is counted.
 */
async function screenReaderOnly(root: Locator): Promise<string[]> {
  return root.evaluate((r) => {
    // React Aria's VisuallyHidden wraps the control in an element with an inline
    // `clip-path: inset(50%)` style; nothing else in the app sets inline styles (ESLint bans them).
    const visuallyHiddenByLibrary = (el: Element): boolean => {
      const parent = el.parentElement;
      return parent instanceof HTMLElement && parent.style.clipPath === 'inset(50%)';
    };
    const counts = new Map<string, number>();
    const out: string[] = [];
    for (const el of r.querySelectorAll('button[aria-label]')) {
      // A tree is one control: its rows' buttons are not counted.
      if (el.closest('[role="tree"]') !== null) continue;
      const base = `button "${el.getAttribute('aria-label') ?? ''}"`;
      const n = (counts.get(base) ?? 0) + 1;
      counts.set(base, n);
      const empty = el.textContent.trim() === '';
      const outOfOrder = el.getAttribute('tabindex') === '-1';
      const stepper = outOfOrder && el.closest('[data-stepper]') !== null;
      if ((outOfOrder && empty && visuallyHiddenByLibrary(el)) || stepper) {
        out.push(n === 1 ? base : `${base} #${String(n)}`);
      }
    }
    return out;
  });
}

export interface KeyboardHarness {
  /** `moves`: the arrow only moves the focus here, as Tab does, so the focused control is not operated. */
  press: (keys: string, o?: { moves?: boolean }) => Promise<void>;
  type: (text: string) => Promise<void>;
  /** The state key of the current page and overlay. */
  state: () => Promise<string>;
  /** The accessible `role "name"` of the focused control. */
  focusName: () => Promise<string>;
  /** Controls on screen now that have not been operated in the current state, nor are `done`. */
  pendingHere: () => Promise<string[]>;
  collected: () => ReadonlySet<string>;
  operated: () => ReadonlySet<string>;
  /** Route states seen so far. */
  visited: () => ReadonlySet<string>;
  uncovered: () => string[];
  unvisited: (required: readonly string[]) => string[];
}

/**
 * `done`: keys the part's drains treat as operated because an earlier part operates them
 * (`DRAIN_SKIP`, #130). They only leave `pendingHere`; `collected`, `operated` and `uncovered`
 * ignore them.
 */
export function keyboardHarness(
  page: Page,
  done: ReadonlySet<string> = new Set(),
  /**
   * The regions other parts drain (`drainElsewhere`, #411): a Tab or Shift+Tab that lands inside
   * one changes nothing on the page, so it is not followed by a collect. Passing over the editor's
   * Style section costs about 60 reads of the whole dialog otherwise.
   */
  passOver?: string,
): KeyboardHarness {
  const collected = new Set<string>();
  const operated = new Set<string>();
  const visited = new Set<string>();
  // Panels the traversal made with Duplicate (plan #64), by `data-panel` id: 1 for a copy of a
  // board's own panel, 2 for a copy of that copy. A first copy is collected and operated like any
  // panel; a copy of a copy is not collected, so the copies end there. A page load starts a fresh
  // board (the stub's), so it forgets them.
  const copies = new Map<string, number>();
  page.on('load', () => {
    copies.clear();
  });

  async function panelIds(): Promise<string[]> {
    return page.evaluate(() =>
      [...document.querySelectorAll('[data-panel]')].map((e) => e.getAttribute('data-panel') ?? ''),
    );
  }

  /** The panel a Duplicate acts on: the focused control's, or the one whose menu is open. */
  async function sourcePanel(): Promise<string | null> {
    return page.evaluate(() => {
      const own = document.activeElement?.closest('[data-panel]');
      const p = own ?? document.querySelector('[data-panel]:has([aria-expanded="true"])');
      return p?.getAttribute('data-panel') ?? null;
    });
  }

  /** Keys in `root` of the controls of copies of copies, with their `#n` among equals. */
  async function beyondFirstCopy(root: Locator): Promise<string[]> {
    const out: string[] = [];
    for (const [id, depth] of copies) {
      if (depth < 2) continue;
      const panel = root.locator(`[data-panel="${id}"]`);
      if ((await panel.count()) === 0) continue;
      for (const key of new Set(parseSnapshot(await panel.ariaSnapshot()).map(baseKey))) {
        const m = /^([a-z]+) "(.*)"$/.exec(key);
        if (m === null) continue;
        const same = root.getByRole(m[1] as Parameters<Page['getByRole']>[0], {
          name: m[2] ?? '',
          exact: true,
        });
        const n = await same.count();
        for (let i = 0; i < n; i++) {
          const inside = await same
            .nth(i)
            .evaluate((e, pid) => e.closest(`[data-panel="${pid}"]`) !== null, id);
          if (inside) out.push(i === 0 ? key : `${key} #${String(i + 1)}`);
        }
      }
    }
    return out;
  }

  async function scope(): Promise<{ state: string; root: Locator }> {
    const { h1, overlay } = await readState(page);
    const route = routeOf(new URL(page.url()).pathname, h1);
    visited.add(route);
    const app = page.locator('#root');
    const root =
      overlay.kind === 'none'
        ? (await app.count()) > 0
          ? app
          : page.locator('body')
        : overlay.kind === 'popover'
          ? page.locator(POPOVER).last()
          : page.locator('[role="dialog"]').last();
    return { state: stateKey(route, overlay.key), root };
  }

  /** Let a navigation or overlay change finish rendering before reading the page. */
  async function settle(): Promise<void> {
    await page.evaluate(
      () =>
        new Promise<void>((r) => {
          requestAnimationFrame(() => {
            requestAnimationFrame(() => {
              r();
            });
          });
        }),
    );
  }

  /** The state now; `last` keeps it for the error of a read that never held still. */
  let last = '';
  async function stateNow(): Promise<string> {
    const { h1, overlay } = await readState(page);
    last = stateKey(routeOf(new URL(page.url()).pathname, h1), overlay.key);
    return last;
  }

  /** Keys in scope now, less the screen-reader-only controls and copies of copies. */
  async function snapshot(timeout?: number): Promise<{ state: string; value: string[] }> {
    const { state, root } = await scope();
    let skip = await screenReaderOnly(root);
    const yaml = await root.ariaSnapshot(timeout === undefined ? {} : { timeout });
    skip = [...skip, ...(await screenReaderOnly(root)), ...(await beyondFirstCopy(root))];
    return { state, value: parseSnapshot(yaml).filter((k) => !skip.includes(k)) };
  }

  function unstable(): Error {
    return new Error(`keyboard: state changed during read ×3 (${last})`);
  }

  /** Signing out ends in a new document (#60): a read that it cuts off is made again there. */
  async function collect(): Promise<void> {
    try {
      await collectHere();
    } catch (e) {
      if (!String(e).includes('Execution context was destroyed')) throw e;
      await page.waitForLoadState();
      await collectHere();
    }
  }

  async function collectHere(): Promise<void> {
    await settle();
    // A closing overlay's controls are not the state's (#300): since overlays zoom closed (#322),
    // a select's list box stays in the page through its exit, so the read waits for it to go.
    await page
      .waitForFunction(() => document.querySelector('[data-exiting]') === null, null, {
        timeout: 2_000,
      })
      .catch(() => undefined);
    // Undefined: an overlay opened or closed under every read; the next keystroke collects again.
    const r = await stableRead(() => snapshot(5_000), stateNow, 3, settle);
    if (r === undefined) return;
    for (const k of r.value) collected.add(`${r.state} › ${k}`);
  }

  /** `role "name"` (with its `#n` among equals in the current scope) of the focused control. */
  async function focused(): Promise<string | null> {
    // document.activeElement, not :focus: WebKit stops matching :focus when the window loses focus.
    const path = await page.evaluate(() => {
      let el = document.activeElement;
      if (el === null || el === document.body || el === document.documentElement) return null;
      // React Aria's combobox keeps focus on the input and marks the option it points at.
      const id = el.getAttribute('aria-activedescendant');
      if (id) el = document.getElementById(id) ?? el;
      el = el.closest('[role="grid"], [role="tree"]') ?? el;
      const parts: string[] = [];
      for (
        let e: Element | null = el;
        e !== null && e !== document.documentElement;
        e = e.parentElement
      ) {
        const parent: Element | null = e.parentElement;
        const index = parent === null ? 1 : [...parent.children].indexOf(e) + 1;
        parts.unshift(`${e.tagName.toLowerCase()}:nth-child(${String(index)})`);
      }
      return `html > ${parts.join(' > ')}`;
    });
    if (path === null) return null;
    const target = page.locator(path);
    if ((await target.count()) === 0) return null;
    const first = parseSnapshot((await target.ariaSnapshot()).split('\n')[0] ?? '')[0];
    if (first === undefined) return null;
    const m = /^([a-z]+) "(.*)"$/.exec(first);
    if (m === null) return null;
    const role = m[1] ?? '';
    const { root } = await scope();
    const yaml = await root.ariaSnapshot();
    const keys = parseSnapshot(yaml).filter((k) => k === first || k.startsWith(`${first} #`));
    if (keys.length <= 1) return first;
    const same = root
      .getByRole(role as Parameters<Page['getByRole']>[0], {
        name: namesOfKey(m[2] ?? ''),
        exact: true,
      })
      .and(page.locator(OUTSIDE_TREE));
    const n = await same.count();
    for (let i = 0; i < n; i++) {
      if (
        await same.nth(i).evaluate((e) => {
          // Into open shadow roots: the editor's textbox is focused inside its host (plan #63 R2).
          let a = document.activeElement;
          while (a?.shadowRoot?.activeElement) a = a.shadowRoot.activeElement;
          return a !== null && (e === a || e.contains(a));
        })
      ) {
        return i === 0 ? first : `${first} #${String(i + 1)}`;
      }
    }
    return first;
  }

  async function record(): Promise<string | null> {
    const r = await stableRead(
      async () => {
        const { state } = await scope();
        return { state, value: await focused() };
      },
      stateNow,
      3,
      settle,
    );
    if (r === undefined) throw unstable();
    if (r.value === null) return null;
    operated.add(`${r.state} › ${r.value}`);
    return r.value;
  }

  return {
    async press(keys, o) {
      const overlayOpen = (await readState(page)).overlay.key !== 'none';
      const operates = OPERATING.test(keys) && o?.moves !== true;
      const f = operates || (keys === 'Escape' && overlayOpen) ? await record() : null;
      const dup = f !== null && OPERATING.test(keys) && DUPLICATE.test(f);
      const before = dup ? await panelIds() : [];
      const source = dup ? await sourcePanel() : null;
      await page.keyboard.press(keys);
      if (dup) {
        await settle();
        const depth = (source === null ? 0 : (copies.get(source) ?? 0)) + 1;
        for (const id of await panelIds()) if (!before.includes(id)) copies.set(id, depth);
      }
      if (
        passOver !== undefined &&
        (keys === 'Tab' || keys === 'Shift+Tab') &&
        (await page.evaluate((sel) => document.activeElement?.closest(sel) != null, passOver))
      ) {
        return;
      }
      await collect();
    },
    async type(text) {
      await record();
      await page.keyboard.type(text);
      await collect();
    },
    async state() {
      return (await scope()).state;
    },
    async focusName() {
      return (await focused()) ?? 'none';
    },
    async pendingHere() {
      await settle();
      // Bounded, as in `collect`: a root that unmounts under the read fails it, and it is read
      // again, instead of waiting for the root until the part's timeout.
      const r = await stableRead(() => snapshot(5_000), stateNow, 3, settle);
      if (r === undefined) throw unstable();
      return drainPending(r.value, r.state, operated, done);
    },
    collected: () => collected,
    operated: () => operated,
    visited: () => visited,
    uncovered: () => [...collected].filter((k) => !operated.has(k)).sort(),
    unvisited: (required) => required.filter((r) => !visited.has(r)),
  };
}
