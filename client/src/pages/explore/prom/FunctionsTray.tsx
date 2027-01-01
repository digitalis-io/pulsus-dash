/**
 * The functions (T09 §4.9) by what they are for, each with its real name and in plain words; those of the query are marked. One
 * that doesn't fit the metric's type is dim and says why.
 */
import { useMemo, useState, type JSX } from 'react';
import type { PromEdit } from '../../../editor/lang/promql/edit';
import type { FnGroup, FnId } from '../../../editor/lang/promql/functions';
import { fitsKind, functionOf } from '../../../editor/lang/promql/functions';
import {
  functionGroups,
  functionsOf,
  isPageFn,
  type FunctionEntry,
  type PageFn,
} from '../../../explore/prom/lists';
import { marked } from '../../../explore/prom/names';
import type { Row } from '../../../explore/prom/view';
import { usePhone } from '../../../explore/query/useNarrow';
import { promGroupMessages, tf } from '../../../i18n/messages.promFunctions';
import { count, tq, typeWords } from '../../../i18n/messages.promPage';
import { ts } from '../../../i18n/messages.promSteps';
import { cx } from '../../../kit/cx';
import { Icon } from '../../../kit/Icon';
import browse from '../browse/browse.module.css';
import { Tray } from '../browse/Tray';
import { TrayList, type Tab, type TrayItem } from '../browse/TrayList';
import { Marked, SmallButton, TrayRow } from '../browse/TrayRow';
import type { Browsing } from './browsing';
import { Ask, asksFirst } from './fields/Ask';
import styles from './PromPage.module.css';

const ALL = functionsOf(tf, {
  earlier: { name: tq('earlier'), words: tq('earlier.words'), search: tq('earlier.search') },
  limit: { name: tq('limit'), words: tq('limit.words'), search: tq('limit.search') },
});

type Item = TrayItem &
  (
    | { readonly what: 'heading'; readonly group: FnGroup }
    | { readonly what: 'function'; readonly f: FunctionEntry; readonly why: string | null }
  );

export interface FunctionsTrayProps {
  readonly b: Browsing;
  readonly own: string;
  readonly onOwn: (words: string) => void;
  /** Puts a function on, or takes it out. */
  readonly onFunction: (id: FnId) => void;
  /** Puts one more on, after the others. */
  readonly onAgain: (id: FnId) => void;
  /** Something was pressed that asks for nothing more. */
  readonly onDone: () => void;
  /** The functions of the query, and as they show. */
  readonly rows: readonly Row[];
  /** The server draws the rate of a bare counter. */
  readonly isServerRate: boolean;
  /** What the page draws beside the query, and how to put it on or off. */
  readonly page: { readonly on: ReadonlySet<PageFn>; readonly toggle: (id: PageFn) => void };
}

/** Puts series together, so that another one can do it once more. */
const isCombining = (id: FnId | PageFn | null): boolean => {
  if (id === null || isPageFn(id)) return false;
  const { group, fields } = functionOf(id);
  return group === 'combine' && !fields.includes('each');
};

/** The row of a function, where what it asks for opens. */
const rowOf = (id: FnId | PageFn): Element | null =>
  document.querySelector(`[data-tray="function"] [data-key="${id}"]`);

