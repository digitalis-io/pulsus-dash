/** The heads of the columns alone, each with what is chosen in it: in place of the columns, and on a phone as their tabs. */
import type { JSX, Ref } from 'react';
import { cx } from '../../../kit/cx';
import { Section } from '../../../kit/Section';
import { SegmentedControl } from '../../../kit/SegmentedControl';
import styles from './frame.module.css';
import { HUES } from './hues';

export interface StripPart {
  /** A `TrayKind`, whose colour it has. */
  readonly id: string;
  readonly title: string;
  readonly said?: string;
}

/** A press opens the columns at this one. Out of sight it stays, so that the focus can go from it to its column. */
export function Strip({
  ref,
  ...p
}: {
  readonly label: string;
  readonly parts: readonly StripPart[];
  readonly isHidden: boolean;
  readonly onOpen: (id: string) => void;
  readonly ref?: Ref<HTMLDivElement>;
}): JSX.Element {
  return (
    <div
      ref={ref}
      role="group"
      aria-label={p.label}
      className={cx(styles['strip'])}
      hidden={p.isHidden}
      data-strip=""
    >
      {p.parts.map((x) => (
        <Section
          key={x.id}
          hue={HUES[x.id as keyof typeof HUES]}
          heading="h3"
          title={x.title}
          count={x.said}
          isFilled
          isFolded
          data-kind={x.id}
          data-tip={x.said}
          onToggle={() => {
            p.onOpen(x.id);
          }}
        />
      ))}
    </div>
  );
}

export function Tabs(p: {
  readonly label: string;
  readonly parts: readonly StripPart[];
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
