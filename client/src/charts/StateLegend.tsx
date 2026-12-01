/**
 * The state timeline's legend (T21-003, VIZ-067): each state with its glyph, no data with the
 * hatch, each category with its colour and its pattern (inline SVG, the same strokes as the
 * canvas tiles), "other (n)" with the grid and its member texts, and the neutral reduction mark.
 * Colour is never the only channel: every state has its glyph and every category its visible
 * name; a category's pattern shows only under the "Patterns on charts" preference (T21-003 as
 * amended 2026-11-30). The no-data hatch always shows, subtle (half ink, finer strokes).
 */
import type { JSX } from 'react';
import { cx } from '../kit/cx';
import { StateEncoding } from '../theme/stateEncoding';
import type { LegendEntry } from '../vis/transforms/stateTable';
import { MEMBERS_SHOWN } from '../inspector/members';
import { t } from '../i18n/t';
import { NO_DATA_PATTERN } from '../engine/patterns';
import { useChartPatterns } from '../theme/useChartPatterns';
import styles from './StateTimelineChart.module.css';

/** The pattern strokes of a 6 × 6 tile (`engine/canvas2d/patternTiles.ts`), as SVG paths. */
const PATHS: Readonly<Record<string, string>> = {
  backDiagonal: 'M-1 -1L7 7M-1 5L1 7M5 -1L7 1',
  hatch: 'M-1 7L7 -1M-1 1L1 -1M5 7L7 5',
  horizontal: 'M0 3.5H6',
  vertical: 'M3.5 0V6',
  crossHatch: 'M-1 -1L7 7M-1 7L7 -1',
  dashes: 'M0.5 3.5H3.5',
  grid: 'M0.5 0V6M0 0.5H6',
};

function Swatch({
  pattern,
  tone,
}: {
  readonly pattern: string;
  readonly tone: string | undefined;
}) {
  const id = `st-${pattern}`;
  const hatch = pattern === NO_DATA_PATTERN;
  const on = useChartPatterns();
  if (!hatch && !on) {
    return (
      <svg className={cx(styles['swatch'], tone)} viewBox="0 0 12 12" aria-hidden="true">
        <rect width="12" height="12" rx="2" className={cx(styles['fill'])} />
      </svg>
    );
  }
  return (
    <svg className={cx(styles['swatch'], tone)} viewBox="0 0 12 12" aria-hidden="true">
      <defs>
        <pattern id={id} width="6" height="6" patternUnits="userSpaceOnUse">
          {pattern === 'dots' ? (
            <circle cx="3" cy="3" r="1" className={cx(styles['ink'])} />
          ) : pattern === 'checker' ? (
            <path d="M0 0H3V3H0ZM3 3H6V6H3Z" className={cx(styles['ink'])} />
          ) : (
            <path
              d={PATHS[pattern] ?? ''}
              className={cx(styles['inkStroke'], hatch && styles['hatchStroke'])}
            />
          )}
        </pattern>
      </defs>
      <rect width="12" height="12" rx="2" className={cx(styles['fill'])} />
      <rect width="12" height="12" rx="2" fill={`url(#${id})`} />
    </svg>
  );
}

function entry(e: LegendEntry): JSX.Element {
  switch (e.kind) {
    case 'state': {
      const s = StateEncoding[e.state];
      // No data and Unknown are the hatch (T21-003), with the Unknown glyph in the text.
      if (e.state === 'unknown') {
        return (
          <>
            <Swatch pattern="hatch" tone={cx(s.className, styles['stateTone'])} />
            {`${s.glyph} ${e.text}`}
          </>
        );
      }
      return (
        <>
          <span className={cx(styles['glyph'], s.className)} aria-hidden="true">
            {s.glyph}
          </span>
          {e.text}
        </>
      );
    }
    case 'category': {
      const tone =
        e.colour.role === 'series' ? styles[`s${String(e.colour.index + 1)}`] : styles['other'];
      return (
        <>
          <Swatch pattern={e.pattern} tone={tone} />
          {e.text}
        </>
      );
    }
    case 'other': {
      const shown = e.members.slice(0, MEMBERS_SHOWN).join(', ');
      const more = e.members.length - MEMBERS_SHOWN;
      return (
        <>
          <Swatch pattern="grid" tone={styles['other']} />
          {`${e.text}: ${shown}${more > 0 ? `, ${t('chart.state.more', { k: more })}` : ''}`}
        </>
      );
    }
    case 'reduced':
      return (
        <>
          <span className={cx(styles['reducedSwatch'])} aria-hidden="true" />
          {e.text}
        </>
      );
  }
}

export function StateLegend({ entries }: { readonly entries: readonly LegendEntry[] }) {
  return (
    <ul className={cx(styles['legend'])} aria-label={t('state.legend')} data-state-legend="">
      {entries.map((e, i) => (
        <li
          key={`${e.kind}:${e.text}:${String(i)}`}
          className={cx(styles['entry'])}
          data-entry={e.kind}
        >
          {entry(e)}
        </li>
      ))}
    </ul>
  );
}
