/**
 * The other metric of two (T09 §4.9). It is chosen by its name; what it is filtered by and how many series find a partner
 * there shows before the press, unless there is nothing to say: then it is written at once.
 */
import { useEffect, useMemo, useRef, useState, type JSX } from 'react';
import type { PromMatcher } from '../../../../api/promBrowse';
import type { PromEdit } from '../../../../editor/lang/promql/edit';
import { functionOf, type FnId } from '../../../../editor/lang/promql/functions';
import { uncounted } from '../../../../editor/lang/promql/labels';
import { conditionWords } from '../../../../explore/prom/words';
import { listOf } from '../../../../editor/lang/strings';
import { useFilled } from '../../../../explore/lists/useLooked';
import { findNames } from '../../../../explore/prom/names';
import {
  EVERY_METRIC,
  useAnyMetric,
  useFacets,
  useFamily,
  usePairing,
} from '../../../../explore/prom/reads';
import { argOf, filtersFor, groupedBy, pairAsk, seconds } from '../../../../explore/prom/second';
import { matchersOf } from '../../../../explore/prom/asked';
import { tf } from '../../../../i18n/messages.promFunctions';
import { count, tq, whyNot } from '../../../../i18n/messages.promPage';
import { ts } from '../../../../i18n/messages.promSteps';
import { Button } from '../../../../kit/Button';
import { Checkbox } from '../../../../kit/Checkbox';
import { cx } from '../../../../kit/cx';
import { ListBox, ListBoxItem } from '../../../../kit/ListBox';
import { Waiting } from '../../browse/TrayRow';
import type { Browsing } from '../browsing';
import { Finder, focusIt } from './fields';
import styles from './fields.module.css';
import { PairWords } from './Pairs';

const SHOWN = 50;
/** Signs that keep lines without a partner. */
const KEEPS: ReadonlySet<FnId> = new Set(['or', 'unless']);

interface Chosen {
  readonly metric: string;
  /** Filters to leave out at first. */
  readonly without: string | null;
}

export interface SecondMetricProps {
  readonly b: Browsing;
  readonly fn: FnId;
  readonly onAdd: (...edits: readonly PromEdit[]) => void;
}

const wordsOf = (m: PromMatcher): string =>
  `${m.label} ${conditionWords({
    op: m.op,
    value: m.value,
    values: m.op.endsWith('~') ? listOf(m.value) : [m.value],
  })}`;

export function SecondMetric(p: SecondMetricProps): JSX.Element {
  const { b } = p;
  const [words, setWords] = useState('');
  const [chosen, setChosen] = useState<Chosen | null>(null);
  const [first] = b.reading.selectors;
  const mine = first?.metric ?? '';
  const name = b.metrics.listed(mine)?.name ?? mine;
  const listed = useAnyMetric(b.scope, words, chosen === null);
  useFilled(listed, SHOWN);
  const isRead = listed.isAnswered && !listed.hasMore;
  const kin = useFamily(b.scope, EVERY_METRIC, listed.base.isAnswered ? name : null);
  const all = useMemo(() => seconds(listed.rows, kin, mine), [listed.rows, kin, mine]);
  if (chosen !== null)
    return (
      <Details
        key={chosen.metric}
        {...p}
        chosen={chosen}
        onBack={() => {
          setChosen(null);
        }}
      />
    );
  const found = findNames(all, words);
  // The metric itself without one of its filters: what share of all this is.
  const without = words === '' ? [...new Set(matchersOf(first).map((m) => m.label))] : [];
  return (
    <>
      <h4 className={cx(styles['title'])}>{tf(p.fn).words}</h4>
      <Finder label={ts('second.find')} words={words} onWords={setWords}>
        <ListBox
          aria-label={ts('second.find')}
          className={cx(styles['list'], styles['wide'])}
          renderEmptyState={() =>
            isRead || listed.state === 'failed' ? (
              <p className={cx(styles['note'])}>
                {listed.state === 'failed'
                  ? tq('metrics.failed')
                  : listed.isHere
                    ? ts('second.none')
                    : null}
              </p>
            ) : (
              <Waiting rows={4} />
            )
          }
          onAction={(id) => {
            const [metric = '', label] = String(id).split('\n');
            setChosen({ metric, without: label ?? null });
          }}
        >
          {[
            ...without.map((label) => (
              <ListBoxItem
                key={` ${label}`}
                id={`${mine}\n${label}`}
                textValue={`${mine} ${label}`}
                label={mine}
                tag={ts('second.same', { label })}
              />
            )),
            ...found
              .slice(0, SHOWN)
              .map((m) => (
                <ListBoxItem
                  key={m.name}
                  id={m.name}
                  label={m.name}
                  {...(m.series === null ? {} : { tag: count(m.series) })}
                />
              )),
          ]}
        </ListBox>
      </Finder>
      {(found.length > SHOWN || (listed.isAnswered && !listed.isHere)) && (
        <p className={cx(styles['note'])}>{ts('second.more')}</p>
      )}
    </>
  );
}

