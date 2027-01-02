/**
 * What the log list and the filtered list share (#288): a row's selection match (T25-006), its
 * Inspector target (T25-005), its content (the level tag, the timestamp and the line), and the
 * tail and head sentinels.
 */
import { memo, useContext, useEffect, useReducer, useRef, type JSX, type ReactNode } from 'react';
import { LOG_LEVELS } from '../data/logFrame';
import { formatLogTime } from '../i18n/format';
import { t } from '../i18n/t';
import type { InspectorTarget, Selection } from '../inspector/types';
import { Button } from '../kit/Button';
import { cx } from '../kit/cx';
import { shortLogTime } from './compactRow';
import type { LogRow } from './logBuffer';
import { linePartsOf, LinePartsContext, LineRoomContext, TimeRoomContext } from './lineParts';
import { LEVEL_GLYPH, LEVEL_NAME } from './levels';
import type { LogPager, LogPagerState } from './logPager';
import { hasOwnTime } from './ownTime';
import { PRETTY_MAX_LINES } from './structured';
import styles from './LogStream.module.css';

/**
 * A row against the page selection (T25-006): `match` when its stream is among the keys (if any)
 * and its time in [fromMs, toMs) (if an interval is given); `mute` when it does not match and the
 * selection is relevant here (a key among the loaded streams, or an interval with no keys).
 */
export function logRowMatch(
  row: Pick<LogRow, 'tsNs' | 'stream'>,
  sel: Selection | null,
  loaded: (key: string) => boolean,
): { match: boolean; mute: boolean } {
  if (sel === null || (sel.keys.length === 0 && sel.fromMs === null)) {
    return { match: false, mute: false };
  }
  const ms = Number(row.tsNs / 1_000_000n);
  const inKeys = sel.keys.length === 0 || sel.keys.includes(row.stream.key);
  const inTime =
    sel.fromMs === null || (ms >= sel.fromMs && ms < (sel.toMs ?? Number.POSITIVE_INFINITY));
  const match = inKeys && inTime;
  const relevant = sel.keys.length === 0 ? sel.fromMs !== null : sel.keys.some(loaded);
  return { match: match && relevant, mute: !match && relevant };
}

/** A row's Inspector target (T25 §4.2). */
export function logTarget(row: LogRow): InspectorTarget {
  return {
    type: 'logLine',
    streamKey: row.stream.key,
    labels: row.stream.labels,
    tsNs: row.tsNs,
    level: LOG_LEVELS[row.level] ?? 'unknown',
    line: row.line,
    metadata: row.metadata,
    parsed: row.parsed,
  };
}

/** Where a key moves the focus from a row: `j` and ↓ to the next, `k` and ↑ to the one before; 0 for any other. */
export function rowStep(
  e: Readonly<{ key: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean }>,
): 1 | -1 | 0 {
  if (e.key === 'ArrowDown') return 1;
  if (e.key === 'ArrowUp') return -1;
  if (e.ctrlKey || e.metaKey || e.altKey) return 0;
  return e.key === 'j' ? 1 : e.key === 'k' ? -1 : 0;
}

/** A text selection anchored in `el` (a click that ends one is not an inspect). */
export function selectingIn(el: HTMLElement): boolean {
  const s = globalThis.getSelection();
  return s !== null && !s.isCollapsed && s.anchorNode !== null && el.contains(s.anchorNode);
}

export const NO_LABELS: readonly string[] = Object.freeze([]);

/**
 * A row's `data-pretty` for its printed lines with Prettify JSON (T26-009; `prettyLinesAt`): absent
 * for a line that is not a JSON candidate, `long` at the 100-line bound (the line then scrolls
 * inside its row), else empty. A row with the attribute is measured, as a wrapped row is.
 */
export function prettyAttr(lines: number): '' | 'long' | undefined {
  return lines <= 0 ? undefined : lines >= PRETTY_MAX_LINES ? 'long' : '';
}

/**
 * A row's saved stream labels (#298): `name=value` for each name the row's stream has, in the
 * saved order, muted and monospaced between the timestamp and the line; nothing when none is
 * present.
 */
