/**
 * The stat tiles' DOM layer (ADR-0051, T22 §4.3; #174; the gauge's and bullet's, ADR-0057, #431):
 * one button over each drawn tile, or cell of a wall, placed from the same `statLayout` (`gaugeTileRects`) the engine
 * draws, inside a `group` named by the panel. The tiles are one tab
 * stop: arrows, Home and End move the focus in reading order (T22-010), and Enter, Space or a click
 * inspects the tile (T22-007: the Inspector's `mark` target selects its key). A button's name is the tile's
 * name, value, state and delta, so the canvas text is never the only reading; `data-delta` holds the
 * delta. Over a tile, by pointer or focus, the readout card outside the panel shows the name, the
 * value, the state, the delta and the baseline (`100/s 1 d ago`), or why there is no delta. A gauge's
 * or bullet's tile adds its target and `vs target` (T22-034); Shift+arrows brush tiles from the
 * focused one (`onBrush`), Esc clears (`onClear`), and the group says that values are reduced over
 * the window (the crosshair does not apply).
 */
import {
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent,
  type RefObject,
} from 'react';
import type { InspectorTarget } from '../inspector/types';
import type {
  BulletSpec,
  FieldFormat,
  GaugeSpec,
  PlotRect,
  StatSpec,
  StatTile,
  TimeWindow,
} from '../engine/api';
import type { Coverage } from '../data/frames';
import { gaugeTileRects, tileSpec, unjudgedText } from '../engine/canvas2d/gaugeTiles';
import { statLayout, type StatLayout } from '../engine/canvas2d/statLayout';
import { formatRange } from '../i18n/format';
import { useTimeZone } from '../state/timeZone';
import { vsTarget } from '../vis/gauge';
import { formatField, formatMark, formatOf } from '../vis/fieldFormat';
import { formatBoth, isUnjudged, plainFormat } from '../vis/mappedLooks';
import { tp } from '../boards/t';
import { t } from '../i18n/t';
import { cx } from '../kit/cx';
import { StateEncoding } from '../theme/stateEncoding';
import { statDelta } from '../vis/statDelta';
import styles from './ChartFrame.module.css';
import { useReadout } from './readout';

const px = (v: number): string => `${String(v)}px`;

const NO_PLACES: Pick<StatLayout, 'step' | 'hits'> = { step: 'tiles', hits: [] };

type MarkTarget = Extract<InspectorTarget, { type: 'mark' }>;

/** A tile kind's spec: the stat's, the gauge's or the bullet's. */
export type TileSpec = StatSpec | GaugeSpec | BulletSpec;

/** Where the buttons are in a `w` × `h` frame: the stat's tiles or wall, or the gauge's and bullet's tiles. */
function tilePlaces(
  spec: TileSpec,
  tiles: readonly StatTile[],
  w: number,
  h: number,
): Pick<StatLayout, 'step' | 'hits'> {
  if (spec.kind === 'stat') return statLayout(spec, tiles, w, h);
  return { step: 'tiles', hits: gaugeTileRects(spec, tiles.length, w, h) };
}

/** A bullet tile's target, or null (a stat and a gauge have none, nor has a tile it does not judge). */
const targetOf = (spec: TileSpec, x: StatTile): number | null =>
  spec.kind === 'bullet' ? tileSpec(spec, x.key).target : null;

/** A tile's field format (#421, #565, ADR-0071), else the spec's unit at 3 digits. */
const tileFormat = (spec: TileSpec, x: StatTile): FieldFormat =>
  formatOf(spec.fieldFormat, x.key, spec.unit);

/** Why nothing judges a tile though thresholds or a target are set; null when something does, or none is. */
const whyNot = (spec: TileSpec, x: StatTile): string | null =>
  spec.kind !== 'stat' ? unjudgedText(spec, x.key) : isUnjudged(x) ? t('gauge.noThresholds') : null;

/** A tile's state as text, or why the panel's thresholds or target do not judge it; null for neither. */
function stateText(spec: TileSpec, x: StatTile, glyph: boolean): string | null {
  if (x.state === null) return whyNot(spec, x);
  const label = t(StateEncoding[x.state].label);
  return glyph ? `${StateEncoding[x.state].glyph} ${label}` : label;
}

/** A tile's value text: its field format; no finite value reads its no-value text, else no data. */
const tileValue = (spec: TileSpec, x: StatTile): string =>
  formatMark(x.value, tileFormat(spec, x), t('chart.bar.noData'));

/** A gauge's or bullet's `target <v>` and `vs target` texts (T22-033, T22-034); none for a stat. */
function targetLines(spec: TileSpec, x: StatTile): string[] {
  const goal = targetOf(spec, x);
  if (goal === null) return [];
  const vs = vsTarget(x.value, goal, null);
  const lines = [t('gauge.target', { value: formatField(goal, plainFormat(tileFormat(spec, x))) })];
  if (vs !== null) lines.push(vs.text);
  return lines;
}

/**
 * A tile's Inspector target (T25-002, T22 §4.3): a `mark` of kind `stat`, reduced over `window`;
 * the origin (`useChartInspect`) carries the panel and its query. A one-tile stat without a name
 * is named by the title.
 */
