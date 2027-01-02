/**
 * The expanded sidebar's width: the user's own, and the one that shows every name in it whole. In
 * `localStorage`, guarded as the sidebar's state.
 */
import {
  clampWidth,
  readWidth,
  shownWidth,
  switchedWidth,
  WIDTH_MAX,
  WIDTH_MIN,
  writeWidth,
  type WidthState,
} from '../kit/widths';
import { size } from '../styles/measures';

export { clampWidth, shownWidth, WIDTH_MAX, WIDTH_MIN };

export const WIDTH_KEY = 'pulsus-dash.sidebarWidth';
/** Set on the shell, in px without the unit; its columns go by it. */
export const WIDTH_VAR = '--sidebar-width';

export const WIDTH_DEFAULT = size['sidebar-expanded'];
/** Dragged to less than this, the sidebar collapses. */
export const COLLAPSE_BELOW = 120;
/** Behind a name: the room of its row's menu button, and the margin. */
const AFTER_NAME = 36;

export type SidebarWidthState = WidthState;

export const readSidebarWidth = (storage: Storage | null): SidebarWidthState =>
  readWidth(storage, WIDTH_KEY, WIDTH_DEFAULT);

export function writeSidebarWidth(storage: Storage | null, s: SidebarWidthState): void {
  writeWidth(storage, WIDTH_KEY, s);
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

export const switched = (s: SidebarWidthState, names: number): SidebarWidthState =>
  switchedWidth(s, names, WIDTH_DEFAULT);
