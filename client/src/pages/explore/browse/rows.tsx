/** The rows of labels and of values, the same on every query page. What a press does is the page's. */
import type { JSX } from 'react';
import { marked } from '../../../explore/prom/names';
import { tw } from '../../../i18n/messages.queryFrame';
import { cx } from '../../../kit/cx';
import styles from './browse.module.css';
import type { Tab } from './TrayList';
import { Marked, SmallButton, Tick, TrayRow } from './TrayRow';

export interface LabelRowProps {
  readonly tab: Tab;
  readonly name: string;
  /** The whole row as one sentence. */
  readonly label: string;
  /** Of the search, marked in the name. */
  readonly words: string;
  /** Its number of values, as `countWords` has it; '' when nobody knows. */
  readonly n: string;
  /** What is asked of it, in the place of the number: "is cart". */
  readonly asked?: string;
  /** Its values stand beside it. */
  readonly isHand: boolean;
  /** It doesn't fit, but may be pressed. */
  readonly isDim?: boolean;
  readonly onPress: () => void;
  /** *Group by*; `why` it can't be done. Absent: there is no such button. */
  readonly group?: {
    readonly isOn: boolean;
    readonly why: string | null;
    readonly onPress: () => void;
  } | null;
  /** Another button in its place. */
  readonly other?: {
    readonly text: string;
    readonly tip: string;
    readonly onPress: () => void;
  } | null;
}

export function LabelRow(p: LabelRowProps): JSX.Element {
  const { tab, name, asked = '', group, other } = p;
  return (
    <TrayRow
      tab={tab}
      state={p.isHand ? 'hand' : p.isDim === true ? 'dim' : undefined}
      label={p.label}
      ticked={p.isHand}
      onPress={p.onPress}
      tools={
        other != null ? (
          <SmallButton tab={tab} data-quiet="" data-tip={other.tip} onClick={other.onPress}>
            {other.text}
          </SmallButton>
        ) : group != null ? (
          <SmallButton
            tab={tab}
            on={group.isOn}
            data-quiet=""
            aria-pressed={group.isOn}
            aria-label={tw('label.group.name', { name })}
            aria-disabled={group.why !== null}
            data-tip={group.why ?? undefined}
            onClick={group.onPress}
          >
            {tw('label.group')}
          </SmallButton>
        ) : undefined
      }
    >
      <span className={cx(styles['name'])} data-tip={name} data-tip-cut="">
        <Marked pieces={marked(name, p.words)} />
      </span>
      {asked === '' ? (
        <span className={cx(styles['number'], styles['ofKind'])}>{p.n}</span>
      ) : (
        <span className={cx(styles['asked'])} data-tip={asked} data-tip-cut="">
          {asked}
        </span>
      )}
    </TrayRow>
  );
}

export interface ValueRowProps {
  readonly tab: Tab;
  readonly value: string;
  /** The whole row as one sentence. */
  readonly label: string;
  readonly words: string;
  /** Chosen, or left out. */
  readonly state?: 'on' | 'not' | undefined;
  /** '' while it isn't known; absent: it has none, and no room for one. */
  readonly n?: string | undefined;
  /** The share of the highest number, 0 to 1. */
  readonly bar?: number | undefined;
  /** The label that it is of, where the list is about several. */
  readonly of?: string | undefined;
  /** What else is to be said of it, in small. */
  readonly aside?: string | undefined;
  /** Why it can't be taken; null: it can. */
  readonly why?: string | null;
  /** Takes it in or out; `not`: with *Not*. */
  readonly onTake: (not: boolean) => void;
}

export function ValueRow(p: ValueRowProps): JSX.Element {
  const { tab, value, state, why = null } = p;
  return (
    <TrayRow
      tab={tab}
      state={state ?? (why === null ? undefined : 'dim')}
      ticked={state !== undefined}
      bar={p.bar}
      label={p.label}
      onPress={() => {
        p.onTake(state === 'not');
      }}
      tools={
        state === 'not' ? undefined : (
          <SmallButton
            tab={tab}
            data-quiet=""
            aria-label={tw('value.not.name', { value })}
            onClick={() => {
              p.onTake(true);
            }}
          >
            {tw('value.not')}
          </SmallButton>
        )
      }
    >
      <Tick state={state} />
      {p.of !== undefined && <span className={cx(styles['label'])}>{p.of}</span>}
      <span
        className={cx(styles['name'])}
        data-tip={why ?? value}
        data-tip-cut={why === null ? '' : undefined}
      >
        {value === '' ? '""' : <Marked pieces={marked(value, p.words)} />}
      </span>
      {p.aside !== undefined && <span className={cx(styles['label'])}>{p.aside}</span>}
      {p.n !== undefined && <span className={cx(styles['number'])}>{p.n}</span>}
    </TrayRow>
  );
}
