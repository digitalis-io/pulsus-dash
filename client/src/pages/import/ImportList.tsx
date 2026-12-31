/**
 * The files of the import dialog (#888 part B): what they add up to, and the list. The list is one tab stop:
 * arrows move, Space ticks, Enter goes to the report, Delete takes a file off.
 */
import { useEffect, useId, type JSX, type KeyboardEvent, type RefObject } from 'react';
import type { Verdict } from '../../import/report';
import { Checkbox } from '../../kit/Checkbox';
import { cx } from '../../kit/cx';
import { Icon } from '../../kit/Icon';
import { TONE, VerdictMark, VERDICTS } from './VerdictMark';
import type { RowView } from './importRun';
import styles from './ImportDialog.module.css';
import { count, ti } from './text';

type Counts = Readonly<Record<Verdict, number>>;

/** The verdicts as one bar, each as wide as its share. */
function Bar({ counts }: { counts: Counts }): JSX.Element {
  return (
    <span className={cx(styles['bars'])} aria-hidden="true">
      {VERDICTS.filter((v) => counts[v] > 0).map((v) => (
        <span
          key={v}
          className={TONE[v]}
          ref={(el) => {
            el?.style.setProperty('--share', String(counts[v]));
          }}
        />
      ))}
    </span>
  );
}

const jobOf = (r: RowView) => (r.job === null || typeof r.job === 'string' ? null : r.job);

