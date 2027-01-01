/** The pictures of a history, of a board's and of the audit log: each kind of row has a shape and a hue, and each part of a board a tile. */
import { cx } from '../../../kit/cx';
import { Icon, type IconName } from '../../../kit/Icon';
import type { Part } from './changeText';
import styles from './Rows.module.css';

export type RowKind =
  | 'save'
  | 'restore'
  | 'import'
  | 'move'
  | 'delete'
  | 'undelete'
  // Of the audit log.
  | 'create'
  | 'alert'
  | 'access'
  | 'refused'
  | 'system';

const ROUND = 'M13 1a12 12 0 1 0 0 24a12 12 0 1 0 0-24z';
const SQUARE = 'M5.5 1.5h15a4 4 0 0 1 4 4v15a4 4 0 0 1-4 4h-15a4 4 0 0 1-4-4v-15a4 4 0 0 1 4-4z';
const SIX = 'M13 1l10.800 6v12L13 25 2.200 19V7z';
const STOP = 'M8 1.500h10L24.500 8v10L18 24.500H8L1.500 18V8z';

/** In a box of 26 × 26. Null: an icon of this page's own style sheet. */
const KINDS: Readonly<Record<RowKind, { readonly shape: string; readonly icon: IconName | null }>> =
  {
    save: { shape: ROUND, icon: 'pencil' },
    restore: { shape: SQUARE, icon: 'history' },
    import: { shape: SIX, icon: 'import' },
    move: { shape: 'M2 4h14.500L25 13l-8.500 9H2z', icon: null },
    delete: { shape: STOP, icon: 'trash-2' },
    undelete: { shape: 'M13 1l11 9v14H2V10z', icon: null },
    create: { shape: SIX, icon: 'plus' },
    alert: { shape: ROUND, icon: 'bell' },
    access: { shape: SQUARE, icon: 'key' },
    // A stop sign, as what was deleted.
    refused: { shape: STOP, icon: 'x' },
    system: { shape: SQUARE, icon: 'server' },
  };

/** `count`: so many saves in one row. */
export function Mark({ kind, count }: { readonly kind: RowKind; readonly count?: number }) {
  const { shape, icon } = KINDS[kind];
  return (
    <span className={cx(styles['mark'])} aria-hidden="true">
      <svg viewBox="0 0 26 26">
        {count !== undefined && <path d={shape} className={cx(styles['behind'])} />}
        <path d={shape} />
        <path d={shape} className={cx(styles['lit'])} />
      </svg>
      {count !== undefined ? (
        <b>{count}</b>
      ) : icon === null ? (
        <span className={cx(styles['markIcon'])} />
      ) : (
        <Icon name={icon} />
      )}
    </span>
  );
}

/** Null: a minus, which the icons don't have. */
const TILES: Readonly<Record<Part, IconName | null>> = {
  added: 'plus',
  removed: null,
  query: 'code',
  kind: 'chart-line',
  look: 'sliders-horizontal',
  thresholds: 'activity',
  layout: 'move',
  section: 'list',
  variable: 'layers',
  time: 'clock',
  tags: 'tags',
  settings: 'settings',
};

export function Tile({ part }: { readonly part: Part }) {
  const icon = TILES[part];
  return (
    <span className={cx(styles['tile'])} data-part={part} aria-hidden="true">
      {icon === null ? <span className={cx(styles['minus'])} /> : <Icon name={icon} />}
    </span>
  );
}
