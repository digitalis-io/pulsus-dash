/**
 * The patterns list (T26-045 to T26-050; #376 §4.3, §4.4): the lazy chunk of Show › Patterns,
 * laid over the log list's body while the lists of lines stay mounted under it. A 24 px summary
 * line, then a named region (a tab stop) holding a list virtualised by `@tanstack/react-virtual`
 * over exact 24 px rows: the NEW badge (the word, with the hidden "absent from the baseline"), the
 * count in tabular figures, the 60-bin sparkline (an inline SVG, aria-hidden) and the template in
 * the monospace face with each `<_>` muted, as text nodes (T18-013). The list keeps its active
 * pattern (the row last focused) as a roving tab stop: after a sort or a new answer it is the one row
 * with tabindex 0 and is scrolled into view, without taking focus from the control that changed it,
 * so Tab back into the list lands on it (the first row when the pattern is gone). Before any row was
 * active, and while the active row is out of the viewport, the region is the tab stop and Enter on it
 * focuses the first visible row; ↑ and ↓ move by one row. A patterns answer is announced politely once (T08-018). Rows and the list's
 * height are placed through CSSOM (T08-023).
 */
import { useVirtualizer, type VirtualItem } from '@tanstack/react-virtual';
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import type { PatternBaseline, PatternRow, PatternsResult } from '../api/types';
import { t } from '../i18n/t';
import { Button } from '../kit/Button';
import { cx } from '../kit/cx';
import { size } from '../styles/tokens';
import { useListAnnouncer } from '../widgets/lists/announce';
import type { PatternsState } from './patternCache';
import type { PatternSort } from './patternMode';
import { linesSuffix, newCount, rowText, sortPatterns, sparkPath, summaryText } from './patterns';
import styles from './PatternList.module.css';

export interface PatternListProps {
  readonly state: PatternsState;
  readonly baseline: PatternBaseline;
  readonly sort: PatternSort;
  readonly onRetry: () => void;
  /** A user's switch to Patterns: the list fades in (full motion only). */
  readonly fade: boolean;
}

type ListResult = Extract<PatternsResult, { kind: 'patterns' }>;

const ROW_PX = size['log-row'];
const OVERSCAN = 10;
const COUNT = new Intl.NumberFormat('en-GB');
const NO_ROWS: readonly PatternRow[] = Object.freeze([]);
/** The sparkline box (T26-046): 96 × 16 px; an all-0 row's hairline base at y 15.5. */
const SPARK_W = size['log-row'] * 4;
const SPARK_H = size['log-tag'];
const BASE_Y = SPARK_H - 0.5;

/** The template as text nodes, each `<_>` a muted mark (T26-045). */
function Template({ text }: { text: string }): JSX.Element {
  const parts = text.split('<_>');
  return (
    <span className={cx(styles['template'])}>
      {parts.map((part, i) => (
        <span key={i}>
          {i > 0 && (
            <span className={cx(styles['mark'])} data-pattern-mark="">
              {'<_>'}
            </span>
          )}
          {part}
        </span>
      ))}
    </span>
  );
}

function Spark({ bins }: { bins: readonly number[] }): JSX.Element {
  const path = useMemo(() => sparkPath(bins), [bins]);
  return (
    <svg
      className={cx(styles['spark'])}
      width={SPARK_W}
      height={SPARK_H}
      viewBox={`0 0 ${String(SPARK_W)} ${String(SPARK_H)}`}
      aria-hidden="true"
      focusable="false"
    >
      {path === null ? (
        <line
          className={cx(styles['sparkBase'])}
          x1={0}
          x2={SPARK_W}
          y1={BASE_Y}
          y2={BASE_Y}
          data-spark-line=""
        />
      ) : (
        <>
          <path className={cx(styles['sparkArea'])} d={path.area} />
          <path className={cx(styles['sparkLine'])} d={path.line} data-spark-line="" />
        </>
      )}
    </svg>
  );
}