export function Summary({ rows }: { rows: readonly RowView[] }): JSX.Element {
  const jobs = rows.flatMap((r) => (r.twin === null ? (jobOf(r) ?? []) : []));
  const sum = (v: Verdict): number => jobs.reduce((n, j) => n + j.report.verdicts[v], 0);
  const counts = {
    exact: sum('exact'),
    approximated: sum('approximated'),
    missing: sum('missing'),
  };
  const panels = counts.exact + counts.approximated + counts.missing;
  const reading = rows.filter((r) => r.job === null).length;
  return (
    <div className={cx(styles['summary'])}>
      <span role="status">
        {reading > 0
          ? reading === 1
            ? ti('reading')
            : ti('readingLeft', { n: reading })
          : `${count(jobs.length, 'boardsOne', 'boards')}, ${count(panels, 'panelsOne', 'panels')}`}
      </span>
      <Bar counts={counts} />
      <ul className={cx(styles['legend'])}>
        {VERDICTS.map((v) => (
          <li key={v}>
            <VerdictMark verdict={v} />
            {`${String(counts[v])} ${ti(v).toLowerCase()}`}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** The colour of what a row says: only of what is done, or can't be. */
function toneOf(r: RowView): string | undefined {
  const did = r.outcome?.result;
  if (did === 'created' || did === 'replaced') return TONE.exact;
  return did === 'failed' || typeof r.job === 'string' ? TONE.missing : undefined;
}

/** What a row says under its title. */
function status(r: RowView): string {
  if (r.job === null) return ti('reading');
  if (typeof r.job === 'string') return ti(r.job);
  if (r.twin !== null) return ti('twin', { file: r.twin });
  if (r.busy) return ti('importing');
  if (r.outcome !== null)
    return ti(`did.${r.outcome.result === 'skipped' ? 'left' : r.outcome.result}`);
  if (r.known.length > 0) return ti(r.known.every((k) => k.edited) ? 'knownEdited' : 'known');
  return count(r.job.report.panels.length, 'panelsOne', 'panels');
}

export function ImportList({
  ref: list,
  rows,
  current,
  busy,
  onCurrent,
  onTick,
  onTickAll,
  onRemove,
  onOpen,
  onEnter,
}: {
  ref: RefObject<HTMLDivElement | null>;
  rows: readonly RowView[];
  current: number | null;
  busy: boolean;
  onCurrent: (id: number) => void;
  onTick: (id: number, on: boolean) => void;
  onTickAll: (on: boolean) => void;
  onRemove: (id: number) => void;
  /** A press on a row; on a narrow window its report is a step of its own. */
  onOpen: () => void;
  onEnter: () => void;
}): JSX.Element {
  const id = useId();
  const at = rows.findIndex((r) => r.id === current);
  useEffect(() => {
    list.current?.children[at]?.scrollIntoView({ block: 'nearest' });
  }, [list, at]);
  const onKeyDown = (e: KeyboardEvent): void => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const r = rows[at];
    const to = (i: number): void => {
      const next = rows[Math.max(0, Math.min(rows.length - 1, i))];
      if (next !== undefined) onCurrent(next.id);
    };
    if (e.key === 'ArrowDown') to(at + 1);
    else if (e.key === 'ArrowUp') to(at - 1);
    else if (e.key === 'Home') to(0);
    else if (e.key === 'End') to(rows.length - 1);
    else if (r === undefined) return;
    else if (e.key === ' ') onTick(r.id, !r.ticked);
    else if (e.key === 'Enter') onEnter();
    else if (e.key === 'Delete' || e.key === 'Backspace') {
      if (busy) return;
      to(at === rows.length - 1 ? at - 1 : at + 1);
      onRemove(r.id);
    } else return;
    e.preventDefault();
  };
  const fresh = rows.filter((r) => r.importable && (r.known.length === 0 || r.ticked));
  return (
    <div className={cx(styles['side'])}>
      {fresh.length > 0 && (
        <div className={cx(styles['all'])}>
          <Checkbox
            isSelected={fresh.every((r) => r.ticked)}
            isDisabled={busy}
            onChange={onTickAll}
          >
            {ti('all')}
          </Checkbox>
        </div>
      )}
      <div
        ref={list}
        role="listbox"
        aria-label={ti('list')}
        aria-multiselectable="true"
        aria-activedescendant={at < 0 ? undefined : `${id}-${String(rows[at]?.id)}`}
        tabIndex={0}
        className={cx(styles['list'])}
        data-scroll-fade=""
        onKeyDown={onKeyDown}
      >
        {rows.map((r) => {
          const job = jobOf(r);
          const title = job === null ? r.file : r.title.trim() || job.spec.title;
          return (
            // The list has the focus and the keys (`aria-activedescendant`).
            // eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/interactive-supports-focus
            <div
              key={r.id}
              id={`${id}-${String(r.id)}`}
              role="option"
              aria-selected={r.id === current}
              aria-checked={r.importable ? r.ticked : undefined}
              data-outcome={r.outcome?.result ?? (typeof r.job === 'string' ? 'bad' : undefined)}
              data-busy={r.busy || r.job === null ? '' : undefined}
              className={cx(styles['row'], toneOf(r))}
              onClick={(e) => {
                onCurrent(r.id);
                if ((e.target as Element).closest('[data-tick]') !== null) onTick(r.id, !r.ticked);
                else onOpen();
              }}
            >
              <Tick row={r} />
              <span className={cx(styles['rowText'])}>
                <span className={cx(styles['rowTitle'])}>{title}</span>{' '}
                <span className={cx(styles['rowStatus'])}>{status(r)}</span>
              </span>
              {job !== null && <Bar counts={job.report.verdicts} />}
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** The box of a row that can be imported; else a sign of what became of it. */
function Tick({ row: r }: { row: RowView }): JSX.Element {
  const did = r.outcome?.result;
  if (did === 'created' || did === 'replaced')
    return (
      <span className={cx(styles['sign'])} data-sign="did">
        <Icon name="check" />
      </span>
    );
  if (!r.importable)
    return <span className={cx(styles['sign'])}>{r.job !== null && <Icon name="info" />}</span>;
  return (
    <span className={cx(styles['tick'])} data-tick="" data-on={r.ticked ? '' : undefined}>
      {r.ticked && <Icon name="check" />}
    </span>
  );
}
