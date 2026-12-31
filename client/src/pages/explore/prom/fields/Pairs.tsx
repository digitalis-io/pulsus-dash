/** The other metric of a sign with two sides, and how many series find a partner there (T07-037). */
import { Fragment, type JSX } from 'react';
import type { Pairing } from '../../../../api/promBrowse';
import { isGrouped } from '../../../../editor/lang/promql/group';
import { uncounted, type Uncounted } from '../../../../editor/lang/promql/labels';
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
export function PairWords(p: {
  readonly pairing: Pairing;
  readonly fn: string;
  /** The lines aren't those series, so no number of them is said. */
  readonly without?: Uncounted | null;
}): JSX.Element {
  const { pairing: x, fn, without = null } = p;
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
        {without !== null
          ? without.why === 'several'
            ? ts('second.several')
            : ts('second.made', { label: without.label })
          : x.paired === 0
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
  const isCounted = [many, one].every((side) => uncounted(side, on ?? []) === null);
  const metric = other?.metric ?? '';
  const lent = n.group?.labels?.names ?? [];
  const own = new Set(b.labelsOf(first?.metric ?? '') ?? []);
  return (
    <>
      {isJoin && (
        <>
          <LabelsChoice
            title={ts('name.labels', { fn: 'group_left' })}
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
        <span className={cx(styles['metric'])}>
          {/* It goes on in the next line after a part of the name. */}
          {metric.split(/(?<=[_:])/).map((part, i) => (
            <Fragment key={i}>
              {i > 0 && <wbr />}
              {part}
            </Fragment>
          ))}
        </span>
        {data !== undefined && isCounted && (
          <Opens
            quiet
            title={ts('name.pairs')}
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
