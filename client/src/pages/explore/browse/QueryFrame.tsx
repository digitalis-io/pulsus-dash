/**
 * The frame of the query pages (SRF-093, T09 §4.12): the search over all columns with the actions, four columns, the query's
 * text, and its result. It knows no language. The columns can be folded to their heads, which is kept in this browser; on a
 * phone they are tabs.
 */
import {
  useCallback,
  useContext,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
  type Ref,
} from 'react';
import { usePhone } from '../../../explore/query/useNarrow';
import { tw } from '../../../i18n/messages.queryFrame';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { Icon } from '../../../kit/Icon';
import { inTextField } from '../../../kit/inTextField';
import { Tooltip } from '../../../kit/Tooltip';
import { ContextSummary } from '../../../shell/ContextSummary';
import { safeStorage } from '../../../theme/theme';
import styles from './frame.module.css';
import { FrameContext, type Frame } from './frameContext';
import { PageSwitch, type QueryPage } from './PageSwitch';
import { QueryActions, type Act, type QueryActionsProps } from './QueryActions';
import { Trays } from './Trays';
import type { TraysControl } from './traysContext';

const SIZES_KEY = 'pulsus-dash.queryColumns';
const FOLDED_KEY = 'pulsus-dash.queryFolded';

export interface QueryFrameProps {
  readonly page: QueryPage;
  readonly search: {
    readonly value: string;
    readonly label: string;
    readonly onChange: (text: string) => void;
  };
  /** The filters that a board gave along, in sight whatever is folded. */
  readonly filters: ReactNode;
  /** `Columns`, wherever the page knows what is in them. */
  readonly columns: ReactNode;
  readonly actions: Omit<QueryActionsProps, 'columns'> & { readonly onRedo: Act };
  /** The text. */
  readonly query: ReactNode;
  /** The result. */
  readonly children: ReactNode;
  readonly ref?: Ref<FrameHandle>;
}

export interface FrameHandle {
  /** Goes into the first column that has rows, or to the strip. */
  readonly into: () => void;
}

function readFolded(): boolean {
  try {
    return safeStorage()?.getItem(FOLDED_KEY) === '1';
  } catch {
    return false;
  }
}

function writeFolded(isFolded: boolean): void {
  try {
    safeStorage()?.setItem(FOLDED_KEY, isFolded ? '1' : '0');
  } catch {
    // Storage unavailable: it lives for this page only.
  }
}

/** Where AltGr makes a sign, it comes with Alt, and on some systems with Ctrl. */
const isSign = (e: KeyboardEvent, sign: string): boolean =>
  e.key === sign && (e.getModifierState('AltGraph') || !(e.altKey || e.ctrlKey || e.metaKey));

