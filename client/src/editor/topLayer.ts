/**
 * The editor's tooltips, its suggestions above all, in the browser's top layer: whatever box, strip or neighbour there is on the
 * page, none is drawn over them, and no `transform` or `contain` around the editor moves them.
 *
 * On iOS CodeMirror gives them a place in the editor (`absolute`) and not in the window. In the top layer such a place counts
 * from the corner of the document, so the editor's own is added as a margin, anew when something scrolls.
 */
import type { Extension } from '@codemirror/state';
import { EditorView, ViewPlugin } from '@codemirror/view';

const tipsOf = (view: EditorView): NodeListOf<HTMLElement> =>
  view.dom.querySelectorAll<HTMLElement>(':scope > .cm-tooltip');

function raise(view: EditorView): void {
  if (!view.dom.isConnected) return;
  for (const tip of tipsOf(view)) {
    // Not every engine has it (jsdom); there the tooltip stays where it is.
    if (typeof (tip as Partial<HTMLElement>).showPopover !== 'function') return;
    if (tip.popover === null) tip.popover = 'manual';
    if (!tip.matches(':popover-open')) tip.showPopover();
    if (tip.style.position === 'absolute') {
      const { left, top } = view.dom.getBoundingClientRect();
      tip.style.marginLeft = `${String(left + window.scrollX)}px`;
      tip.style.marginTop = `${String(top + window.scrollY)}px`;
    } else if (tip.style.marginLeft !== '') {
      tip.style.marginLeft = '';
      tip.style.marginTop = '';
    }
  }
}

const followed = ViewPlugin.define((view) => {
  const follow = (): void => {
    raise(view);
  };
  // Also what scrolls inside the page; a scroll event doesn't bubble.
  window.addEventListener('scroll', follow, { capture: true, passive: true });
  window.addEventListener('resize', follow);
  return {
    destroy() {
      window.removeEventListener('scroll', follow, { capture: true });
      window.removeEventListener('resize', follow);
    },
  };
});

/** After every update, as that is when tooltips are made; they are measured in the frame after. */
export const inTopLayer: Extension = [
  followed,
  EditorView.updateListener.of((u) => {
    raise(u.view);
  }),
];
