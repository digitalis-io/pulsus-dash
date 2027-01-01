/** Labels that another metric can lend (T07-037, T09 §4.9): found by their name or that of the metric. */
import { useMemo, useState, type JSX } from 'react';
import type { Pairing, PromMatcher } from '../../../../api/promBrowse';
import type { PromEdit } from '../../../../editor/lang/promql/edit';
import { matchersOf } from '../../../../explore/prom/asked';
import { useFilled } from '../../../../explore/lists/useLooked';
import { lentBy, lentLabels, type Lent } from '../../../../explore/prom/lent';
import { findNames, wordsOf } from '../../../../explore/prom/names';
import { useAnyMetric, useLenders, usePairing } from '../../../../explore/prom/reads';
import { count, tq, whyNot } from '../../../../i18n/messages.promPage';
import { ts } from '../../../../i18n/messages.promSteps';
import { Button } from '../../../../kit/Button';
import { cx } from '../../../../kit/cx';
import { ListBox, ListBoxItem } from '../../../../kit/ListBox';
import { Waiting } from '../../browse/TrayRow';
import type { Browsing } from '../browsing';
import { Finder, focusIt } from './fields';
import styles from './fields.module.css';
import { PairWords } from './Pairs';

const SHOWN = 60;
/** Metrics whose own labels can be looked at, beside those offered. */
const METRICS = 8;

/** The press that brings a label over. */
export function lentEdit(l: Lent, filters: readonly PromMatcher[] = []): PromEdit {
  return {
    do: 'add',
    fn: 'label_from',
    arg: { labels: [l.label], ...(filters.length === 0 ? {} : { filters }) },
    join: l.from,
  };
}

/** `612 of 683`, when some have no partner. */
export const partOf = (p: Pairing): string | null =>
  p.paired === p.left ? null : ts('pairs', { n: count(p.paired), all: count(p.left) });

export function LentLabels(p: {
  readonly b: Browsing;
  readonly onAdd: (...edits: readonly PromEdit[]) => void;
}): JSX.Element {
  const { b, onAdd } = p;
  const [words, setWords] = useState('');
  const [metric, setMetric] = useState<string | null>(null);
  const { selectors } = b.reading;
  const [first] = selectors;
  const isOne = selectors.length === 1 && first?.metric != null;
  const ask = isOne ? { metric: first.metric, matchers: matchersOf(first) } : null;
  const lenders = useLenders(b.scope, ask);
  const own = useMemo(() => new Set(b.labels), [b.labels]);
  const offers = useMemo(() => lentLabels(lenders.data ?? [], own), [lenders.data, own]);
  const listed = useAnyMetric(
    b.scope,
    words,
    isOne && metric === null && wordsOf(words).length > 0,
  );
  // A histogram has no series by its bare name.
  const usable = useMemo(
    () =>
      listed.rows.filter(
        (m) => m.name !== first?.metric && m.parts.length === 0 && m.type !== 'histogram',
      ),
    [listed.rows, first?.metric],
  );
  useFilled({ ...listed, rows: usable }, METRICS);
  if (!isOne) return <p className={cx(styles['note'])}>{whyNot('oneSide')}</p>;
  if (metric !== null)
    return (
      <OfMetric
        b={b}
        metric={metric}
        own={own}
        onAdd={onAdd}
        onBack={() => {
          setMetric(null);
        }}
      />
    );
  const isFailed = listed.state === 'failed';
  const isLooking =
    wordsOf(words).length > 0 && !isFailed && (!listed.isAnswered || listed.hasMore);
  const found = findNames(
    offers.map((l) => ({ name: l.label, about: l.from.metric.replaceAll('_', ' '), l })),
    words,
  );
  const metrics = wordsOf(words).length === 0 ? [] : usable.slice(0, METRICS);
  const isEmpty = found.length + metrics.length === 0;
  return (
    <Finder label={ts('lent.find')} words={words} onWords={setWords}>
      <ListBox
        aria-label={ts('lent.title')}
        className={cx(styles['list'], styles['wide'])}
        renderEmptyState={() =>
          isLooking || (lenders.data === undefined && !lenders.isError) ? (
            <Waiting rows={4} />
          ) : (
            <p className={cx(styles['note'])}>
              {ts(
                lenders.isError || isFailed
                  ? 'second.failed'
                  : words === ''
                    ? 'lent.none'
                    : 'lent.nothing',
              )}
            </p>
          )
        }
        onAction={(id) => {
          const key = String(id);
          const offer = found.find((x) => `l ${x.name}` === key)?.l;
          if (offer !== undefined) onAdd(lentEdit(offer));
          else setMetric(key.slice(2));
        }}
      >
        {isEmpty
          ? []
          : [
              ...found
                .slice(0, SHOWN)
                .map(({ name, l }) => (
                  <ListBoxItem
                    key={`l ${name}`}
                    id={`l ${name}`}
                    textValue={ts('lent.row', { label: name, metric: l.from.metric })}
                    label={name}
                    tag={[l.from.metric, partOf(l.from)].filter((x) => x !== null).join(' · ')}
                  />
                )),
              ...metrics.map((m) => (
                <ListBoxItem
                  key={`m ${m.name}`}
                  id={`m ${m.name}`}
                  label={ts('lent.of', { metric: m.name })}
                />
              )),
            ]}
      </ListBox>
    </Finder>
  );
}

