/**
 * A panel's description with its formatting: the lazy entry of `PanelAbout`, which brings the Markdown renderer, so
 * that it never loads with a board (`markdown-in-route`, ADR-0014 §8).
 */
import type { ReactNode } from 'react';
import { renderMarkdown } from '../../security/sanitise/markdown';

export default function PanelAboutText(p: {
  readonly text: string;
  /** What its variables have picked, by name (`pickedWords`). */
  readonly words: ReadonlyMap<string, string>;
}): ReactNode {
  return renderMarkdown(
    p.text,
    { vars: p.words, entity: null },
    { policy: 'note', appOrigin: location.origin },
  ).node;
}
