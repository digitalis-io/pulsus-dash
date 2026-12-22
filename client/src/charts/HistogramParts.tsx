/**
 * A histogram's coverage meter and legend (T21-014, T21-016; ADR-0045). The meter is one line of
 * the T21-016 parts joined by " · " (none when complete); the `≤ 0`, `infinite` and `out of
 * range` parts are buttons that open the per-group popover ("B: 1 ≤ 0, 1 infinite", members of
 * `other (n)` suffixed "(in other (n))"), so what was left out is always one press away. The legend
 * lists each drawn group with its colour and pattern (a dash sample when overlaid), `other (n)`
 * with its members, and each group with nothing drawable as "<name> (no values shown)". Without a
 * groupBy there is no legend.
 */
import { useId, type JSX } from 'react';
import { DialogTrigger } from 'react-aria-components';
import type { HistogramGroup, SourceGroup } from '../data/frames';
import type { Unit } from '../i18n/format';
import { t } from '../i18n/t';
import { Button } from '../kit/Button';
import { cx } from '../kit/cx';
import { Dialog } from '../kit/Dialog';
import { Popover } from '../kit/Popover';
import {
  exclusionLines,
  histogramMeterParts,
  type HistogramResult,
  type MeterPart,
} from '../vis/transforms/histogram';
import { useChartPatterns } from '../theme/useChartPatterns';
import styles from './HistogramChart.module.css';

const EXCLUSIONS: ReadonlySet<MeterPart['kind']> = new Set([
  'nonPositive',
  'infinite',
  'outOfRange',
]);

/** The result's coverage parts, source groups and drawn groups. */
function partsOf(r: HistogramResult, unit: Unit) {
  switch (r.kind) {
    case 'frame':
      return {
        parts: histogramMeterParts(r.frame.coverage, unit),
        sources: r.frame.sourceGroups,
        groups: r.frame.groups,
      };
    case 'noneShown':
    case 'empty': {
      const sources = r.kind === 'noneShown' ? r.sourceGroups : [];
      return { parts: histogramMeterParts(r.coverage, unit), sources, groups: [] };
    }
    case 'tooMany':
    case 'buckets': {
      const q = r.query;
      const parts: MeterPart[] = [];
      if (q.truncated) parts.push({ kind: 'query', text: t('hist.meter.truncated') });
      if (q.warnings.length > 0) {
        parts.push({ kind: 'query', text: t('hist.meter.limited', { n: q.warnings.length }) });
      }
      return { parts, sources: [], groups: [] };
    }
  }
}

export function HistogramMeter({
  result,
  unit,
}: {
  result: HistogramResult;
  unit: Unit;
}): JSX.Element | null {
  const { parts, sources, groups } = partsOf(result, unit);
  if (parts.length === 0 || parts.every((p) => p.text === t('hist.meter.complete'))) return null;
  const lines = exclusionLines(sources, groups);
  return (
    <div className={cx(styles['meter'])} data-coverage-meter="" data-hist-meter="">
      {parts.map((p, i) => (
        <span key={`${String(i)}:${p.text}`} className={cx(styles['part'])}>
          {i > 0 && (
            <span className={cx(styles['sep'])} aria-hidden="true">
              {' · '}
            </span>
          )}
          {EXCLUSIONS.has(p.kind) && lines.length > 0 ? (
            <DialogTrigger>
              <Button
                variant="ghost"
                className={cx(styles['partButton'])}
                aria-label={t('hist.meter.partLabel', { part: p.text })}
                data-meter-part={p.kind}
              >
                {p.text}
              </Button>
              <Popover placement="bottom start">
                <Dialog aria-label={p.text} className={cx(styles['popover'])}>
                  <h4 className={cx(styles['popoverHeading'])}>{t('hist.meter.heading')}</h4>
                  <ul className={cx(styles['lines'])} data-exclusion-lines="">
                    {lines.map((l) => (
                      <li key={l}>{l}</li>
                    ))}
                  </ul>
                </Dialog>
              </Popover>
            </DialogTrigger>
          ) : (
            <span className={cx(styles['partText'])} data-meter-part={p.kind}>
              {p.text}
            </span>
          )}
        </span>
      ))}
    </div>
  );
}

