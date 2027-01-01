/** stub */
import type { JSX, ReactNode } from 'react';
import type { ListView } from '../../../explore/lists/useList';
import type { Chosen } from './chosen';
import type { ListNote } from './listWords';
import { Tray, type TrayKind } from './Tray';
import type { Tab } from './TrayList';

/** What a card needs of a list: any `ListView` or `Looked` has it. */
export type CardView = Omit<ListView<unknown>, 'pages' | 'isHere' | 'missing'>;

export type CardItem<T> = { readonly key: string } & (
  | { readonly is: 'row'; readonly row: T; readonly height?: number; readonly still?: boolean }
  | { readonly is: 'heading'; readonly text: string; readonly onPress?: () => void }
  | { readonly is: 'note'; readonly text: string }
  | { readonly is: 'button'; readonly text: string; readonly onPress: () => void }
  | { readonly is: 'waits'; readonly rows: number }
);

export type Way = 'is' | 'starts' | 'contains';

export interface ListCardProps<T> {
  readonly kind: TrayKind;
  readonly name: string;
  readonly title?: ReactNode;
  readonly count?: string | null;
  readonly search: {
    readonly value: string;
    readonly onChange: (words: string) => void;
    readonly label: string;
    readonly placeholder: string;
    readonly all: string;
  };
  readonly chosen?: readonly Chosen[];
  readonly pinned?: readonly CardItem<T>[];
  readonly view: CardView;
  readonly items: readonly CardItem<T>[];
  readonly row: (x: T, tab: Tab) => ReactNode;
  readonly onTake: (x: T) => void;
  readonly onKey?: (x: T, key: string) => boolean;
  readonly onWay?: ((how: Way, text: string) => void) | null;
  readonly lookIn?: { readonly labels: readonly string[]; readonly onLook: (l: string) => void };
  readonly head?: ReactNode;
  readonly note?: ListNote | null;
  readonly says: {
    readonly none: string;
    readonly nothing: string;
    readonly failed: string;
    readonly reading?: string;
  };
  readonly instead?: ReactNode;
  readonly onSight?: (rows: readonly T[]) => void;
}

export function ListCard<T>(p: ListCardProps<T>): JSX.Element {
  const search = { ...p.search, isDisabled: false, onEnter: () => undefined };
  return (
    <Tray kind={p.kind} name={p.name} title={p.title} search={search}>
      {null}
    </Tray>
  );
}