export default function PatternList(p: PatternListProps): JSX.Element {
  const { state, baseline, sort, onRetry, fade } = p;
  const result = state.phase === 'ready' ? state.result : null;
  const list: ListResult | null = result?.kind === 'patterns' ? result : null;
  const rows = useMemo(
    () => (list === null ? NO_ROWS : sortPatterns(list.patterns, sort)),
    [list, sort],
  );
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  /** The active pattern: the row last focused, kept across a sort or a new answer (T26-048,
   *  T26-050), wherever focus is now. */
  const [active, setActive] = useState<string | null>(null);
  /** The roving tab target: the active pattern, or the first row when it is gone. */
  const target =
    active === null
      ? null
      : rows.some((r) => r.template === active)
        ? active
        : (rows[0]?.template ?? null);
  const targetIndex = target === null ? -1 : rows.findIndex((r) => r.template === target);
  /** A row to focus once it is mounted (after ↑ or ↓ scrolled to it). */
  const pendingFocus = useRef<string | null>(null);
  const { text: live, announce } = useListAnnouncer();

  // eslint-disable-next-line react-hooks/incompatible-library -- the build has no React Compiler; nothing memoises the virtualiser's functions
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollerRef.current,
    estimateSize: () => ROW_PX,
    getItemKey: (i) => rows[i]?.template ?? i,
    overscan: OVERSCAN,
  });
  const items: VirtualItem[] = virtualizer.getVirtualItems();
  const totalPx = virtualizer.getTotalSize();
  // The region is the tab stop unless the target row is in the viewport to take Tab itself: a
  // mounted row may be an overscan row off-screen, so its laid-out box (the same as its rect in the
  // scroller) is read against the viewport, which the virtualiser re-renders on every scroll.
  const targetItem = targetIndex >= 0 ? items.find((it) => it.index === targetIndex) : undefined;
  const viewTop = virtualizer.scrollOffset ?? 0;
  const viewBottom = viewTop + (virtualizer.scrollRect?.height ?? 0);
  const targetInView =
    targetItem !== undefined && targetItem.end > viewTop && targetItem.start < viewBottom;

  // Rows and the list's height through CSSOM (T08-023).
  useLayoutEffect(() => {
    const el = listRef.current;
    if (el === null) return;
    el.style.height = `${String(totalPx)}px`;
    const byIndex = new Map(items.map((it) => [it.index, it]));
    for (const row of el.children) {
      if (!(row instanceof HTMLElement)) continue;
      const it = byIndex.get(Number(row.dataset['index']));
      if (it !== undefined) row.style.transform = `translateY(${String(it.start)}px)`;
    }
  });

  const rowEl = (template: string): HTMLElement | null => {
    for (const el of listRef.current?.querySelectorAll<HTMLElement>('[data-pattern-row]') ?? []) {
      if (el.title === template) return el;
    }
    return null;
  };

  /** Row `i` into view and focused; when it is not mounted yet, once it is. */
  const focusIndex = (i: number): void => {
    const row = rows[i];
    if (row === undefined) return;
    virtualizer.scrollToIndex(i, { align: 'auto' });
    const el = rowEl(row.template);
    if (el !== null) el.focus();
    else pendingFocus.current = row.template;
  };

  // A sort or a new answer keeps the tab target in view; focus stays where it is (the Sort or
  // Baseline select that changed it).
  const orderSeen = useRef({ sort, rows });
  useLayoutEffect(() => {
    const seen = orderSeen.current;
    if (seen.sort === sort && seen.rows === rows) return;
    orderSeen.current = { sort, rows };
    if (targetIndex >= 0) virtualizer.scrollToIndex(targetIndex, { align: 'auto' });
  });

  // A row scrolled to for focus: focused once mounted.
  useLayoutEffect(() => {
    const f = pendingFocus.current;
    if (f === null) return;
    const el = rowEl(f);
    if (el === null) return;
    pendingFocus.current = null;
    el.focus();
  });

  // One polite announcement per answer (T26-049, T08-018).
  useEffect(() => {
    if (list === null) return;
    const n = list.patterns.length;
    const k = COUNT.format(newCount(list));
    announce(
      n === 1
        ? t('logs.patterns.announce.one', { k })
        : t('logs.patterns.announce', { n: COUNT.format(n), k }),
    );
  }, [list, announce]);

  const onRegionKey = (e: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (e.key !== 'Enter' || e.target !== e.currentTarget) return;
    const top = e.currentTarget.getBoundingClientRect().top;
    const mounted = [
      ...(listRef.current?.querySelectorAll<HTMLElement>('[data-pattern-row]') ?? []),
    ].sort((a, b) => Number(a.dataset['index']) - Number(b.dataset['index']));
    const first = mounted.find((el) => el.getBoundingClientRect().bottom > top) ?? mounted[0];
    if (first === undefined) return;
    e.preventDefault();
    first.focus();
  };

  const onRowKey = (e: ReactKeyboardEvent<HTMLDivElement>, i: number): void => {
    if (e.target !== e.currentTarget || (e.key !== 'ArrowDown' && e.key !== 'ArrowUp')) return;
    e.preventDefault();
    const next = Math.min(Math.max(i + (e.key === 'ArrowDown' ? 1 : -1), 0), rows.length - 1);
    if (next !== i) focusIndex(next);
  };

  // An empty baseline shows no badge (T26-049): every status is `seen` then.
  const badges = list !== null && !list.baselineEmpty;
  const summary =
    state.phase === 'idle' || state.phase === 'loading'
      ? t('logs.patterns.loading')
      : list === null
        ? null
        : summaryText(list, baseline);

  let body: JSX.Element;
  if (state.phase === 'error') {
    body = (
      <div className={cx(styles['message'])} role="alert">
        <span>{t('logs.patterns.failed')}</span>
        <Button onPress={onRetry}>{t('logs.patterns.retry')}</Button>
      </div>
    );
  } else if (result?.kind === 'pipeline') {
    // The loaded source is #377's: an interim note.
    body = <p className={cx(styles['message'])}>{t('logs.patterns.pipeline')}</p>;
  } else {
    const busy = state.phase === 'idle' || state.phase === 'loading';
    body = (
      // A scrollable region is a tab stop (as the log list); Enter focuses its first visible row.
      // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
      <div
        ref={scrollerRef}
        className={cx(styles['scroller'])}
        data-log-scroller="patterns"
        role="region"
        aria-label={t('logs.patterns.region')}
        tabIndex={targetInView ? -1 : 0}
        onKeyDown={onRegionKey}
      >
        <div
          ref={listRef}
          className={cx(styles['list'])}
          role="list"
          aria-label={t('logs.patterns.region')}
          aria-busy={busy ? 'true' : undefined}
        >
          {items.map((it) => {
            const r = rows[it.index];
            if (r === undefined) return null;
            const isNew = badges && r.status === 'new';
            const sr = linesSuffix(r.total);
            return (
              // Focusable for ↑ and ↓; no press action in L3 (T26-050).
              // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
              <div
                key={r.template}
                data-index={it.index}
                data-pattern-row=""
                className={cx(styles['row'])}
                role="listitem"
                aria-label={rowText(isNew ? r : { ...r, status: 'seen' })}
                aria-posinset={it.index + 1}
                aria-setsize={rows.length}
                title={r.template}
                tabIndex={r.template === target ? 0 : -1}
                onKeyDown={(e) => {
                  onRowKey(e, it.index);
                }}
                onFocus={() => {
                  setActive(r.template);
                }}
              >
                <span className={cx(styles['badgeSlot'])}>
                  {isNew && (
                    <span className={cx(styles['badge'])} data-pattern-new="">
                      {t('logs.patterns.new')}
                      <span className={cx(styles['srOnly'])}>
                        {`${t('logs.patterns.new.hidden')} `}
                      </span>
                    </span>
                  )}
                </span>
                <span className={cx(styles['count'])}>
                  {COUNT.format(r.total)}
                  <span className={cx(styles['srOnly'])}>{`${sr} `}</span>
                </span>
                <Spark bins={r.bins} />
                <Template text={r.template} />
              </div>
            );
          })}
        </div>
      </div>
    );
  }

  return (
    <div className={cx(styles['root'])} data-log-patterns="" data-fade={fade ? '' : undefined}>
      {summary !== null && (
        <p className={cx(styles['summary'])} data-pattern-summary="">
          {summary}
        </p>
      )}
      {body}
      <span className={cx(styles['srOnly'])} aria-live="polite" data-log-patterns-live="">
        {live}
      </span>
    </div>
  );
}
