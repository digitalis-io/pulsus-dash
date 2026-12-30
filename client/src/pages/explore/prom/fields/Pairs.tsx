/** The other metric of a sign with two sides, and how many series find a partner there (T07-037). */
import type { JSX } from 'react';
import type { Pairing } from '../../../../api/promBrowse';
import { isGrouped } from '../../../../editor/lang/promql/group';
import type { Binary, PromNode, Selector } from '../../../../editor/lang/promql/read';
import { childrenOf } from '../../../../editor/lang/promql/read';
import { onOf, pairingNeed, type PairingNeed } from '../../../../explore/prom/facts';
import { lentBy } from '../../../../explore/prom/lent';
import { usePairing } from '../../../../explore/prom/reads';
import type { Row } from '../../../../explore/prom/view';
import { count } from '../../../../i18n/messages.promPage';
import { ts } from '../../../../i18n/messages.promSteps';
import { cx } from '../../../../kit/cx';
import type { Browsing } from '../browsing';
import { LabelsChoice, Opens } from './fields';
import styles from './fields.module.css';

const firstIn = (n: PromNode): Selector | undefined =>
  n.kind === 'selector'
    ? n
    : childrenOf(n)
        .map(firstIn)
        .find((s) => s !== undefined);

/** How the two sides pair, in a few lines. */
export function PairWords(p: { readonly pairing: Pairing; readonly fn: string }): JSX.Element {
  const { pairing: x, fn } = p;
  const numbers = {
    n: count(x.paired),
    all: count(x.left),
    rest: count(x.left - x.paired),
    metric: x.metric,
  };
  const names = (l: readonly string[]) => ({ labels: l.join(', ') });
  return (
    <div className={cx(styles['words'])}>
      <p data-pairs="">
        {x.paired === 0
          ? ts('second.none.pair')
          : fn === 'unless'
            ? ts('second.unless', numbers)
            : fn === 'or'
              ? ts('second.or', numbers)
              : x.paired === x.left
                ? ts('second.whole', numbers)
                : ts('second.part', numbers)}
      </p>
      {x.on.length > 0 && <small>{ts('second.by', names(x.on))}</small>}
      {x.differ.length > 0 && <small>{ts('second.differ', names(x.differ))}</small>}
      {x.dropped.length > 0 && <small>{ts('second.dropped', names(x.dropped))}</small>}
    </div>
  );
}

export function Pairs({ b, row }: { readonly b: Browsing; readonly row: Row }): JSX.Element {
  const n = row.step.node as Binary;
  const isLeft = n.group?.many !== 'right';
  const [many, one] = isLeft ? [n.left, n.right] : [n.right, n.left];
  const [first, other] = [firstIn(many), firstIn(one)];
  const isJoin = row.fn === 'label_from';
  /** Lines that are added up are no series, so no number of series says how many pair. */
  const isPlain = !isGrouped(many) && (isJoin || !isGrouped(one));
  const need = pairingNeed(first, other);
  const on =
    need === null || first === undefined || other === undefined
      ? null
      : onOf(b.reading, first.index, other.index, b.labelsOf);
  const ask: PairingNeed | null = need === null || on === null || !isPlain ? null : { ...need, on };
  const { data } = usePairing(b.scope, ask);
  const metric = other?.metric ?? '';
  const lent = n.group?.labels?.names ?? [];
  const own = new Set(b.labelsOf(first?.metric ?? '') ?? []);
  return (
    <>
      {isJoin && (
        <>
          <LabelsChoice
            label={ts('name.labels', { fn: 'group_left', value: lent.join(', ') })}
            title={ts('lent.of', { metric })}
            text={<b>{lent.join(', ')}</b>}
            labels={data === undefined ? lent : lentBy(data, own).map((l) => l.label)}
            ticked={lent}
            how={null}
            onSet={(labels) => {
              if (labels.length > 0) b.press({ do: 'set', step: row.step.index, arg: { labels } });
            }}
          />
        </>
      )}
      <span className={cx(styles['other'])}>
        {isJoin && <small>{ts('from')}</small>}
        <span className={cx(styles['metric'])} data-tip={metric} data-tip-cut="">
          {metric}
        </span>
        {data !== undefined && (
          <Opens
            quiet
            label={ts('name.pairs', {
              value: ts('pairs', { n: count(data.paired), all: count(data.left) }),
            })}
            title={metric}
            text={
              <span data-partly={data.paired < data.left ? '' : undefined}>
                {ts('pairs', { n: count(data.paired), all: count(data.left) })}
              </span>
            }
          >
            {() => <PairWords pairing={data} fn={n.fn} />}
          </Opens>
        )}
      </span>
    </>
  );
}
