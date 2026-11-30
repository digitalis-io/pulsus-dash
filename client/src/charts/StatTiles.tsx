/**
 * The stat tiles' DOM layer (ADR-0051, T22 §4.3; #174): one button over each drawn tile, placed from
 * the same `statGrid` the engine draws, inside a `group` named by the panel. The tiles are one tab
 * stop: arrows, Home and End move the focus in reading order (T22-010), and Enter, Space or a click
 * inspects the tile (T22-007: the Inspector's `mark` target selects its key). A button's name is the tile's
 * name, value, state and delta, so the canvas text is never the only reading; `data-delta` holds the
 * delta. Over a tile, by pointer or focus, the readout card outside the panel shows the name, the
 * value, the state, the delta and the baseline (`100/s 1 d ago`), or why there is no delta.
 */
import {
  useLayoutEffect,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent,
  type RefObject,
} from 'react';
import type { InspectorTarget } from '../inspector/types';
import type { PlotRect, StatSpec, StatTile, TimeWindow } from '../engine/api';
import type { Coverage } from '../data/frames';
import { statGrid } from '../engine/canvas2d/statLayout';
import { formatValue } from '../i18n/format';
import { t } from '../i18n/t';
import { cx } from '../kit/cx';
import { StateEncoding } from '../theme/stateEncoding';
import { statDelta } from '../vis/statDelta';
import styles from './ChartFrame.module.css';
import { useReadout } from './readout';

const px = (v: number): string => `${String(Math.round(v))}px`;

type MarkTarget = Extract<InspectorTarget, { type: 'mark' }>;

/**
 * A tile's Inspector target (T25-002, T22 §4.3): a `mark` of kind `stat`, reduced over `window`;
 * the origin (`useChartInspect`) carries the panel and its query. A one-tile stat without a name
 * is named by the title.
 */
export function tileTarget(x: StatTile, spec: StatSpec, window: TimeWindow): MarkTarget {
  const mark = {
    key: x.key,
    labels: x.labels,
    name: x.name === '' ? spec.title : x.name,
    value: x.value,
    state: x.state,
    baseline: x.baseline,
    anomaly: x.anomaly,
  };
  return {
    type: 'mark',
    target: {
      panelId: null,
      kind: 'stat',
      title: spec.title,
      mark,
      members: null,
      unit: spec.unit,
      window,
      query: null,
    },
  };
}

/** The readout lines of a tile (T22 §4.3, T22-012). */
export function tileLines(spec: StatSpec, x: StatTile, coverage: Coverage | null): string[] {
  const value = Number.isFinite(x.value) ? formatValue(x.value, spec.unit) : t('chart.bar.noData');
  const lines = [x.name === '' ? spec.title : x.name, value];
  if (x.state !== null)
    lines.push(`${StateEncoding[x.state].glyph} ${t(StateEncoding[x.state].label)}`);
  if (spec.baselineOffset === undefined) return lines;
  const d = statDelta(x.value, x.baseline, coverage?.baseline ?? null);
  if (d.text !== null && x.baseline !== null) {
    lines.push(d.text);
    lines.push(
      t('stat.baselineAgo', {
        value: formatValue(x.baseline, spec.unit),
        offset: t(`stat.offset.${spec.baselineOffset}`),
      }),
    );
    if (d.note !== null) lines.push(d.note);
  } else if (d.reason !== null) lines.push(d.reason);
  return lines;
}

/** A tile button's accessible name: name and value, the state, then the delta. */
function tileName(spec: StatSpec, x: StatTile, delta: string | null): string {
  const name = x.name === '' ? spec.title : x.name;
  const value = Number.isFinite(x.value) ? formatValue(x.value, spec.unit) : t('chart.bar.noData');
  const head =
    x.state === null
      ? t('stat.tile', { name, value })
      : t('stat.tile.state', { name, value, state: t(StateEncoding[x.state].label) });
  return delta === null ? head : `${head}, ${delta}`;
}