export function tileTarget(x: StatTile, spec: TileSpec, window: TimeWindow): MarkTarget {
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
      kind: spec.kind,
      title: spec.title,
      mark,
      members: null,
      unit: tileFormat(spec, x).unit,
      ...(spec.fieldFormat?.[x.key] === undefined ? {} : { format: tileFormat(spec, x) }),
      window,
      query: null,
      // A gauge's and bullet's target and scale (T22-034).
      ...(spec.kind === 'stat'
        ? isUnjudged(x)
          ? { unjudged: whyNot(spec, x) }
          : {}
        : {
            target: targetOf(spec, x),
            scale: tileSpec(spec, x.key).scale,
            unjudged: whyNot(spec, x),
          }),
    },
  };
}

/** The readout lines of a tile (T22 §4.3, T22-012). */
export function tileLines(spec: TileSpec, x: StatTile, coverage: Coverage | null): string[] {
  const format = tileFormat(spec, x);
  // The number beside a mapping's text (T28-005), which alone says neither how far nor how much.
  const value = formatBoth(x.value, format, t('chart.bar.noData'));
  const lines = [x.name === '' ? spec.title : x.name, value];
  const state = stateText(spec, x, true);
  if (state !== null) lines.push(state);
  lines.push(...targetLines(spec, x));
  if (spec.baselineOffset === undefined) return lines;
  // The panel's note says it.
  if (spec.comparison === 'failed') return lines;
  if (spec.comparison === 'out') {
    lines.push(t('stat.comparing', { offset: t(`stat.offset.${spec.baselineOffset}`) }));
    return lines;
  }
  const d = statDelta(x.value, x.baseline, coverage?.baseline ?? null, format);
  const offset = t(`stat.offset.${spec.baselineOffset}`);
  if (x.baseline !== null && d.text !== null) {
    lines.push(d.text);
    lines.push(t('stat.baselineAgo', { value: formatField(x.baseline, format), offset }));
    if (d.note !== null) lines.push(d.note);
  } else if (d.reason !== null) lines.push(d.reason);
  else lines.push(tp('stat.was', { value: formatField(x.baseline, format), offset }));
  return lines;
}

/**
 * A tile button's accessible name: name and value, the state, a gauge's or bullet's target and
 * `vs target`, then the delta.
 */
function tileName(spec: TileSpec, x: StatTile, delta: string | null): string {
  const name = x.name === '' ? spec.title : x.name;
  const value = tileValue(spec, x);
  const state = stateText(spec, x, false);
  const head =
    state === null ? t('stat.tile', { name, value }) : t('stat.tile.state', { name, value, state });
  const parts = [head, ...targetLines(spec, x)];
  if (delta !== null) parts.push(delta);
  return parts.join(', ');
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
  onBrush,
  onClear,
}: {
  spec: TileSpec;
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
  /** Shift+arrows (a gauge, a bullet): the keys from the brush's anchor to the focused tile. */
  onBrush?: (keys: readonly string[]) => void;
  /** Esc: clear the selection. */
  onClear?: () => void;
}): JSX.Element {
  const [active, setActive] = useState(0);
  // The brush's anchor: the tile focused when the first Shift+arrow went (T22-010).
  const anchor = useRef<number | null>(null);
  const tz = useTimeZone();
  const describedBy = useId();
  const gauge = spec.kind !== 'stat';
  const [over, setOver] = useState<number | null>(null);
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const tipRef = useRef<HTMLDivElement>(null);
  const [w, h] = [size?.width ?? null, size?.height ?? null];
  const { step, hits: rects } = useMemo(
    () => (w === null || h === null ? NO_PLACES : tilePlaces(spec, tiles, w, h)),
    [spec, tiles, w, h],
  );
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
  const at0 =
    box === undefined ? null : { xCss: box.x + box.width / 2, yCss: box.y + box.height / 2 };
  useReadout(tipRef, hostRef, at0, size, [at0?.xCss, at0?.yCss, shown]);
  const move = (e: KeyboardEvent<HTMLButtonElement>, i: number): void => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === 'Escape' && onClear !== undefined) {
      anchor.current = null;
      onClear();
      return;
    }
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
    // A gauge's or bullet's brush (T22-034): Shift+arrows extend it from the anchor.
    if (e.shiftKey && onBrush !== undefined) {
      const from = anchor.current ?? i;
      anchor.current = from;
      const [lo, hi] = from <= next ? [from, next] : [next, from];
      onBrush(tiles.slice(lo, hi + 1).map((x) => x.key));
    } else if (!e.shiftKey) anchor.current = null;
    setActive(next);
    refs.current[next]?.focus();
  };
  return (
    <>
      <div
        role="group"
        aria-label={t('stat.tiles', { title: spec.title, n: tiles.length })}
        aria-describedby={gauge ? describedBy : undefined}
        className={cx(styles['statTiles'])}
        data-stat-tiles={step}
        data-tile-kind={spec.kind}
      >
        {gauge && (
          <span id={describedBy} hidden>
            {t('gauge.reducedOver', { window: formatRange(window.fromMs, window.toMs, tz) })}
          </span>
        )}
        {tiles.map((x, i) => {
          const d =
            spec.baselineOffset === undefined || x.baseline === null
              ? null
              : statDelta(x.value, x.baseline, coverage?.baseline ?? null, tileFormat(spec, x))
                  .text;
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
              data-value={Number.isFinite(x.value) ? tileValue(spec, x) : undefined}
              data-baseline={x.baseline === null ? undefined : String(x.baseline)}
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
