/**
 * The functions (T09 §4.9) by what they are for, each with its real name and in plain words; those of the query on top. One
 * that doesn't fit the metric's type is dim and says why.
 */
import { useMemo, type JSX, type ReactNode } from 'react';
import type { FnGroup, FnId } from '../../../editor/lang/promql/functions';
import { fitsKind } from '../../../editor/lang/promql/functions';
import { functionAt } from '../../../explore/prom/asked';
import { functionGroups, functionsOf, type FunctionEntry } from '../../../explore/prom/lists';
import { marked } from '../../../explore/prom/names';
import { usePhone } from '../../../explore/query/useNarrow';
import { promGroupMessages, tf } from '../../../i18n/messages.promFunctions';
import { count, tq, typeWords } from '../../../i18n/messages.promPage';
import { cx } from '../../../kit/cx';
import { Icon } from '../../../kit/Icon';
import browse from '../browse/browse.module.css';
import { Tray } from '../browse/Tray';
import { TrayList, type Tab, type TrayItem } from '../browse/TrayList';
import { Marked, TrayRow } from '../browse/TrayRow';
import type { Browsing } from './browsing';
import styles from './PromPage.module.css';

const ALL = functionsOf(tf);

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
  /** The functions of the query. */
  readonly steps: ReactNode;
  /** The server draws the rate of a bare counter. */
  readonly isServerRate: boolean;
}

export function FunctionsTray(p: FunctionsTrayProps): JSX.Element {
  const { b, own } = p;
  const h = usePhone() ? 38 : 28;
  const words = b.all === '' ? own : b.all;
  const [metric] = b.named;
  const kind = metric === undefined ? null : b.metrics.typeOf(metric);
  const on = useMemo(() => new Set(b.reading.steps.map(functionAt)), [b.reading]);
  const items = useMemo(() => {
    const type = kind === null ? '' : typeWords(kind).name.toLowerCase();
    return functionGroups(ALL, words, kind).flatMap(({ group, entries }): Item[] => [
      { key: ` ${group}`, height: h, still: true, what: 'heading', group },
      ...entries.map((f): Item => {
        const isFit = kind === null || f.fits === null || fitsKind(f.id, kind);
        const why = isFit ? null : tq(`functions.needs.${f.fits}`, { type });
        return { key: f.id, height: h, what: 'function', f, why };
      }),
    ]);
  }, [words, kind, h]);

  const row = (x: Item, tab: Tab): JSX.Element => {
    if (x.what === 'heading')
      return (
        <div role="gridcell" className={cx(browse['heading'])} data-fn-group={x.group}>
          {promGroupMessages[x.group]}
        </div>
      );
    const { f, why } = x;
    const isOn = on.has(f.id) || (f.id === 'rate' && p.isServerRate);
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
            p.onFunction(f.id);
          }}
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
          if (x?.what === 'function') p.onFunction(x.f.id);
        },
      }}
      above={p.steps}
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
          if (key !== ' ' && !(key === 'Delete' && on.has(x.f.id))) return false;
          p.onFunction(x.f.id);
          return true;
        }}
      />
    </Tray>
  );
}