/** What one metric can lend, narrowed by the filters of the first where it would lend two values else. */
function OfMetric(p: {
  readonly b: Browsing;
  readonly metric: string;
  readonly own: ReadonlySet<string>;
  readonly onAdd: (...edits: readonly PromEdit[]) => void;
  readonly onBack: () => void;
}): JSX.Element {
  const { b, metric, own } = p;
  const [first] = b.reading.selectors;
  const matchers = matchersOf(first);
  const need = { metric: first?.metric ?? '', matchers };
  const whole = usePairing(b.scope, { ...need, with: { metric, matchers: [] } });
  const on = whole.data?.on ?? [];
  const narrow =
    (whole.data?.clash ?? []).length === 0 ? [] : matchers.filter((m) => on.includes(m.label));
  const narrowed = usePairing(
    b.scope,
    narrow.length === 0 ? null : { ...need, with: { metric, matchers: narrow }, on },
  );
  const reads = narrow.length === 0 ? [whole] : [whole, narrowed];
  const plain = whole.data === undefined ? [] : lentBy(whole.data, own);
  const known = new Set(plain.map((l) => l.label));
  const more =
    narrow.length === 0 || narrowed.data === undefined
      ? []
      : lentBy(narrowed.data, own).filter((l) => !known.has(l.label));
  const got = new Set([...known, ...more.map((l) => l.label)]);
  const clash = (whole.data?.clash ?? []).filter((l) => !got.has(l) && !own.has(l));
  const isWaiting = reads.some((x) => x.data === undefined && !x.isError);
  return (
    <div className={cx(styles['form'])}>
      <h4
        ref={focusIt}
        tabIndex={-1}
        className={cx(styles['title'], styles['metric'])}
        data-tip={metric}
        data-tip-cut=""
      >
        {ts('lent.of', { metric })}
      </h4>
      {isWaiting ? (
        <Waiting rows={4} />
      ) : reads.some((x) => x.isError) ? (
        <>
          <p className={cx(styles['note'])}>{ts('second.failed')}</p>
        </>
      ) : (
        <>
          {whole.data !== undefined && <PairWords pairing={whole.data} fn="*" />}
          {whole.data !== undefined && whole.data.paired > 0 && (
            <ListBox
              aria-label={ts('lent.of', { metric })}
              className={cx(styles['list'])}
              renderEmptyState={() => (
                <p className={cx(styles['note'])}>{ts('lent.no', { metric })}</p>
              )}
              onAction={(id) => {
                const l = [...plain, ...more].find((x) => x.label === id);
                if (l !== undefined) p.onAdd(lentEdit(l, known.has(l.label) ? [] : narrow));
              }}
            >
              {[...plain, ...more].map((l) => (
                <ListBoxItem key={l.label} id={l.label} label={l.label} />
              ))}
            </ListBox>
          )}
          <div className={cx(styles['words'])}>
            {more.length > 0 && (
              <small>
                {more.map((l) => l.label).join(', ')}:{' '}
                {ts('second.narrow', { metric, labels: narrow.map((m) => m.label).join(', ') })}
              </small>
            )}
            {clash.length > 0 && <small>{ts('lent.clash', { labels: clash.join(', ') })}</small>}
          </div>
        </>
      )}
      <div className={cx(styles['foot'])}>
        <Button variant="ghost" onPress={p.onBack}>
          {ts('second.back')}
        </Button>
        {reads.some((x) => x.isError) && (
          <Button
            onPress={() => {
              for (const x of reads) if (x.isError) void x.refetch();
            }}
          >
            {tq('retry')}
          </Button>
        )}
      </div>
    </div>
  );
}
