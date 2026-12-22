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

/**
 * After a board dialog closes (#752 review r3): once the dialog's own focus restore has run, focus
 * that is lost (on the body, or on an element no longer in the page) goes where `focusAfterEditor`
 * sends it. Focus the dialog restored somewhere is left alone.
 */
export function refocusIfLost(root: Document, panelId: string): void {
  const check = (): void => {
    const el = root.activeElement;
    if (el === null || el === root.body || !el.isConnected) focusAfterEditor(root, panelId);
  };
  requestAnimationFrame(() => {
    setTimeout(check, 0);
  });
}