export function FunctionsTray(p: FunctionsTrayProps): JSX.Element {
  const { b, own } = p;
  const h = usePhone() ? 38 : 28;
  const words = b.all === '' ? own : b.all;
  const [metric] = b.named;
  const kind = metric === undefined ? null : b.metrics.typeOf(metric);
  const on = useMemo(() => new Set(p.rows.map((r) => r.fn)), [p.rows]);
  /** The query puts series together already, so one more of these can go round it. */
  const isTogether = p.rows.some((r) => isCombining(r.fn));
  const [asked, setAsked] = useState<{ readonly fn: FnId; readonly at: Element } | null>(null);
  const press = (id: FnId | PageFn, at: Element | null) => {
    if (isPageFn(id)) {
      p.page.toggle(id);
      p.onDone();
      return;
    }
    const canAsk = b.named.length > 0 && b.reading.error === null;
    if (canAsk && !on.has(id) && asksFirst(id) && at !== null) {
      setAsked({ fn: id, at });
      return;
    }
    if (on.has(id) || !asksFirst(id) || at === null) p.onFunction(id);
    // Two of nothing: the page says what is missing.
    else b.press({ do: 'add', fn: id });
    p.onDone();
  };
  const items = useMemo(() => {
    const type = kind === null ? '' : typeWords(kind).name.toLowerCase();
    return functionGroups(ALL, words, kind).flatMap(({ group, entries }): Item[] => [
      { key: ` ${group}`, height: h, still: true, what: 'heading', group },
      ...entries.map((f): Item => {
        const isFit = kind === null || isPageFn(f.id) || f.fits === null || fitsKind(f.id, kind);
        const why = isFit ? null : tq(`functions.needs.${f.fits}`, { type });
        return { key: f.id, height: h, what: 'function', f, why };
      }),
    ]);
  }, [words, kind, h]);

  const isOnNow = (id: FnId | PageFn): boolean =>
    isPageFn(id) ? p.page.on.has(id) : on.has(id) || (id === 'rate' && p.isServerRate);

  const row = (x: Item, tab: Tab): JSX.Element => {
    if (x.what === 'heading')
      return (
        <div role="gridcell" className={cx(browse['heading'])} data-fn-group={x.group}>
          {promGroupMessages[x.group]}
        </div>
      );
    const { f, why } = x;
    const { id } = f;
    const isOn = isOnNow(id);
    const name = { name: f.name, words: f.words };
    return (
      <div className={cx(styles['fn'])} data-fn-group={f.group} role="presentation">
        <TrayRow
          tab={tab}
          state={isOn ? 'on' : why === null ? undefined : 'dim'}
          ticked={isOn}
          label={
            why === null
              ? tq(isOn ? 'functions.on' : 'functions.off', name)
              : tq('functions.dim', { name: f.name, why })
          }
          onPress={() => {
            press(f.id, rowOf(f.id));
          }}
          tools={
            isTogether && !isPageFn(id) && isCombining(id) && why === null ? (
              <SmallButton
                tab={tab}
                data-quiet=""
                aria-label={ts('again.name', { fn: f.name })}
                data-tip={ts('again.tip')}
                onClick={() => {
                  p.onAgain(id);
                  p.onDone();
                }}
              >
                {ts('again')}
              </SmallButton>
            ) : undefined
          }
        >
          <code className={cx(styles['fnName'])}>
            <Marked pieces={marked(f.name, words)} />
          </code>
          <span className={cx(browse['words'])} data-tip={why ?? f.words} data-tip-cut="">
            {why ?? <Marked pieces={marked(f.words, words)} />}
          </span>
          {isOn && <Icon name="check" />}
        </TrayRow>
      </div>
    );
  };
  return (
    <Tray
      kind="function"
      name={tq('functions')}
      title={<span>{tq('functions')}</span>}
      count={count(ALL.length)}
      search={{
        value: own,
        onChange: p.onOwn,
        label: tq('functions.find'),
        placeholder: tq('words'),
        isDisabled: b.all !== '',
        onEnter: () => {
          const x = items.find((i) => i.what === 'function');
          if (x?.what === 'function') press(x.f.id, rowOf(x.f.id));
        },
      }}
    >
      <TrayList
        id="function"
        label={tq('functions')}
        pinned={[]}
        items={items}
        about={words}
        row={row}
        empty={<p className={cx(browse['state'])}>{tq('functions.none')}</p>}
        onKey={(x, key) => {
          if (x.what !== 'function') return false;
          if (key !== ' ' && !(key === 'Delete' && isOnNow(x.f.id))) return false;
          press(x.f.id, rowOf(x.f.id));
          return true;
        }}
      />
      {asked !== null && (
        <Ask
          key={asked.fn}
          b={b}
          fn={asked.fn}
          at={asked.at}
          onAdd={(...edits: readonly PromEdit[]) => {
            setAsked(null);
            b.press(...edits);
            p.onDone();
          }}
          onClose={() => {
            setAsked(null);
          }}
        />
      )}
    </Tray>
  );
}

/** Whether any of them has these words. */
export const hasFunction = (words: string): boolean =>
  functionGroups(ALL, words, null).some((g) => g.entries.length > 0);
