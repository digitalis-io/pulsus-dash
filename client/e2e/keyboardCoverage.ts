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
 *
 * Known pages: most keys only move the focus, over a page whose controls were read before. Each page is
 * read whole once for each state and print (`keyboardPrint.ts`), and what was read then stands for it
 * after that. `KEYBOARD_VERIFY=1` reads every page again and fails when that differs.
 */
import type { Locator, Page } from '@playwright/test';
import { drainPending, stableRead } from './keyboardParts.ts';
import { look, type Overlay } from './keyboardPrint.ts';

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

/** Keys that never change the page under the focus: one frame is enough for what follows it. */
const MOVE = /^(?:Shift\+)?Tab$/;

const SILENCE_TIME = /^(?:((?:Start|End|Last) day): .*|Silence (?:until|from|every) .*)$/;
const TIME_RANGE_NAME =
  /^(?:Last \d+ (?:minutes?|hours?|days?)|\d{1,2} [A-Z][a-z]{2,3} \d{4}, \d{2}:\d{2}:\d{2} – |now[-/\w]* to )/;

/** What a function of a PromQL query works with, whose value follows: one control, whatever is chosen in it. */
const OF_FUNCTION =
  /^((?:Time|Unit|Labels|Values) of \S+|How often \S+ looks|How far \S+ (?:goes back|looks ahead)|What \S+ gives|How much earlier|How they pair|How it fits|Moment|Limit)(: .*)?$/;