/** The pattern strokes of a 6 × 6 tile (`engine/canvas2d/patternTiles.ts`), as SVG paths. */
const PATHS: Readonly<Record<string, string>> = {
  backDiagonal: 'M-1 -1L7 7M-1 5L1 7M5 -1L7 1',
  horizontal: 'M0 3.5H6',
  vertical: 'M3.5 0V6',
  crossHatch: 'M-1 -1L7 7M-1 7L7 -1',
  dashes: 'M0.5 3.5H3.5',
  grid: 'M0.5 0V6M0 0.5H6',
};

/**
 * A drawn group's swatch: its colour under its pattern (stack), or a line in its colour and dash
 * (overlay), so colour is never the only channel.
 */
function Swatch({ g, mode }: { g: HistogramGroup; mode: 'stack' | 'overlay' }) {
  const id = useId();
  // The group's pattern only under the "Patterns on charts" preference (T21-003 as amended).
  const pattern = useChartPatterns() ? g.pattern : 'solid';
  const tone = g.colourIndex < 0 ? styles['cOther'] : styles[`c${String(g.colourIndex + 1)}`];
  if (mode === 'overlay') {
    return (
      <svg className={cx(styles['swatch'], tone)} viewBox="0 0 16 12" aria-hidden="true">
        <rect width="16" height="12" className={cx(styles['wash'])} />
        <path d="M0 6H16" strokeDasharray={g.dash.join(' ')} className={cx(styles['line'])} />
      </svg>
    );
  }
  const pid = `${id}-p`;
  return (
    <svg
      className={cx(styles['swatch'], styles['square'], tone)}
      viewBox="0 0 16 12"
      preserveAspectRatio="xMinYMin slice"
      aria-hidden="true"
    >
      {pattern !== 'solid' && (
        <defs>
          <pattern id={pid} width="6" height="6" patternUnits="userSpaceOnUse">
            {pattern === 'dots' ? (
              <circle cx="3" cy="3" r="1" className={cx(styles['ink'])} />
            ) : pattern === 'checker' ? (
              <path d="M0 0H3V3H0ZM3 3H6V6H3Z" className={cx(styles['ink'])} />
            ) : (
              <path d={PATHS[pattern] ?? ''} className={cx(styles['inkStroke'])} />
            )}
          </pattern>
        </defs>
      )}
      <rect width="16" height="12" className={cx(styles['fill'])} />
      {pattern !== 'solid' && <rect width="16" height="12" fill={`url(#${pid})`} />}
    </svg>
  );
}

export function HistogramLegend({
  result,
  groupBy,
  mode,
}: {
  result: HistogramResult;
  groupBy: string | null;
  mode: 'stack' | 'overlay';
}): JSX.Element | null {
  if (groupBy === null) return null;
  const groups: readonly HistogramGroup[] = result.kind === 'frame' ? result.frame.groups : [];
  const sources: readonly SourceGroup[] =
    result.kind === 'frame'
      ? result.frame.sourceGroups
      : result.kind === 'noneShown'
        ? result.sourceGroups
        : [];
  const hidden = sources.filter((s) => s.drawnAs < 0);
  if (groups.length === 0 && hidden.length === 0) return null;
  return (
    <ul className={cx(styles['legend'])} aria-label={t('hist.legend.label')} data-hist-legend="">
      {groups.map((g) => {
        const members =
          g.key === 'other' ? g.members.map((m) => sources[m]?.name ?? '').join(', ') : null;
        const text = members === null ? g.name : t('hist.legend.other', { name: g.name, members });
        return (
          <li key={g.key} className={cx(styles['item'])} title={text} data-legend-group={g.key}>
            <Swatch g={g} mode={mode} />
            <span className={cx(styles['itemText'])}>{text}</span>
          </li>
        );
      })}
      {hidden.map((s) => (
        <li key={s.key} className={cx(styles['item'], styles['muted'])} data-legend-hidden="">
          <span className={cx(styles['swatch'], styles['empty'])} aria-hidden="true" />
          <span className={cx(styles['itemText'])}>
            {t('hist.noValuesShown', { name: s.name })}
          </span>
        </li>
      ))}
    </ul>
  );
}
