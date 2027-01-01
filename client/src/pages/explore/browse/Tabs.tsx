/** The heads of lists beside each other, as tabs on a phone. */
import type { JSX } from 'react';
import { SegmentedControl } from '../../../kit/SegmentedControl';

export interface TabPart {
  /** A `TrayKind`, whose colour it has. */
  readonly id: string;
  readonly title: string;
  readonly said?: string;
}

export function Tabs(p: {
  readonly label: string;
  readonly parts: readonly TabPart[];
  readonly tab: string;
  readonly onTab: (id: string) => void;
}): JSX.Element {
  return (
    <SegmentedControl
      label={p.label}
      options={p.parts.map((x) => ({
        id: x.id,
        label: x.title,
        ...(x.said === undefined ? {} : { ariaLabel: `${x.title}, ${x.said}` }),
      }))}
      value={p.tab}
      onChange={p.onTab}
    />
  );
}
