/**
 * The expanded sidebar's width: the user's own, and the one that shows every name in it whole. In
 * `localStorage`, guarded as the sidebar's state.
 */
import { size } from '../styles/measures';

export const WIDTH_KEY = 'pulsus-dash.sidebarWidth';
/** Set on the shell, in px without the unit; its columns go by it. */
export const WIDTH_VAR = '--sidebar-width';

export const WIDTH_MIN = 180;
export const WIDTH_MAX = 640;
export const WIDTH_DEFAULT = size['sidebar-expanded'];
/** Dragged to less than this, the sidebar collapses. */
export const COLLAPSE_BELOW = 120;
/** Behind a name: the room of its row's menu button, and the margin. */
const AFTER_NAME = 36;

export interface SidebarWidthState {
  /** The width the user chose. */
  readonly own: number;
  /** The width that shows the names whole, while it does; else null. */
  readonly fit: number | null;
}

export const clampWidth = (px: number): number =>
  Math.round(Math.min(WIDTH_MAX, Math.max(WIDTH_MIN, px)));

export const shownWidth = (s: SidebarWidthState): number => s.fit ?? s.own;

export function readSidebarWidth(storage: Storage | null): SidebarWidthState {
  try {
    const v = JSON.parse(storage?.getItem(WIDTH_KEY) ?? 'null') as Partial<
      Record<keyof SidebarWidthState, unknown>
    > | null;
    const px = (x: unknown): number | null =>
      typeof x === 'number' && Number.isFinite(x) ? clampWidth(x) : null;
    return { own: px(v?.own) ?? WIDTH_DEFAULT, fit: px(v?.fit) };
  } catch {
    return { own: WIDTH_DEFAULT, fit: null };
  }
}

export function writeSidebarWidth(storage: Storage | null, s: SidebarWidthState): void {
  try {
    storage?.setItem(WIDTH_KEY, JSON.stringify(s));
  } catch {
    // Storage unavailable: the width lives for this page only.
  }
}

/** The width at which no name that is in the sidebar now is cut, at least the default. */
export function widthOfNames(sidebar: Element): number {
  const left = sidebar.getBoundingClientRect().left;
  const range = document.createRange();
  let right = 0;
  for (const el of sidebar.querySelectorAll('[data-menu-name]')) {
    // The text's own box, which is whole though the element cuts it.
    range.selectNodeContents(el);
    right = Math.max(right, range.getBoundingClientRect().right - left);
  }
  return clampWidth(Math.max(WIDTH_DEFAULT, Math.ceil(right) + AFTER_NAME));
}

/** The switch between the two widths. Names that are whole already make it the default width. */
export function switched(s: SidebarWidthState, names: number): SidebarWidthState {
  if (s.fit !== null) return { own: s.own, fit: null };
  return { own: names === s.own ? WIDTH_DEFAULT : s.own, fit: names };
}