export function QueryFrame({ search, actions, ref, ...p }: QueryFrameProps): JSX.Element {
  const phone = usePhone();
  const [wanted, setWanted] = useState(readFolded);
  const isFolded = wanted && !phone;
  const fold = useCallback((to: boolean) => {
    setWanted(to);
    writeFolded(to);
  }, []);

  const trays = useRef<TraysControl | null>(null);
  const into = useCallback(() => {
    trays.current?.into(null);
  }, []);
  useImperativeHandle(ref, () => ({ into }), [into]);
  const frame = useMemo<Frame>(
    () => ({
      isFolded,
      onUnfold: () => {
        fold(false);
      },
      control: (c) => {
        trays.current = c;
      },
    }),
    [isFolded, fold],
  );

  const box = useRef<HTMLInputElement>(null);
  const { onUndo, onRedo } = actions;
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.defaultPrevented) return;
      const target = e.composedPath()[0] ?? e.target;
      if (inTextField(target)) return;
      if (target instanceof Element && target.closest('[role="dialog"]') !== null) return;
      if (isSign(e, '/')) box.current?.focus();
      else if (isSign(e, '\\')) {
        if (phone) return;
        fold(!isFolded);
      } else if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'z') {
        const act = e.shiftKey ? onRedo : onUndo;
        if (act === null) return;
        act();
      } else return;
      e.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, [onUndo, onRedo, phone, isFolded, fold]);

  const look = (text: string): void => {
    // What is found has to be seen.
    if (isFolded && text !== '') fold(false);
    search.onChange(text);
  };
  const label = tw(isFolded ? 'unfold' : 'fold');
  return (
    <FrameContext.Provider value={frame}>
      <PageSwitch page={p.page} />
      <div className={cx(styles['page'])} data-query-page={p.page}>
        <div className={cx(styles['srOnly'])}>
          <ContextSummary />
        </div>
        <div className={cx(styles['top'])}>
          <div className={cx(styles['all'])}>
            <Icon name="compass" />
            <input
              ref={box}
              type="text"
              aria-label={search.label}
              placeholder={search.label}
              value={search.value}
              autoComplete="off"
              spellCheck={false}
              data-query-search=""
              onChange={(e) => {
                look(e.target.value);
              }}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return;
                if (e.key === 'ArrowDown' || e.key === 'Enter') into();
                else if (e.key === 'Escape' && search.value !== '') search.onChange('');
                else return;
                e.preventDefault();
                e.stopPropagation();
              }}
            />
            <kbd aria-hidden="true">/</kbd>
          </div>
          <QueryActions
            onUndo={onUndo}
            onClear={actions.onClear}
            saved={actions.saved}
            save={actions.save}
            columns={
              !phone && (
                <Tooltip label={tw('fold.key', { label })} placement="bottom end">
                  <Button
                    variant="ghost"
                    className={cx(styles['icon'], isFolded && styles['isFolded'])}
                    aria-label={label}
                    onPress={() => {
                      fold(!isFolded);
                    }}
                  >
                    <Icon name={isFolded ? 'chevron-down' : 'chevron-up'} />
                  </Button>
                </Tooltip>
              )
            }
          />
        </div>
        <div className={cx(styles['filters'])}>{p.filters}</div>
        {p.columns}
        {p.query}
        {p.children}
      </div>
    </FrameContext.Provider>
  );
}

/** What it is about, labels, values, functions: always these, in this order. */
export type ColumnId = 'what' | 'labels' | 'values' | 'functions';

export interface Column {
  readonly title: string;
  /** What is chosen in it, in a few words. */
  readonly said: string;
  /** A `Tray`. */
  readonly card: ReactNode;
}

const KINDS = [
  ['what', 'metric'],
  ['labels', 'label'],
  ['values', 'value'],
  ['functions', 'function'],
] as const satisfies readonly (readonly [ColumnId, string])[];

/** Which column a phone shows, and whether one is seen at all: what nobody looks at reads nothing. */
export function useColumnTab() {
  const [tab, onTab] = useState<string>(KINDS[0][1]);
  const { isFolded } = useContext(FrameContext);
  const phone = usePhone();
  return { tab, onTab, isSeen: (kind: string) => !isFolded && (!phone || tab === kind) };
}

/** The four columns, as wide and as high on every query page. */
export function Columns({
  columns,
  tab,
  onTab,
}: {
  readonly columns: Readonly<Record<ColumnId, Column>>;
  /** Of `useColumnTab`. */
  readonly tab: string;
  readonly onTab: (kind: string) => void;
}): JSX.Element {
  const frame = useContext(FrameContext);
  return (
    <Trays
      storageKey={SIZES_KEY}
      tabsLabel={tw('tabs')}
      tab={tab}
      onTab={onTab}
      strip={{ label: tw('strip'), ...frame }}
      control={frame.control}
      heightLabel={tw('height')}
      widthLabel={(left, right) => tw('width', { left, right })}
      trays={KINDS.map(([id, kind]) => ({ id: kind, ...columns[id] }))}
    />
  );
}