function RowLabels({
  names,
  labels,
}: {
  readonly names: readonly string[];
  readonly labels: Readonly<Record<string, string>>;
}): JSX.Element | null {
  const shown = names.filter((n) => Object.hasOwn(labels, n));
  if (shown.length === 0) return null;
  return (
    <span className={cx(styles['labels'])} data-log-labels="">
      {shown.map((n, i) => (
        <span key={n} className={cx(styles['label'])}>
          {i > 0 ? ' ' : ''}
          {n}={labels[n]}
        </span>
      ))}
    </span>
  );
}

const WIDE = /[\u1100-\uffff]/g;
/** How many letters wide the labels and the count are, with the gaps behind them. */
function lettersBefore(
  names: readonly string[],
  labels: Readonly<Record<string, string>>,
  dupes: number,
): number {
  const text = names
    .filter((n) => Object.hasOwn(labels, n))
    .map((n) => `${n}=${labels[n] ?? ''}`)
    .join(' ');
  const wide = text.match(WIDE)?.length ?? 0;
  const count = dupes > 1 ? COUNT.format(dupes).length + 4 : 0;
  return (text === '' ? 0 : text.length + wide + 2) + count;
}

/** The line in its parts. Put together they are the line, codes and all. `turn`: more of it is lit than before. */
const LineText = memo(function LineText({
  text,
  isPrinted,
}: {
  readonly text: string;
  readonly isPrinted: boolean;
  readonly turn: number;
}): ReactNode {
  const { lit } = useContext(LinePartsContext);
  const isWrapped = useContext(LineRoomContext) === null;
  return linePartsOf(text, lit, isPrinted || isWrapped).map((p, k) =>
    p.kind === null && !p.lit && p.code === undefined && p.ink === undefined ? (
      p.text
    ) : (
      <span
        key={k}
        data-part={p.kind ?? undefined}
        data-lit={p.lit ? '' : undefined}
        data-code={p.code === true ? '' : undefined}
        data-ink={p.ink}
      >
        {p.text}
      </span>
    ),
  );
});

const COUNT = new Intl.NumberFormat('en-GB');

/**
 * A dedupe group's count (T26-024): `×12` in tabular figures, 16 px high, on the segment track,
 * hidden from screen readers, which read "12 identical lines" (Exact) or "12 similar lines".
 */
function DupesBadge({
  n,
  similar,
}: {
  readonly n: number;
  readonly similar: boolean;
}): JSX.Element {
  const count = COUNT.format(n);
  return (
    <>
      <span className={cx(styles['dupes'])} aria-hidden="true" data-log-dupes="">
        {t('logs.dedupe.badge', { n: count })}
      </span>
      <span className={cx(styles['srOnly'])}>
        {t(similar ? 'logs.dedupe.similar' : 'logs.dedupe.identical', { n: count })}
      </span>
    </>
  );
}

/**
 * A row's content: the hidden "selected", the level tag (or, with `level` `none`, the level name
 * for screen readers only, #298), the disclosure slot (T26-007), the timestamp of a line that has
 * no time of its own at its start (T26-012), the saved row labels and the line (or its printed JSON, T26-009: a text node, never HTML); a dedupe group's
 * badge follows the timestamp (T26-024).
 */
