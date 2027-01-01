/** The traces that were found, the slowest first, each a link to its page (SRF-040). It says of how many they are. */
import { useMemo, useState, type JSX } from 'react';
import { Link } from 'react-router';
import type { TraceSummary } from '../../../api/traces';
import { formatMoment, formatTime } from '../../../i18n/format';
import { count, tf } from '../../../i18n/messages.tracesFind';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { Section } from '../../../kit/Section';
import { HUES } from '../../explore/browse/hues';
import row from '../../../kit/row.module.css';
import { contextSearchString } from '../../../state/contextSearch';
import { writeOne } from '../../../state/tracesParams';
import { useTimeContext } from '../../../state/useTimeContext';
import { StateEncoding } from '../../../theme/stateEncoding';
import { took } from '../../../traces/draw/took';
import { cssVar } from '../../../explore/query/cssVar';
import browse from '../../explore/browse/browse.module.css';
import { startOf } from './bucketGrid';
import { Failed, Slow } from './Reading';
import { notesWords } from './said';
import type { Slowest } from './slowest';
import type { Listed, ReadState } from './useFind';
import { goRows } from './useRow';
import styles from './FindPage.module.css';

export interface TraceListProps {
  readonly tenant: string;
  readonly listed: Listed | null;
  readonly state: ReadState;
  readonly isSelected: boolean;
  /** Finds the slowest and selects them; null: they are here already, or nobody can tell. */
  readonly slowest: Slowest | null;
}

/** So many times as long as requests of its name usually take here is far slower, when there are enough of them to say. */
const SLOWER = 3;
const ENOUGH = 5;

/** By the one in the middle of those with the same name; `rows` are in the order of their durations. */
function farSlower(rows: readonly TraceSummary[]): (t: TraceSummary) => boolean {
  const of = new Map<string | null, number[]>();
  for (const t of rows) of.set(t.name, [...(of.get(t.name) ?? []), t.duration_ns]);
  const least = new Map(
    [...of].map(([name, all]) => [
      name,
      all.length < ENOUGH ? Infinity : SLOWER * (all[Math.floor(all.length / 2)] ?? Infinity),
    ]),
  );
  return (t) => t.duration_ns >= (least.get(t.name) ?? Infinity);
}

function headWords({ isCut, among }: Listed, n: number): string {
  if (isCut && among !== null) return tf('traces.sampled', { n: count(n), all: count(among) });
  if (isCut) return tf('traces.recent', { n: count(n) });
  return n === 1 ? tf('traces.all.one') : tf('traces.all', { n: count(n) });
}

export function TraceList(p: TraceListProps): JSX.Element {
  const { listed, state, slowest } = p;
  const sought = slowest?.is ?? 'idle';
  const rows = useMemo(
    () => [...(listed?.traces ?? [])].sort((a, b) => b.duration_ns - a.duration_ns),
    [listed],
  );
  const longest = rows[0]?.duration_ns ?? 0;
  const isSlow = useMemo(() => farSlower(rows), [rows]);
  const [at, setAt] = useState<string | null>(null);
  const stop = rows.some((r) => r.trace_id === at) ? at : (rows[0]?.trace_id ?? null);
  return (
    <Section
      hue={HUES.result}
      isFilled
      isPadded
      title={tf(p.isSelected ? 'traces.title.sel' : 'traces.title')}
      count={listed !== null && rows.length > 0 && headWords(listed, rows.length)}
      aria-label={tf(p.isSelected ? 'traces.title.sel' : 'traces.title')}
      data-old={state.isOld ? '' : undefined}
      data-traces=""
      actions={
        slowest !== null && (
          <Button variant="ghost" isDisabled={sought === 'reading'} onPress={slowest.find}>
            {tf(sought === 'reading' ? 'traces.slowest.reading' : 'traces.slowest')}
          </Button>
        )
      }
    >
      <div className={cx(styles['filling'])}>
        {(sought === 'equal' || sought === 'stopped') && (
          <p role="alert" className={cx(styles['reading'])}>
            {tf(`traces.slowest.${sought}`)}
          </p>
        )}
        {typeof sought === 'object' && slowest !== null && (
          <Failed
            words={tf('traces.slowest.failed')}
            state={{ error: sought.error, retry: slowest.find }}
          />
        )}
        {listed !== null && listed.notes.length > 0 && listed.among === null && (
          <p className={cx(styles['reading'])}>{notesWords('', false, listed.notes)}</p>
        )}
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
                  isSlow={isSlow(t)}
                  share={longest === 0 ? 0 : t.duration_ns / longest}
                  tab={t.trace_id === stop ? 0 : -1}
                />
              </li>
            ))}
          </ul>
        )}
      </div>
    </Section>
  );
}

function Row(p: {
  readonly tenant: string;
  readonly trace: TraceSummary;
  /** Of the longest one. */
  readonly share: number;
  /** Against the others of the list. */
  readonly isSlow: boolean;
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
      className={cx(
        browse['row'],
        styles['trace'],
        t.failed === true && row['lit'],
        t.failed === true
          ? StateEncoding.failing.className
          : p.isSlow && StateEncoding.degraded.className,
      )}
      data-failed={t.failed === true ? '' : undefined}
      data-slow={p.isSlow ? '' : undefined}
      data-row={t.trace_id}
      tabIndex={p.tab}
    >
      <span className={cx(styles['when'])}>
        {day !== '' && <small>{day}</small>}
        {time}
      </span>
      <b>{ns}</b>
      <span className={cx(styles['traceName'])}>{name}</span>
      <span className={cx(styles['long'])} aria-hidden="true">
        <i ref={cssVar('--share', String(p.share))} />
      </span>
      <span className={cx(styles['found'])}>
        {t.matched > 1 && tf('traces.steps', { n: count(t.matched) })}
      </span>
      <span className={cx(styles['state'], t.failed === true && styles['bad'])}>
        {t.failed === true && tf('traces.didFail')}
      </span>
    </Link>
  );
}
