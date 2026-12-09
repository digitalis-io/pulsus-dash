/**
 * The inspected series of an alert made from a chart (#527 §3.3, §4.2; ALR-010): its entity chip
 * ("Entity ‹id›", from its `entity_id` label) and "Only this series", which adds the series' labels
 * (not `__name__`) to the rule's filters, after the ones it has, each once; unchecking restores
 * the filters as they were. A rule has at most 20 filters: past that the box stays unchecked and
 * says so. Used by the panel's alert window and by the rule editor after Explore's Create alert.
 */
import { useState, type JSX } from 'react';
import type { DraftKeep } from '../../alerts/draft';
import { matcherLabels, withSeriesFilters } from '../../alerts/seed';
import { ta } from '../../alerts/t';
import { Checkbox } from '../../kit/Checkbox';
import { cx } from '../../kit/cx';
import styles from './Alerts.module.css';

export interface SeriesMatcherProps {
  readonly entityId?: string;
  /** The inspected series' labels; absent: no matcher. */
  readonly labels?: Readonly<Record<string, string>>;
  readonly keep: DraftKeep;
  readonly onKeep: (keep: DraftKeep) => void;
  readonly isDisabled?: boolean;
}

export function SeriesMatcher(p: SeriesMatcherProps): JSX.Element | null {
  // The filters before the box was checked; null while it is not.
  const [before, setBefore] = useState<DraftKeep['filters'] | null>(null);
  const [tooMany, setTooMany] = useState(false);
  const pairs = p.labels === undefined ? [] : matcherLabels(p.labels);
  if (p.entityId === undefined && pairs.length === 0) return null;
  const onChange = (on: boolean): void => {
    const filters = p.keep.filters ?? [];
    if (!on) {
      const restored = before ?? filters;
      setBefore(null);
      setTooMany(false);
      const keep: { -readonly [K in keyof DraftKeep]: DraftKeep[K] } = { ...p.keep };
      if (restored.length === 0) delete keep.filters;
      else keep.filters = restored;
      p.onKeep(keep);
      return;
    }
    const r = withSeriesFilters(filters, p.labels ?? {}, true);
    if (r.tooMany) {
      setTooMany(true);
      return;
    }
    setBefore(filters);
    p.onKeep({ ...p.keep, filters: r.filters });
  };
  return (
    <div className={cx(styles['seriesMatcher'])} data-series-matcher="">
      {p.entityId !== undefined && (
        <span className={cx(styles['chip'])} data-entity-chip="">
          {ta('alerts.drawer.entity', { id: p.entityId })}
        </span>
      )}
      {pairs.length > 0 && (
        <Checkbox
          isSelected={before !== null}
          onChange={onChange}
          {...(p.isDisabled === true ? { isDisabled: true } : {})}
        >
          {ta('alerts.drawer.matcher', { labels: pairs.map(([k, v]) => `${k}=${v}`).join(', ') })}
        </Checkbox>
      )}
      {tooMany && (
        <p className={cx(styles['cardError'])} role="status">
          {ta('alerts.drawer.matcherTooMany')}
        </p>
      )}
    </div>
  );
}
