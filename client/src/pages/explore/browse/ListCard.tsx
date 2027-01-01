/**
 * A column of a query page (SRF-091, T09 §4.12): what is chosen on top, then a list of any size that says when it isn't
 * whole and why, then what was typed as it is. It knows no language: the page reads its text into `Chosen` and its answers
 * into `CardItem`, and draws the rows with `LabelRow`, `ValueRow` or one of its own.
 */
import { useCallback, useMemo, type JSX, type ReactNode } from 'react';
import { usePhone } from '../../../explore/query/useNarrow';
import { tw } from '../../../i18n/messages.queryFrame';
import { cx } from '../../../kit/cx';
import styles from './browse.module.css';
import { switchOf, type Chosen } from './chosen';
import { ChosenRow } from './ChosenRow';
import { leftOf, useListNote, type CardView, type ListNote } from './listWords';
import { Tray, type TrayKind } from './Tray';
import { TrayList, type Tab, type TrayItem } from './TrayList';
import { Waiting } from './TrayRow';
import { useEnter } from './useEnter';

export type { CardView } from './listWords';

export type CardItem<T> = {
  /** Of the thing, wherever it stands. */
  readonly key: string;
  /** What it belongs to, such as the label whose values they are: `onSight` names the groups in sight. */
  readonly group?: string;
} & (
  | {
      readonly is: 'row';
      readonly row: T;
      /** Else as high as rows are. */
      readonly height?: number;
      /** The arrows pass over it. */
      readonly still?: boolean;
    }
  | { readonly is: 'heading'; readonly text: string; readonly onPress?: () => void }
  | { readonly is: 'note'; readonly text: string }
  | { readonly is: 'button'; readonly text: string; readonly onPress: () => void }
  /** Grey rows, for a part that is still read. */
  | { readonly is: 'waits'; readonly rows: number }
);

/** How what was typed is taken without looking it up. */
export type Way = 'is' | 'starts' | 'contains';
const WAYS: readonly Way[] = ['is', 'starts', 'contains'];
/** Labels that are offered to be looked in. */
const MOST_LOOKS = 3;

export interface ListCardProps<T> {
  readonly kind: TrayKind;
  /** Of the region, and the title if there is no other. */
  readonly name: string;
  readonly title?: ReactNode;
  readonly count?: string | null;
  readonly search: {
    readonly value: string;
    readonly onChange: (words: string) => void;
    readonly label: string;
    readonly placeholder: string;
    /** The words of the search over all columns, which take the place of these. */
    readonly all: string;
  };
  /** What is chosen, in the order of the text. */
  readonly chosen?: readonly Chosen[];
  /** Rows of the page's own on top, under what is chosen. */
  readonly pinned?: readonly CardItem<T>[];
  /** The state of the list, and how it goes on: of `useList` or `useLooked`, or `plainView`. */
  readonly view: CardView;
  readonly items: readonly CardItem<T>[];
  readonly row: (x: T, tab: Tab) => ReactNode;
  /** Enter in the search: the first row. */
  readonly onTake: (x: T) => void;
  /** A key on a row; false when it isn't one of its own. */
  readonly onKey?: (x: T, key: string) => boolean;
  /** Takes what was typed as it is; absent: there is no label that it could be of. */
  readonly onWay?: ((how: Way, text: string) => void) | null;
  /** Labels with very many values, in which a search over all labels doesn't look. */
  readonly lookIn?: {
    readonly labels: readonly string[];
    readonly onLook: (label: string, text: string) => void;
  };
  /** Between the head and the list: switches, a form. */
  readonly head?: ReactNode;
  /** Said of the list in place of what its state says; null: nothing. */
  readonly note?: ListNote | null;
  readonly says: {
    /** Nothing has the words. */
    readonly none: string;
    /** Nothing at all. */
    readonly nothing: string;
    readonly failed: string;
    /** When it takes its time. */
    readonly reading?: string;
  };
  /** In place of the list. */
  readonly instead?: ReactNode;
  /** The rows in sight, those on top among them, and the groups, whenever that changes. */
  readonly onSight?: (rows: readonly T[], groups: readonly string[]) => void;
  /** What the list is about beside the words, such as its label: another begins at the top. */
  readonly about?: string;
}

type Drawn<T> = TrayItem &
  (
    | { readonly as: 'item'; readonly x: CardItem<T> }
    | { readonly as: 'chosen'; readonly c: Chosen }
    | {
        readonly as: 'foot';
        readonly says: string;
        readonly words: string;
        readonly act: () => void;
      }
  );

function drawnOf<T>(x: CardItem<T>, h: number): Drawn<T> {
  const own = x.is === 'row' ? x.height : x.is === 'waits' ? x.rows * h : undefined;
  const still = x.is === 'row' ? x.still === true : x.is !== 'button';
  return { key: x.key, height: own ?? h, still, as: 'item', x };
}
const NO_CHOSEN: readonly Chosen[] = [];
const NO_ITEMS: readonly never[] = [];

