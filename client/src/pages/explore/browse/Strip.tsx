/** The heads of the columns alone, each with what is chosen in it: in place of the columns, and on a phone as their tabs. */
import type { JSX, Ref } from 'react';
import { ToggleButton, ToggleButtonGroup, type Key } from 'react-aria-components';
import { cx } from '../../../kit/cx';
import styles from './frame.module.css';

export interface StripPart {
  /** A `TrayKind`, whose colour it has. */
  readonly id: string;
  readonly title: string;
  readonly said?: string;
}

const words = (p: StripPart): JSX.Element => (
  <>
    <b>{p.title}</b> {p.said !== undefined && <span>{p.said}</span>}
  </>
);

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
        <button
          key={x.id}
          type="button"
          className={cx(styles['part'])}
          data-kind={x.id}
          data-tip={x.said}
          onClick={() => {
            p.onOpen(x.id);
          }}
        >
          {words(x)}
        </button>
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
    <ToggleButtonGroup
      aria-label={p.label}
      selectionMode="single"
      disallowEmptySelection
      selectedKeys={[p.tab]}
      onSelectionChange={(s: Set<Key>) => {
        for (const id of s) p.onTab(String(id));
      }}
      className={cx(styles['strip'])}
    >
      {p.parts.map((x) => (
        <ToggleButton key={x.id} id={x.id} className={cx(styles['part'])} data-kind={x.id}>
          {words(x)}
        </ToggleButton>
      ))}
    </ToggleButtonGroup>
  );
}
