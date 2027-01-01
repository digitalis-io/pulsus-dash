/**
 * The editor's tooltips, its suggestions above all, in the browser's top layer: whatever box, strip or neighbour there is on the
 * page, none is drawn over them, and no `transform` or `contain` around the editor moves them.
 */
import type { Extension } from '@codemirror/state';
import { EditorView } from '@codemirror/view';

function raise(view: EditorView): void {
  if (!view.dom.isConnected) return;
  for (const tip of view.dom.querySelectorAll<HTMLElement>(':scope > .cm-tooltip')) {
    // Not every engine has it (jsdom); there the tooltip stays where it is.
    if (typeof (tip as Partial<HTMLElement>).showPopover !== 'function') return;
    if (tip.popover === null) tip.popover = 'manual';
    if (!tip.matches(':popover-open')) tip.showPopover();
  }
}

/** After every update, as that is when tooltips are made; they are measured in the frame after. */
export const inTopLayer: Extension = EditorView.updateListener.of((u) => {
  raise(u.view);
});
