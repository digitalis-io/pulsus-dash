/**
 * Where focus goes as the panel or widget editor closes (#90). Its own module (#752), so the board
 * page returns focus without importing the editors, which load on demand (`lazyEditors.tsx`).
 */

/** After the dialog closes: the panel's Panel menu button, else the toolbar's Add panel. */
export function focusAfterEditor(root: ParentNode, panelId: string): void {
  // `CSS.escape` is not used: jsdom lacks it.
  const panel = [...root.querySelectorAll<HTMLElement>('[data-panel]')].find(
    (p) => p.dataset['panel'] === panelId,
  );
  const target =
    panel?.querySelector<HTMLElement>('[data-panel-menu]') ??
    root.querySelector<HTMLElement>('[data-board-add]');
  target?.focus();
}
