/** One card: its title with a number, its search field, and its list. */
import { useContext, useId, type JSX, type ReactNode } from 'react';
import { SearchField } from '../../../kit/SearchField';
import { Section } from '../../../kit/Section';
import { FrameContext } from './frameContext';
import { HUES } from './hues';
import { SaidContext, TraysContext } from './traysContext';

export type TrayKind = 'metric' | 'label' | 'value' | 'function';

export interface TrayProps {
  readonly kind: TrayKind;
  readonly title: ReactNode;
  /** For the region and the search field. */
  readonly name: string;
  readonly count?: string | null;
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
  const { onFold } = useContext(FrameContext);
  return (
    <Section
      hue={HUES[p.kind]}
      heading="h3"
      title={p.title}
      count={p.count}
      isFilled
      data-kind={p.kind}
      data-tray={p.kind}
      aria-label={p.name}
      aria-describedby={said === undefined ? undefined : saidId}
      {...(onFold === null ? {} : { onToggle: onFold })}
      actions={
        <SearchField
          data-tray-search=""
          aria-label={s.label}
          placeholder={s.placeholder}
          value={s.value}
          disabled={s.isDisabled}
          onChange={s.onChange}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === 'ArrowDown') trays.into(p.kind);
            else if (e.key === 'Enter') s.onEnter();
            else if (e.key === 'Escape' && s.value !== '') s.onChange('');
            else return;
            e.preventDefault();
            e.stopPropagation();
          }}
        />
      }
    >
      {p.above}
      {p.children}
      <span id={saidId} hidden>
        {said}
      </span>
    </Section>
  );
}
