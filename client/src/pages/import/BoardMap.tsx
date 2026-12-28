/**
 * A converted board in small (#888 part B): its panels where they will be, coloured by what became of each. Drawn
 * from the spec alone; nothing is queried. For the eye: the report beside it says the same in words.
 */
import { useCallback, useMemo, type JSX } from 'react';
import type { BoardSpec, PanelSpec } from '../../api/types';
import type { Verdict } from '../../import/report';
import { cx } from '../../kit/cx';
import styles from './ImportReport.module.css';
import { ti } from './text';
import { TONE } from './VerdictMark';
import { StateEncoding } from '../../theme/stateEncoding';

/** A grid row, CSS px: the board fits `FIT` if it can, and scrolls if its rows would get too thin. */
const FIT = 210;
const [ROW_MIN, ROW_MAX] = [2.5, 7];
/** The height of a section's name, CSS px (`--space-5`). */
const BAND = 20;
/** A panel is named from this height on, CSS px. */
const NAMED = 16;

interface Cell {
  readonly panel: PanelSpec;
  /** The bands above it, which don't shrink with the rows. */
  readonly bands: number;
  readonly y: number;
}

function layout(spec: BoardSpec) {
  const cells: Cell[] = [];
  const bands: { readonly id: string; readonly title: string; bands: number; y: number }[] = [];
  let y = 0;
  const put = (panels: readonly PanelSpec[]): void => {
    for (const panel of panels) cells.push({ panel, bands: bands.length, y: y + panel.grid.y });
    y += Math.max(0, ...panels.map((p) => p.grid.y + p.grid.h));
  };
  put(spec.panels);
  for (const s of spec.sections) {
    bands.push({ id: s.id, title: s.title, bands: bands.length, y });
    put(s.panels);
  }
  return { cells, bands, rows: y };
}

function MapCell({
  cell,
  verdict,
  hot,
  named,
  onPick,
}: {
  cell: Cell;
  named: boolean;
  verdict: Verdict | null;
  hot: boolean;
  onPick: () => void;
}): JSX.Element {
  const { x, w, h } = cell.panel.grid;
  const { y, bands } = cell;
  const place = useCallback(
    (el: HTMLElement | null) => {
      if (el === null) return;
      el.style.setProperty('--x', String(x));
      el.style.setProperty('--y', String(y));
      el.style.setProperty('--w', String(w));
      el.style.setProperty('--h', String(h));
      el.style.setProperty('--bands', String(bands));
    },
    [x, y, w, h, bands],
  );
  return (
    // For the pointer only: the report below has the same as text, for everyone.
    // eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions
    <div
      ref={place}
      className={cx(
        styles['cell'],
        verdict === null ? StateEncoding.unknown.className : TONE[verdict],
      )}
      data-verdict={verdict ?? 'none'}
      data-hot={hot ? '' : undefined}
      onClick={onPick}
    >
      {named && <span className={cx(styles['cellName'])}>{cell.panel.title}</span>}
    </div>
  );
}

export function BoardMap({
  spec,
  verdictOf,
  hot,
  onPick,
}: {
  spec: BoardSpec;
  /** What became of the panel; null when the report doesn't know it. */
  verdictOf: (panel: string) => Verdict | null;
  hot: ReadonlySet<string>;
  onPick: (panel: string) => void;
}): JSX.Element | null {
  const { cells, bands, rows } = useMemo(() => layout(spec), [spec]);
  const row = Math.max(ROW_MIN, Math.min(ROW_MAX, (FIT - bands.length * BAND) / Math.max(rows, 1)));
  const all = bands.length;
  const size = useCallback(
    (el: HTMLElement | null): void => {
      if (el === null) return;
      el.style.setProperty('--row', String(row));
      el.style.setProperty('--rows', String(rows));
      el.style.setProperty('--all-bands', String(all));
    },
    [row, rows, all],
  );
  if (cells.length === 0) return null;
  return (
    <div
      className={cx(styles['mapFrame'])}
      // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- it may scroll
      tabIndex={0}
      role="img"
      aria-label={ti('map')}
      data-import-map=""
    >
      <div ref={size} className={cx(styles['map'])}>
        {bands.map((b) => (
          <div
            key={b.id}
            ref={(el) => {
              el?.style.setProperty('--y', String(b.y));
              el?.style.setProperty('--bands', String(b.bands));
            }}
            className={cx(styles['band'])}
          >
            {b.title}
          </div>
        ))}
        {cells.map((c) => (
          <MapCell
            key={c.panel.id}
            cell={c}
            verdict={verdictOf(c.panel.id)}
            hot={hot.has(c.panel.id)}
            named={c.panel.grid.h * row >= NAMED}
            onPick={() => {
              onPick(c.panel.id);
            }}
          />
        ))}
      </div>
    </div>
  );
}
