/** An email preview's HTML as React elements (#709 §4.3): not yet implemented. */
import type { JSX } from 'react';

export function EmailHtml(p: { readonly html: string; readonly className?: string }): JSX.Element {
  return <div className={p.className} data-email-html="" />;
}
