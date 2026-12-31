/** One row of a card's list: its main button, and what else can be done with it. It knows no language. */
import { useId, type ButtonHTMLAttributes, type JSX, type ReactNode } from 'react';
import type { Piece } from '../../../explore/prom/names';
import { cx } from '../../../kit/cx';
import { Icon } from '../../../kit/Icon';
import styles from './browse.module.css';
import type { Tab } from './TrayList';

/** `on`: chosen. `hand`: its card beside it is about it. `not`: left out. `dim`: it doesn't fit, but may be pressed. */
export type RowState = 'on' | 'hand' | 'not' | 'dim';

export interface TrayRowProps {
  readonly tab: Tab;
  readonly state?: RowState | undefined;
  /** The whole name, with what the eye sees by colour and place. */
  readonly label: string;
  readonly onPress: () => void;
  readonly children: ReactNode;
  /** Buttons of the row. */
  readonly tools?: ReactNode;
  /** What else shows at once on pointing at it. */
  readonly tip?: string | undefined;
  /** … under this. */
  readonly title?: string;
  /** What else is known of it, for who can't point. */
  readonly about?: string | undefined;
  readonly ticked?: boolean | undefined;
  /** The share of the longest bar, 0 to 1. */
  readonly bar?: number | undefined;
  readonly barRef?: (el: HTMLElement | null) => void;
}

export function TrayRow(p: TrayRowProps): JSX.Element {
  const about = useId();
  return (
    <div
      className={cx(styles['row'])}
      role="presentation"
      data-state={p.state}
      data-bar={p.bar === undefined ? undefined : ''}
      ref={(el) => {
        el?.style.setProperty('--bar', String(p.bar ?? 0));
      }}
    >
      <div role="gridcell" className={cx(styles['cell'])} aria-selected={p.ticked}>
        <button
          type="button"
          data-main=""
          tabIndex={p.tab}
          className={cx(styles['main'])}
          data-tip={p.tip}
          data-tip-title={p.title}
          aria-describedby={p.about === undefined ? undefined : about}
          onClick={p.onPress}
        >
          {/* One sentence for who doesn't see it: the parts beside each other say little. */}
          <span className={cx(styles['srOnly'])} data-label="">
            {p.label}
          </span>
          <span className={cx(styles['parts'])} aria-hidden="true">
            {p.children}
          </span>
        </button>
        {p.about !== undefined && (
          <span id={about} hidden>
            {p.about}
          </span>
        )}
      </div>
      {p.tools !== undefined && (
        <div role="gridcell" className={cx(styles['tools'])}>
          {p.tools}
        </div>
      )}
    </div>
  );
}

/** A small button of a row or a card: words, or an icon with a name. */
export function SmallButton({
  tab,
  icon,
  on,
  children,
  ...rest
}: Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'className' | 'type'> & {
  readonly tab?: Tab;
  readonly icon?: 'x' | 'plus' | 'copy' | 'eye' | 'chevron-up' | 'chevron-down' | 'pencil';
  readonly on?: boolean;
}): JSX.Element {
  return (
    <button
      type="button"
      tabIndex={tab}
      className={cx(styles['small'], icon === undefined ? undefined : styles['smallIcon'])}
      data-on={on === true ? '' : undefined}
      data-tip={icon === undefined ? undefined : rest['aria-label']}
      {...rest}
    >
      {icon === undefined ? children : <Icon name={icon} />}
    </button>
  );
}

/** A name with the words of the search marked. */
export function Marked({ pieces }: { readonly pieces: readonly Piece[] }): JSX.Element {
  return <>{pieces.map((x, i) => (x.hit ? <mark key={i}>{x.text}</mark> : x.text))}</>;
}

/** The box of a value that can be ticked. */
export function Tick({ state }: { readonly state?: RowState | undefined }): JSX.Element {
  return (
    <span className={cx(styles['tick'])} aria-hidden="true">
      {state === 'on' && <Icon name="check" />}
      {state === 'not' && <Icon name="x" />}
    </span>
  );
}

/** Grey rows of the height of real ones while a list is read. */
export function Waiting({ rows = 8 }: { readonly rows?: number }): JSX.Element {
  return (
    <div className={cx(styles['waiting'])} aria-hidden="true" data-waiting="">
      {Array.from({ length: rows }, (_, i) => (
        <i key={i} />
      ))}
    </div>
  );
}
