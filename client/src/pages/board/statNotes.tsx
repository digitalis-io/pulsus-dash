/**
 * What a panel of tiles (a stat, a gauge, a bullet) says besides them (T22-004, ADR-0097): the coverage when it is not
 * 100 %, and a comparison that failed. Where there is room it is one line under the tiles. In a small panel that line would
 * take the tiles' place, so the header has a sign for it (`StatNote`), whose tooltip and popover have the texts.
 *
 * The size asked is the whole body's, which the line doesn't change, so the two never take turns.
 */
import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useState,
  useSyncExternalStore,
  type JSX,
  type RefObject,
} from 'react';
import { DialogTrigger } from 'react-aria-components';
import { tp } from '../../boards/t';
import { CoverageMeter, CoverageNotices } from '../../charts/CoverageMeter';
import type { Coverage } from '../../data/frames';
import { t } from '../../i18n/t';
import { cx } from '../../kit/cx';
import { Dialog } from '../../kit/Dialog';
import { IconButton } from '../../kit/IconButton';
import { Popover } from '../../kit/Popover';
import { Tooltip } from '../../kit/Tooltip';
import { coverageText } from '../../vis/reduce';
import styles from './Board.module.css';

/** A body lower or narrower than this (CSS px) has no line of notes. */
export const NOTES_MIN_H = 120;
export const NOTES_MIN_W = 240;

/** What the header's sign says; null: nothing. */
interface Notes {
  readonly coverage: Coverage;
  readonly baselineFailed: boolean;
}

/** A store, so that a change renders the sign alone. */
export interface StatNoteStore {
  /** Whether the header has a badge of its own for a cut or warned query (`PanelNotices`). */
  readonly queryBadge: boolean;
  readonly get: () => Notes | null;
  readonly set: (notes: Notes | null) => void;
  readonly subscribe: (cb: () => void) => () => void;
}

function store(queryBadge: boolean): StatNoteStore {
  let now: Notes | null = null;
  const all = new Set<() => void>();
  return {
    queryBadge,
    get: () => now,
    set: (notes) => {
      if (notes === now) return;
      now = notes;
      for (const cb of all) cb();
    },
    subscribe: (cb) => {
      all.add(cb);
      return () => {
        all.delete(cb);
      };
    },
  };
}

/** The panel's store, for the tiles inside; null: no header to say it. */
export const StatNoteContext = createContext<StatNoteStore | null>(null);

export function useStatNote(queryBadge: boolean): StatNoteStore {
  return useState(() => store(queryBadge))[0];
}

/** Whether `ref`'s element is too small for a line of notes; not before it has a size. */
export function useSmallStack(ref: RefObject<HTMLElement | null>): boolean {
  const [small, setSmall] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el === null) return undefined;
    const measure = (): void => {
      const { clientWidth: w, clientHeight: h } = el;
      if (w > 0 && h > 0) setSmall(w < NOTES_MIN_W || h < NOTES_MIN_H);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => {
      ro.disconnect();
    };
  }, [ref]);
  return small;
}

const isWhole = (c: Coverage): boolean => coverageText(c) === t('coverage.complete');

/** `c` without its query's part, which the header's badge says. */
const besidesQuery = (c: Coverage): Coverage => ({
  ...c,
  query: { ...c.query, truncated: false, warnings: [] },
});

/** The line under the tiles, or, in a small panel, what the header's sign says. */
export function StatNotes({
  coverage,
  baselineFailed,
  small,
}: {
  readonly coverage: Coverage;
  readonly baselineFailed: boolean;
  readonly small: boolean;
}): JSX.Element | null {
  const to = useContext(StatNoteContext);
  const away = small && to !== null;
  useEffect(() => {
    if (to === null) return;
    const rest = to.queryBadge ? besidesQuery(coverage) : coverage;
    to.set(away && (baselineFailed || !isWhole(rest)) ? { coverage: rest, baselineFailed } : null);
  }, [to, away, coverage, baselineFailed]);
  useEffect(
    () => () => {
      to?.set(null);
    },
    [to],
  );
  const meter = !isWhole(coverage);
  if (away || !(baselineFailed || meter)) return null;
  return (
    <div className={cx(styles['statFooter'])} data-stat-footer="">
      {baselineFailed && (
        <p className={cx(styles['statNotice'])} role="status" data-stat-notice="">
          {t('panel.baselineFailed')}
        </p>
      )}
      {meter && <CoverageMeter coverage={coverage} />}
    </div>
  );
}

/** The header's sign of a small panel's notes, where the tools never cover it (`about`); nothing without any. */
export function StatNote({
  store: s,
  title,
}: {
  readonly store: StatNoteStore;
  readonly title: string;
}): JSX.Element | null {
  const notes = useSyncExternalStore(s.subscribe, s.get);
  if (notes === null) return null;
  const texts = [
    ...(notes.baselineFailed ? [t('panel.baselineFailed')] : []),
    ...(isWhole(notes.coverage) ? [] : [coverageText(notes.coverage)]),
  ];
  const label = tp('panel.notes', { title });
  return (
    <DialogTrigger>
      <Tooltip label={texts.join(' · ')} placement="bottom end" wide>
        <IconButton
          icon="info"
          aria-label={label}
          aria-haspopup="dialog"
          className={cx(styles['about'], styles['statNote'])}
          data-stat-note=""
        />
      </Tooltip>
      <Popover placement="bottom">
        <Dialog aria-label={label} className={cx(styles['panelNotices'])}>
          {texts.map((x) => (
            <p key={x} className={cx(styles['statNoteText'])}>
              {x}
            </p>
          ))}
          <CoverageNotices coverage={notes.coverage} />
        </Dialog>
      </Popover>
    </DialogTrigger>
  );
}