/** The names on the page that a name of `parseSnapshot` stands for, where it isn't the name itself. */
export function namesOfKey(name: string): string | RegExp {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (name.endsWith(': <reason>')) return new RegExp(`^${escaped.replace('<reason>', '')}`);
  if (/ alerts? now$/.test(name)) return new RegExp(`^${escaped}(?:, not silenced)?$`);
  if (name === '<time range>') return TIME_RANGE_NAME;
  if (name === '<silence>') return /^Silence (?:until|from|every) /;
  if (/^(?:Start|End|Last) day$/.test(name)) return new RegExp(`^${name}: `);
  if (OF_FUNCTION.test(name)) return new RegExp(`^${escaped}: `);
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

/** Everything but what is in a tree or a grid, which `parseSnapshot` leaves out. */
export const OUTSIDE_TREE = ':not(:is([role="tree"], [role="grid"]) *)';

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
    if (role === 'button') name = name.replace(OF_FUNCTION, '$1');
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
  /** Every control in scope, where the page as it was last read is a known one. */
  keys: () => readonly string[];
  /** Names the page as it was last read: another one, another page. */
  print: () => string;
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

  let latest = '';
  /** The state and the print of the page, after `frames` frames. */
  async function seen(
    frames = 0,
  ): Promise<{ state: string; route: string; overlay: Overlay; print: string }> {
    const { h1, overlay, print } = await look(page, frames);
    const route = routeOf(new URL(page.url()).pathname, h1);
    const state = stateKey(route, overlay.key);
    const deep = [...copies].filter(([, depth]) => depth > 1).map(([id]) => id);
    latest = [state, overlay.kind, print, ...deep].join(' ');
    return { state, route, overlay, print: latest };
  }

  async function scope(): Promise<{ state: string; root: Locator }> {
    const { state, route, overlay } = await seen();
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
    return { state, root };
  }

  /** Let a navigation or overlay change finish rendering before reading the page. */
  async function settle(): Promise<void> {
    await look(page, 2);
  }

  /** The state now; `last` keeps it for the error of a read that never held still. */
  let last = '';
  async function stateNow(): Promise<string> {
    last = (await seen()).state;
    return last;
  }

  interface Keys {
    /** Every control in scope. */
    all: string[];
    /** Less the screen-reader-only controls and copies of copies. */
    own: string[];
  }
  /** What the pages read so far have, by their print. */
  const known = new Map<string, Keys>();
  const verify = process.env['KEYBOARD_VERIFY'] === '1';
  /** `verify`: a print that stood for two pages with different controls. */
  let wrong = '';

  /** The controls in scope now; read from the page only when it is not a known one. */
  async function snapshot(): Promise<{ state: string; value: Keys }> {
    const at = await seen();
    const before = known.get(at.print);
    if (before !== undefined && !verify) {
      visited.add(at.route);
      return { state: at.state, value: before };
    }
    const { state, root } = await scope();
    let skip = await screenReaderOnly(root);
    // Bounded: a root that unmounts under the read fails it, and it is read again.
    const all = parseSnapshot(await root.ariaSnapshot({ timeout: 5_000 }));
    skip = [...skip, ...(await screenReaderOnly(root)), ...(await beyondFirstCopy(root))];
    const value = { all, own: all.filter((k) => !skip.includes(k)) };
    // Known from now on, unless it changed under the read.
    if ((await seen()).print === at.print) {
      if (before !== undefined && JSON.stringify(before) !== JSON.stringify(value)) {
        wrong = `keyboard: a known page has other controls (${state}): ${JSON.stringify([before, value])}`;
      }
      known.set(at.print, value);
    }
    return { state, value };
  }

  function unstable(): Error {
    return new Error(`keyboard: state changed during read ×3 (${last})`);
  }

  /** Signing out ends in a new document (#60): a read that it cuts off is made again there. */
  async function collect(frames = 2): Promise<void> {
    try {
      await collectHere(frames);
    } catch (e) {
      if (!String(e).includes('Execution context was destroyed')) throw e;
      await page.waitForLoadState();
      await collectHere(2);
    }
  }

  async function collectHere(frames: number): Promise<void> {
    const at = await seen(frames);
    const before = known.get(at.print);
    visited.add(at.route);
    // Undefined: an overlay opened or closed under every read; the next keystroke collects again.
    const r =
      before !== undefined && !verify
        ? { state: at.state, value: before }
        : await stableRead(snapshot, stateNow, 3, settle);
    if (wrong !== '') throw new Error(wrong);
    if (r === undefined) return;
    for (const k of r.value.own) collected.add(`${r.state} › ${k}`);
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
    // It may go between the two reads: then nothing of it has the focus.
    const own = await target.ariaSnapshot({ timeout: 2_000 }).catch(() => '');
    const first = parseSnapshot(own.split('\n')[0] ?? '')[0];
    if (first === undefined) return null;
    const m = /^([a-z]+) "(.*)"$/.exec(first);
    if (m === null) return null;
    const role = m[1] ?? '';
    const { all } = (await snapshot()).value;
    if (all.filter((k) => k === first || k.startsWith(`${first} #`)).length <= 1) return first;
    const { root } = await scope();
    const same = root
      .getByRole(role as Parameters<Page['getByRole']>[0], {
        name: namesOfKey(m[2] ?? ''),
        exact: true,
      })
      .and(page.locator(OUTSIDE_TREE));
    // One read of them all: one that goes between two reads would be waited for.
    const i = await same.evaluateAll((els) => {
      // Into open shadow roots: the editor's textbox is focused inside its host (plan #63 R2).
      let a = document.activeElement;
      while (a?.shadowRoot?.activeElement) a = a.shadowRoot.activeElement;
      return els.findIndex((e) => a !== null && (e === a || e.contains(a)));
    });
    if (i > 0) return `${first} #${String(i + 1)}`;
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
      const operates =
        keys === 'Escape'
          ? (await seen()).overlay.key !== 'none'
          : OPERATING.test(keys) && o?.moves !== true;
      const f = operates ? await record() : null;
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
      await collect(MOVE.test(keys) ? 1 : 2);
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
    keys: () => known.get(latest)?.all ?? [],
    print: () => latest,
    async pendingHere() {
      await settle();
      const r = await stableRead(snapshot, stateNow, 3, settle);
      if (r === undefined) throw unstable();
      return drainPending(r.value.own, r.state, operated, done);
    },
    collected: () => collected,
    operated: () => operated,
    visited: () => visited,
    uncovered: () => [...collected].filter((k) => !operated.has(k)).sort(),
    unvisited: (required) => required.filter((r) => !visited.has(r)),
  };
}
