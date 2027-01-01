/**
 * What the keyboard harness asks the page after each key (`keyboardCoverage.ts`), in one round trip: the state, read
 * together with a print of everything that the controls and their names come from. A page with the same state and
 * the same print has the same controls, so its accessibility snapshot, which costs far more, is taken once.
 */
import type { Page } from '@playwright/test';

export type Overlay = { key: string; kind: 'none' | 'popover' | 'modal' };

export interface PageLook {
  h1: string;
  overlay: Overlay;
  /** Equal for two pages only when each element, attribute, text, value and shown control in scope is the same. */
  print: string;
}

/** Waits `frames` frames, and then for closing overlays to go, before the page is read. */
export async function look(page: Page, frames: number): Promise<PageLook> {
  return page.evaluate(async (n) => {
    const POPOVER = '[data-trigger]:not([data-trigger="TooltipTrigger"])';
    const frame = () =>
      new Promise<void>((r) => {
        requestAnimationFrame(() => {
          r();
        });
      });
    for (let i = 0; i < n; i++) await frame();
    // A closing overlay's controls are not the state's (#300): since overlays zoom closed (#322),
    // a select's list box stays in the page through its exit, so the read waits for it to go.
    const until = performance.now() + 2_000;
    while (n > 0 && document.querySelector('[data-exiting]') !== null && performance.now() < until)
      await frame();

    const h1 = document.querySelector('h1')?.textContent ?? '';
    const roots = [...document.querySelectorAll(`${POPOVER}, [role="dialog"]`)].filter(
      (el) =>
        el.closest('#root') === null &&
        el.closest('[data-trigger="TooltipTrigger"]') === null &&
        // A closing overlay (its exit animation) is no longer the state.
        el.closest('[data-exiting]') === null,
    );
    const top = roots.at(-1);
    let overlay: Overlay = { key: 'none', kind: 'none' };
    if (top !== undefined) {
      // The overlay's own widget: a menu inside a popover, else the dialog, else a list box.
      const el =
        top.querySelector('[role="menu"]') ??
        (top.matches('[role="dialog"]') ? top : top.querySelector('[role="dialog"]')) ??
        top.querySelector('[role="listbox"]');
      const labelledBy = el?.getAttribute('aria-labelledby');
      const name =
        el?.getAttribute('aria-label') ??
        (labelledBy ? (document.getElementById(labelledBy)?.textContent ?? '') : '');
      overlay = {
        key: `${el?.getAttribute('role') ?? 'dialog'} "${name}"`,
        kind: top.matches(POPOVER) ? 'popover' : 'modal',
      };
    }

    let [a, b, size] = [0xdeadbeef, 0x41c6ce57, 0];
    const add = (s: string): void => {
      size += s.length + 1;
      for (let i = 0; i <= s.length; i++) {
        const c = i === s.length ? 0x1_0000 : s.charCodeAt(i);
        a = Math.imul(a ^ c, 2654435761);
        b = Math.imul(b ^ c, 1597334677);
        a = (a << 5) | (a >>> 27);
        b = (b << 7) | (b >>> 25);
      }
    };
    // Where the focus and the pointer are, with the tooltip there, is no part of a control or its name; nor is
    // whether it is chosen, on or open.
    const MOVES = new Set([
      'aria-checked',
      'aria-expanded',
      'aria-pressed',
      'aria-selected',
      'aria-describedby',
      'data-focused',
      'data-focus-visible',
      'data-focus-within',
      'data-hovered',
      'data-pressed',
      'data-selected',
    ]);
    // Made anew each time something opens: which of them are the same counts, not how they read.
    const ids = new Map<string, string>();
    const place = (id: string): string => {
      const at = ids.get(id) ?? `#${String(ids.size)}`;
      ids.set(id, at);
      return at;
    };
    // What one of those shows or hides by a style is read from the control itself.
    const CONTROL =
      'a, button, input, select, textarea, summary, [role], [tabindex], [contenteditable]';
    const walk = (parent: Element | ShadowRoot): void => {
      for (const node of parent.childNodes) {
        if (node instanceof Text) add(node.data);
        if (!(node instanceof Element)) continue;
        add(node.localName);
        for (const at of node.attributes) {
          if (MOVES.has(at.name)) continue;
          // A button out of the tab order may be for screen readers only; other tab stops just move.
          if (at.name === 'tabindex' && node.localName !== 'button') continue;
          add(at.name);
          add(at.value.replace(/react-aria[\w-]*|_r_\w+_/g, place));
        }
        if (node.matches(CONTROL))
          add(node.checkVisibility({ visibilityProperty: true }) ? 'shown' : 'hidden');
        if (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement)
          add(node.value);
        if (node.shadowRoot !== null) walk(node.shadowRoot);
        walk(node);
        add('/');
      }
    };
    // What the controls are read from (`scope` in keyboardCoverage.ts): a tooltip beside it is no part of it.
    const all = document.querySelectorAll(overlay.kind === 'popover' ? POPOVER : '[role="dialog"]');
    walk(
      (overlay.kind === 'none' ? document.getElementById('root') : all[all.length - 1]) ??
        document.body,
    );
    return { h1, overlay, print: `${String(size)}.${String(a >>> 0)}.${String(b >>> 0)}` };
  }, frames);
}
