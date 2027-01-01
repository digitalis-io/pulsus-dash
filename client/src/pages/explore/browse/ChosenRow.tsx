/** stub */
import type { JSX } from 'react';
import type { Chosen } from './chosen';
import type { Tab } from './TrayList';

export function ChosenRow({ c }: { readonly c: Chosen; readonly tab: Tab }): JSX.Element {
  return <div role="gridcell">{c.label}</div>;
}
