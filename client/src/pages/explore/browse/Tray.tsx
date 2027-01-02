/** One card: its title with a number, its search field, and its list. */
import { useContext, useId, type JSX, type ReactNode } from 'react';
import { FrameContext } from './frameContext';
import { HUES } from './hues';
import { ListSection } from './ListSection';
import { SaidContext, TraysContext } from './traysContext';

export type TrayKind = 'metric' | 'label' | 'value' | 'function';

export interface TrayProps {
  readonly kind: TrayKind;
  readonly title: ReactNode;
  /** For the region and the search field. */
  readonly name: string;
  readonly count?: ReactNode;
  /** Takes back what `count` says. */
  readonly undo?: ReactNode;
  readonly search: {
    readonly value: string;
    readonly onChange: (text: string) => void;
    readonly label: string;
    readonly placeholder: string;
    /** The search over all cards is in use. */
    readonly isDisabled: boolean;
    /** Enter: takes the first that was found. */
    readonly onEnter: () => void;
  };
  /** Between the head and the list. */
  readonly above?: ReactNode;
  readonly children: ReactNode;
}

export function Tray(p: TrayProps): JSX.Element {
  const { search: s } = p;
  const trays = useContext(TraysContext);
  const said = useContext(SaidContext).get(p.kind);
  const saidId = useId();
  const { isFolded, onFold } = useContext(FrameContext);
  return (
    <ListSection
      isFirst={p.kind === 'metric'}
      hue={HUES[p.kind]}
      heading="h3"
      title={p.title}
      count={p.count}
      undo={p.undo}
      data-kind={p.kind}
      data-tray={p.kind}
      aria-label={p.name}
      aria-describedby={said === undefined ? undefined : saidId}
      // What is found has to be seen.
      isFolded={isFolded(p.kind) && s.value === ''}
      {...(onFold === null
        ? {}
        : {
            onToggle: () => {
              onFold(p.kind);
            },
          })}
      search={{
        value: s.value,
        onChange: s.onChange,
        label: s.label,
        hint: s.placeholder,
        isDisabled: s.isDisabled,
        onDown: () => {
          trays.into(p.kind);
        },
        onEnter: s.onEnter,
      }}
    >
      {p.above}
      {p.children}
      <span id={saidId} hidden>
        {said}
      </span>
    </ListSection>
  );
}