export function ListCard<T>(p: ListCardProps<T>): JSX.Element {
  const { search, view, items, chosen = NO_CHOSEN, pinned = NO_ITEMS, onWay, lookIn, says } = p;
  const h = usePhone() ? 38 : 28;
  const words = (search.all === '' ? search.value : search.all).trim();
  const own = useListNote(view);
  const note = p.note === undefined ? own : p.note;
  const isInstead = p.instead !== undefined && p.instead !== null;

  const listed = useMemo(() => items.map((x) => drawnOf(x, h)), [items, h]);
  const onTop = useMemo(
    (): readonly Drawn<T>[] => [
      ...chosen.map((c) => ({
        ...{ key: ` chosen ${c.key}`, height: 0, isLoose: true },
        ...{ as: 'chosen' as const, c },
      })),
      ...pinned.map((x) => drawnOf(x, h)),
    ],
    [chosen, pinned, h],
  );
  const way = (key: string, text: string, act: () => void): Drawn<T> => ({
    ...{ key: ` foot ${key}`, height: h },
    ...{ as: 'foot', says: text, words, act },
  });
  const foot: readonly Drawn<T>[] =
    words === '' || isInstead
      ? NO_ITEMS
      : onWay != null
        ? WAYS.map((how) =>
            way(how, tw(`how.${how}`), () => {
              onWay(how, words);
            }),
          )
        : (lookIn?.labels ?? []).slice(0, MOST_LOOKS).map((label) =>
            way(label, tw('way.look', { label }), () => {
              lookIn?.onLook(label, words);
            }),
          );

  const row = (d: Drawn<T>, tab: Tab): ReactNode => {
    if (d.as === 'chosen') return <ChosenRow c={d.c} tab={tab} />;
    if (d.as === 'foot')
      return (
        <Plain tab={tab} onPress={d.act}>
          {d.says} <b>{d.words}</b>
        </Plain>
      );
    const { x } = d;
    switch (x.is) {
      case 'row':
        return p.row(x.row, tab);
      case 'heading':
        return (
          <div role="gridcell" className={cx(styles['heading'])}>
            {x.onPress === undefined ? (
              x.text
            ) : (
              <button type="button" tabIndex={-1} onClick={x.onPress}>
                {x.text}
              </button>
            )}
          </div>
        );
      case 'note':
        return (
          <div role="gridcell" className={cx(styles['note'])}>
            {x.text}
          </div>
        );
      case 'button':
        return (
          <Plain tab={tab} onPress={x.onPress}>
            {x.text}
          </Plain>
        );
      case 'waits':
        return (
          <div role="gridcell">
            <Waiting rows={x.rows} />
          </div>
        );
    }
  };

  const first = items.find((x) => x.is === 'row');
  const onEnter = useEnter(words, view.isAnswered, () => {
    if (first?.is === 'row') p.onTake(first.row);
  });
  const { onSight } = p;
  const seenOf = useCallback(
    (seen: readonly Drawn<T>[]) => {
      const all = [...pinned, ...seen.flatMap((d) => (d.as === 'item' ? [d.x] : []))];
      onSight?.(
        all.flatMap((x) => (x.is === 'row' ? [x.row] : [])),
        [...new Set(all.flatMap((x) => x.group ?? []))],
      );
    },
    [onSight, pinned],
  );
  const isFailed = view.state === 'failed' && items.length === 0;
  const empty = isFailed ? (
    <div className={cx(styles['state'])} role="status">
      <p>{says.failed}</p>
      <Retry onPress={view.retry} />
    </div>
  ) : view.state === 'reading' ? (
    <>
      <Waiting rows={6} />
      {says.reading !== undefined && (
        <p className={cx(styles['state'], styles['later'])} role="status">
          {says.reading}
        </p>
      )}
    </>
  ) : view.state === 'none' || view.state === 'all' ? (
    <p className={cx(styles['state'])}>{words === '' ? says.nothing : says.none}</p>
  ) : null; // Not all was looked through, which the note says.
  return (
    <Tray
      kind={p.kind}
      name={p.name}
      title={p.title ?? <span>{p.name}</span>}
      count={p.count ?? null}
      search={{ ...search, isDisabled: search.all !== '', onEnter }}
      above={
        <>
          {p.head}
          {note !== null && !isInstead && !isFailed && <Note {...note} />}
        </>
      }
    >
      <TrayList
        id={p.kind}
        label={p.name}
        pinned={onTop}
        items={isInstead ? NO_ITEMS : listed}
        foot={foot}
        about={`${p.about ?? ''} ${words}`}
        row={row}
        empty={isInstead ? p.instead : empty}
        nMore={isInstead ? 0 : leftOf(view)}
        onMore={isInstead ? undefined : view.more}
        onSight={seenOf}
        onKey={(d, key) => {
          if (d.as === 'chosen') return onChosenKey(d.c, key);
          return d.as === 'item' && d.x.is === 'row' && p.onKey?.(d.x.row, key) === true;
        }}
      />
    </Tray>
  );
}

function onChosenKey(c: Chosen, key: string): boolean {
  if (key === 'Delete') c.onOut?.();
  else if (key === 'x' && c.canTurn === true && switchOf(c.how) !== null) c.onTurn();
  else return false;
  return true;
}

/** A row of words that does one thing. */
function Plain(p: {
  readonly tab: Tab;
  readonly onPress: () => void;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <div role="gridcell" className={cx(styles['cell'])}>
      <button
        type="button"
        data-main=""
        tabIndex={p.tab}
        className={cx(styles['more'])}
        onClick={p.onPress}
      >
        {p.children}
      </button>
    </div>
  );
}

export function Retry({ onPress }: { readonly onPress: () => void }): JSX.Element {
  return (
    <button type="button" className={cx(styles['link'])} onClick={onPress}>
      {tw('list.retry')}
    </button>
  );
}

/** A line above a list: what couldn't be read or shown. */
export function Note({ text, onRetry }: ListNote): JSX.Element {
  return (
    <div className={cx(styles['state'])} role="status">
      <p>
        {text} {onRetry !== undefined && <Retry onPress={onRetry} />}
      </p>
    </div>
  );
}