export function LogRowContent(props: {
  readonly row: LogRow;
  readonly tz: string;
  readonly match: boolean;
  readonly mute: boolean;
  readonly level: 'tag' | 'none';
  readonly rowLabels: readonly string[];
  /** The disclosure slot after the level tag (T26-007). */
  readonly slot?: ReactNode;
  /** The text shown for the line: the printed JSON with Prettify JSON (T26-009); default the line. */
  readonly text?: string;
  /** The lines a dedupe group stands for (T26-024): from 2, the `×n` badge after the time. */
  readonly dupes?: number;
  /** The group's hidden text: "similar lines" (Numbers, Signature) or "identical lines" (Exact). */
  readonly dupesSimilar?: boolean;
  /** The line can scroll inside its row (wrapped, or printed past 100 lines): it takes the wheel
   *  and drags first (`data-log-nested`, T26-062). */
  readonly nested?: boolean;
  /** The range that the list is of: a time without its day is enough in one of a day (T26-012). */
  readonly rangeMs?: number;
  /** On a phone: the stored time is as short as the range allows. */
  readonly isShort?: boolean;
}): JSX.Element {
  const { row, tz, match, mute, rowLabels, rangeMs = Infinity } = props;
  const level = LOG_LEVELS[row.level] ?? 'unknown';
  const atMs = Number(row.tsNs / 1_000_000n);
  const { letters, isShared } = useContext(TimeRoomContext);
  const taken = isShared ? lettersBefore(rowLabels, row.stream.labels, props.dupes ?? 1) : 0;
  // A printed field has a row of its own, which begins with up to 4 blanks and has one behind its name.
  const indent = isShared && props.text !== undefined ? 5 : 0;
  const isTimed = hasOwnTime(row.line, atMs, rangeMs, letters - taken - indent);
  const time = isTimed ? '' : formatLogTime(atMs, tz);
  const text = props.text ?? row.line;
  const lineRef = useRef<HTMLSpanElement>(null);
  const { lit } = useContext(LinePartsContext);
  const room = useContext(LineRoomContext);
  const [turn, again] = useReducer((n: number) => n + 1, 0);
  // Each time that the line is drawn: it may not have had its time then either.
  useEffect(
    () => (lineRef.current === null ? undefined : lit?.later(text, lineRef.current, again)),

    [lit, text, turn, room, again],
  );
  return (
    <>
      {match && <span className={cx(styles['srOnly'])}>{t('inspector.selected')}</span>}
      {props.level === 'tag' ? (
        <span className={cx(styles['gutter'])}>
          <span className={cx(styles['tag'])} aria-hidden="true" data-log-glyph="">
            {t(LEVEL_GLYPH[level])}
          </span>
          <span className={cx(styles['srOnly'])}>{t(LEVEL_NAME[level])}</span>
        </span>
      ) : (
        <span className={cx(styles['srOnly'])}>{t(LEVEL_NAME[level])}</span>
      )}
      {props.slot}
      {!isTimed && (
        <span className={cx(styles['ts'])} data-log-time="">
          {props.isShort === true ? shortLogTime(time, rangeMs) : time}
        </span>
      )}
      {props.dupes !== undefined && props.dupes > 1 && (
        <DupesBadge n={props.dupes} similar={props.dupesSimilar ?? false} />
      )}
      <RowLabels names={rowLabels} labels={row.stream.labels} />
      <span
        ref={lineRef}
        className={cx(styles['line'], mute && styles['muted'])}
        data-log-line=""
        data-log-nested={props.nested === true ? '' : undefined}
      >
        <LineText text={text} isPrinted={props.text !== undefined} turn={turn} />
      </span>
    </>
  );
}

export function tailSentinel(pager: LogPager, s: LogPagerState, onRerun: () => void): ReactNode {
  if (s.phase === 'pending') return t('logs.loading');
  if (s.phase === 'failed' || s.tail.status === 'error') {
    return (
      <>
        {t('logs.failed')}
        <Button onPress={() => void pager.retry('tail')}>{t('logs.retry')}</Button>
      </>
    );
  }
  if (s.tail.status === 'loading') return t('logs.loadingMore');
  if (s.tail.status === 'drift') {
    return (
      <>
        {t('logs.drift')}
        <Button onPress={onRerun}>{t('logs.rerun')}</Button>
      </>
    );
  }
  // Nothing in the range: the list says so in its middle (`NoData`, #888).
  if (s.atEnd) return s.total === 0 ? null : t('logs.end');
  return <Button onPress={() => void pager.loadTail()}>{t('logs.loadMore')}</Button>;
}

export function headSentinel(pager: LogPager, s: LogPagerState, onRerun: () => void): ReactNode {
  switch (s.head.status) {
    case 'loading':
      return t('logs.loadingEarlier');
    case 'error':
      return (
        <>
          {t('logs.failed')}
          <Button onPress={() => void pager.retry('head')}>{t('logs.retry')}</Button>
        </>
      );
    case 'drift':
      return (
        <>
          {t('logs.drift')}
          <Button onPress={onRerun}>{t('logs.rerun')}</Button>
        </>
      );
    case 'idle':
      return <Button onPress={() => void pager.loadHead()}>{t('logs.loadEarlier')}</Button>;
  }
}