function Details(
  p: SecondMetricProps & { readonly chosen: Chosen; readonly onBack: () => void },
): JSX.Element {
  const { b, fn, chosen, onAdd } = p;
  const { metric } = chosen;
  const r = b.reading;
  const [read] = useFacets(b.scope, [{ metric, matchers: [] }]);
  const labels = read?.data?.labels.map((l) => l.name);
  const [off, setOff] = useState<readonly string[]>(
    chosen.without === null ? [] : [chosen.without],
  );
  const could = labels === undefined ? [] : filtersFor(r, labels);
  const filters = could.filter((m) => !off.includes(m.label));
  const ask = labels === undefined ? null : pairAsk(r, { metric, filters }, labels);
  const pairing = usePairing(b.scope, ask);
  const join = pairing.data;
  // The numbers are those of the first metric's series.
  const without = join === undefined || r.root === null ? null : uncounted(r.root, join.on);
  const isKnown = labels !== undefined && (ask === null || join !== undefined);
  const isSet = functionOf(fn).name === 'and' || KEEPS.has(fn);
  // Several series on both sides: only sums of them can be put beside each other.
  const isMany = join?.many === 'both' && !isSet && groupedBy(r) === null;
  const edit: PromEdit = {
    do: 'add',
    fn,
    arg: argOf(r, { metric, filters }, isMany),
    ...(join === undefined ? {} : { join }),
  };
  const tried = isKnown ? b.may(`add ${JSON.stringify(edit)}`, edit) : null;
  const no = tried?.ok === false ? tried.reason : null;
  const isPlain =
    isKnown &&
    could.length === 0 &&
    no === null &&
    !isMany &&
    without === null &&
    (join === undefined ||
      (join.paired === join.left && join.dropped.length === 0 && !KEEPS.has(fn)));

  // Nothing to say or to choose: it is written.
  const written = useRef(false);
  useEffect(() => {
    if (!isPlain || written.current) return;
    written.current = true;
    onAdd(edit);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, as soon as it is known
  }, [isPlain]);

  const isFailed = read?.isError === true || pairing.isError;
  return (
    <div className={cx(styles['form'])}>
      <h4
        ref={focusIt}
        tabIndex={-1}
        className={cx(styles['title'], styles['metric'])}
        data-tip={metric}
        data-tip-cut=""
      >
        {metric}
      </h4>
      {could.length > 0 && (
        <fieldset className={cx(styles['ticks'])}>
          <legend>{ts('second.filters')}</legend>
          {could.map((m) => (
            <Checkbox
              key={`${m.label}${m.op}${m.value}`}
              isSelected={!off.includes(m.label)}
              onChange={(on) => {
                setOff((o) => (on ? o.filter((l) => l !== m.label) : [...o, m.label]));
              }}
            >
              {wordsOf(m)}
            </Checkbox>
          ))}
        </fieldset>
      )}
      <div role="status" className={cx(styles['words'])}>
        {isFailed ? (
          <p>{ts('second.failed')}</p>
        ) : !isKnown ? (
          <p>{ts('second.reading')}</p>
        ) : (
          <>
            {join !== undefined && groupedBy(r) === null && (
              <PairWords pairing={join} fn={functionOf(fn).name} without={without} />
            )}
            {isMany && no === null && <p>{ts('second.many', { labels: join.on.join(', ') })}</p>}
            {no !== null && (join?.paired !== 0 || without !== null) && <p>{whyNot(no)}</p>}
          </>
        )}
      </div>
      <div className={cx(styles['foot'])}>
        <Button variant="ghost" onPress={p.onBack}>
          {ts('second.back')}
        </Button>
        {isFailed ? (
          <Button
            onPress={() => {
              if (read?.isError === true) void read.refetch();
              if (pairing.isError) void pairing.refetch();
            }}
          >
            {tq('retry')}
          </Button>
        ) : (
          <Button
            variant="primary"
            isDisabled={!isKnown || no !== null}
            onPress={() => {
              onAdd(edit);
            }}
          >
            {ts(isMany ? 'second.addUp' : 'second.add')}
          </Button>
        )}
      </div>
    </div>
  );
}