export function StatTiles({
  spec,
  tiles,
  coverage,
  size,
  hostRef,
  selected,
  window,
  single,
  onInspect,
}: {
  spec: StatSpec;
  tiles: readonly StatTile[];
  coverage: Coverage | null;
  /** The frame's size (its plot, CSS px); null before the first draw. */
  size: PlotRect | null;
  hostRef: RefObject<HTMLDivElement | null>;
  selected: ReadonlySet<string>;
  /** The Context window the tiles are reduced over (the Inspector's fact). */
  window: TimeWindow;
  /**
   * One tile keeps the single stat's inspect button (#192): its name `Inspect ‹title›` and its
   * value target, with the state chip the panel adds.
   */
  single?: { readonly label: string; readonly target: () => InspectorTarget };
  onInspect?: (target: InspectorTarget, source: 'pointer' | 'keyboard', el: HTMLElement) => void;
}): JSX.Element {
  const [active, setActive] = useState(0);
  const [over, setOver] = useState<number | null>(null);
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const tipRef = useRef<HTMLDivElement>(null);
  const rects =
    size === null ? [] : statGrid(tiles.length, size.width, size.height, spec.orientation);
  const at = Math.min(active, Math.max(0, tiles.length - 1));
  const one = tiles.length === 1 && single !== undefined;
  // CSSOM, not inline styles (CSP style-src, T01-010).
  useLayoutEffect(() => {
    rects.forEach((r, i) => {
      const el = refs.current[i];
      if (el === null || el === undefined) return;
      el.style.left = px(r.x);
      el.style.top = px(r.y);
      el.style.width = px(r.width);
      el.style.height = px(r.height);
    });
  });
  const shown = over === null ? null : tiles[over];
  const box = over === null ? undefined : rects[over];
  const anchor =
    box === undefined ? null : { xCss: box.x + box.width / 2, yCss: box.y + box.height / 2 };
  useReadout(tipRef, hostRef, anchor, size, [anchor?.xCss, anchor?.yCss, shown]);
  const move = (e: KeyboardEvent<HTMLButtonElement>, i: number): void => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const n = tiles.length;
    const next =
      e.key === 'ArrowRight' || e.key === 'ArrowDown'
        ? Math.min(n - 1, i + 1)
        : e.key === 'ArrowLeft' || e.key === 'ArrowUp'
          ? Math.max(0, i - 1)
          : e.key === 'Home'
            ? 0
            : e.key === 'End'
              ? n - 1
              : null;
    if (next === null) return;
    e.preventDefault();
    setActive(next);
    refs.current[next]?.focus();
  };
  return (
    <>
      <div
        role="group"
        aria-label={t('stat.tiles', { title: spec.title, n: tiles.length })}
        className={cx(styles['statTiles'])}
        data-stat-tiles=""
      >
        {tiles.map((x, i) => {
          const d =
            spec.baselineOffset === undefined || x.baseline === null
              ? null
              : statDelta(x.value, x.baseline, coverage?.baseline ?? null).text;
          return (
            <button
              key={x.key === '' ? String(i) : x.key}
              ref={(el) => {
                refs.current[i] = el;
              }}
              type="button"
              tabIndex={i === at ? 0 : -1}
              className={cx(styles['statTile'])}
              aria-label={one ? single.label : tileName(spec, x, d)}
              aria-pressed={selected.has(x.key) ? true : undefined}
              data-stat-tile=""
              data-key={x.key}
              data-state={x.state ?? undefined}
              data-delta={d ?? undefined}
              data-value={Number.isFinite(x.value) ? formatValue(x.value, spec.unit) : undefined}
              onKeyDown={(e) => {
                move(e, i);
              }}
              onFocus={() => {
                setActive(i);
                setOver(i);
              }}
              onBlur={() => {
                setOver((o) => (o === i ? null : o));
              }}
              onPointerEnter={() => {
                setOver(i);
              }}
              onPointerLeave={() => {
                setOver((o) => (o === i ? null : o));
              }}
              onClick={(e) => {
                setActive(i);
                onInspect?.(
                  one ? single.target() : tileTarget(x, spec, window),
                  e.detail === 0 ? 'keyboard' : 'pointer',
                  e.currentTarget,
                );
              }}
            />
          );
        })}
      </div>
      <div
        ref={tipRef}
        className={cx(styles['tooltip'], styles['readout'])}
        data-stat-tooltip=""
        popover="manual"
        aria-hidden="true"
        hidden={shown === null || shown === undefined}
      >
        {shown !== null &&
          shown !== undefined &&
          tileLines(spec, shown, coverage).map((line, k) => (
            <div
              key={`${String(k)}:${line}`}
              className={cx(k === 0 ? styles['name'] : k === 1 ? styles['value'] : styles['row'])}
              data-tooltip-line=""
            >
              {line}
            </div>
          ))}
      </div>
    </>
  );
}
