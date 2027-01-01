/** The traces that were found, the slowest first, each a link to its page (SRF-040). It says of how many they are. */
import { useMemo, useState, type JSX } from 'react';
import { Link } from 'react-router';
import type { TraceSummary } from '../../../api/traces';
import { formatMoment, formatTime } from '../../../i18n/format';
import { count, tf } from '../../../i18n/messages.tracesFind';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { contextSearchString } from '../../../state/contextSearch';
import { writeOne } from '../../../state/tracesParams';
import { useTimeContext } from '../../../state/useTimeContext';
import { StateEncoding } from '../../../theme/stateEncoding';
import { took } from '../../../traces/draw/took';
import { cssVar } from '../../../explore/query/cssVar';
import { startOf } from './bucketGrid';
import { Failed, Slow } from './Reading';
import { MOST, type Listed, type ReadState } from './useFind';
import { goRows } from './useRow';
import styles from './FindPage.module.css';

export interface TraceListProps {
  readonly tenant: string;
  readonly listed: Listed | null;
  readonly state: ReadState;
  readonly isSelected: boolean;
  /** They are of the most recent ones that a search gave, not of all. */
  readonly isSampled: boolean;
  /** Selects the slowest; null: they are here already. */
  readonly onSlowest: (() => void) | null;
}

function headWords(p: TraceListProps, n: number): string {
  if (p.isSampled && p.listed?.isCut === true)
    return tf('traces.sampled', { n: count(n), all: count(MOST) });
  if (p.listed?.isCut === true) return tf('traces.recent', { n: count(n) });
  return n === 1 ? tf('traces.all.one') : tf('traces.all', { n: count(n) });
}

export function TraceList(p: TraceListProps): JSX.Element {
  const { listed, state } = p;
  const rows = useMemo(
    () => [...(listed?.traces ?? [])].sort((a, b) => b.duration_ns - a.duration_ns),
    [listed],
  );
  const slowest = rows[0]?.duration_ns ?? 0;
  const [at, setAt] = useState<string | null>(null);
  const stop = rows.some((r) => r.trace_id === at) ? at : (rows[0]?.trace_id ?? null);
  return (
    <section
      className={cx(styles['card'], styles['traces'])}
      aria-label={tf(p.isSelected ? 'traces.title.sel' : 'traces.title')}
      data-old={state.isOld ? '' : undefined}
      data-traces=""
    >
      <header className={cx(styles['listHead'])}>
        <h2>{tf(p.isSelected ? 'traces.title.sel' : 'traces.title')}</h2>
        {listed !== null && rows.length > 0 && <span>{headWords(p, rows.length)}</span>}
        {p.onSlowest !== null && (
          <Button className={cx(styles['small'])} onPress={p.onSlowest}>
            {tf('traces.slowest')}
          </Button>
        )}
      </header>
      {state.error !== null && <Failed words={tf('traces.failed')} state={state} />}
      {listed === null ? (
        state.isReading && <Slow words={tf('traces.reading')} />
      ) : rows.length === 0 ? (
        <p className={cx(styles['reading'])}>
          {tf(p.isSelected ? 'traces.none.sel' : 'traces.none')}
        </p>
      ) : (
        // The keys are those of its links.
        // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
        <ul
          className={cx(styles['rows'])}
          data-scroll-fade=""
          onKeyDown={goRows}
          onFocus={(e) => {
            setAt(e.target.dataset['row'] ?? null);
          }}
        >
          {rows.map((t) => (
            <li key={t.trace_id}>
              <Row
                tenant={p.tenant}
                trace={t}
                share={slowest === 0 ? 0 : t.duration_ns / slowest}
                tab={t.trace_id === stop ? 0 : -1}
              />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function Row(p: {
  readonly tenant: string;
  readonly trace: TraceSummary;
  /** Of the longest one. */
  readonly share: number;
  readonly tab: 0 | -1;
}): JSX.Element {
  const { trace: t } = p;
  const { search, anchorMs, timeZone } = useTimeContext();
  const at = startOf(t);
  const today = formatMoment(at, anchorMs, timeZone);
  const day = today.length > 5 ? today.slice(0, -5) : '';
  const time = formatTime(at, timeZone);
  const name = t.name ?? tf('traces.noName');
  const ns = took(t.duration_ns);
  const keys = writeOne([], { split: null, step: null, view: null, at });
  return (
    <Link
      to={`/t/${p.tenant}/query/traceql/trace/${t.trace_id}${contextSearchString(search, keys)}`}
      className={cx(styles['trace'])}
      data-row={t.trace_id}
      tabIndex={p.tab}
      aria-label={[
        tf('traces.open', { name, ns, time: `${day}${time}` }),
        ...(t.matched > 1 ? [tf('traces.steps', { n: count(t.matched) })] : []),
        ...(t.failed === true ? [tf('traces.didFail')] : []),
      ].join(', ')}
    >
      <span className={cx(styles['when'])}>
        {day !== '' && <small>{day}</small>}
        {time}
      </span>
      <b>{ns}</b>
      <span className={cx(styles['traceName'])}>{name}</span>
      <span className={cx(styles['long'])} aria-hidden="true">
        <i
          ref={cssVar('--share', String(p.share))}
          data-failed={t.failed === true ? '' : undefined}
        />
      </span>
      <span className={cx(styles['found'])}>
        {t.matched > 1 && tf('traces.steps', { n: count(t.matched) })}
      </span>
      <span
        className={cx(
          styles['state'],
          t.failed === true && cx(styles['bad'], StateEncoding.failing.className),
        )}
      >
        {t.failed === true && tf('traces.didFail')}
      </span>
    </Link>
  );
}
