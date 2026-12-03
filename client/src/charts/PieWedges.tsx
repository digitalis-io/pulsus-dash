/**
 * The pie's DOM layer (T22 §4.3, T22-007, T22-010; #175): an SVG over the canvas with one
 * transparent hit path per drawn wedge, laid out by the same `pieLayout` the engine draws, and a
 * visually hidden mirror listbox, the pie's one tab stop. A pointer over a wedge lights it (its rim
 * stands out of the pie in its colour, the other wedges recede; so does its legend entry, through
 * `hot` and `onHot`) and opens the readout card outside the panel; a click picks it. On the listbox, the arrows, Home and
 * End move the focus wedge in draw order (outlined in `focus`), Enter or Space picks it, and Escape
 * is left to the T25 ladder. A pick is the bar chart's (`PickEvent`, `click`): the caller decides
 * with `barAction`; a pie has no brush ("A pie has no axis to brush").
 */
import {
  forwardRef,
  useImperativeHandle,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent,
  type RefObject,
} from 'react';
import type { CategoryRow, PickEvent, PieSpec } from '../engine/api';
import {
  pieLayout,
  pieRowShare,
  pieRowWhole,
  pieValueText,
  polar,
  type PieLayout,
  type PieWhole,
  type Wedge,
} from '../engine/canvas2d/pieLayout';
import { formatValue } from '../i18n/format';
import { t } from '../i18n/t';
import { cx } from '../kit/cx';
import { seriesColourIndex } from '../engine/canvas2d/seriesColour';
import { StateEncoding } from '../theme/stateEncoding';
import styles from './ChartFrame.module.css';
import pieStyles from './PieChart.module.css';
import { MarkTooltip } from './MarkTooltip';
import { useReadout } from './readout';

const NO_UNIT = { kind: 'none' } as const;
/** How far a lit wedge's rim stands out of the pie (CSS px): inside the pie's `space-2` margin. */
const LIFT = 5;

/** The SVG path of `w` (a ring segment for a donut). */
function pathOf(l: PieLayout, w: Wedge): string {
  const large = w.a1 - w.a0 > Math.PI ? 1 : 0;
  const o0 = polar(l, w.a0, l.r);
  const o1 = polar(l, w.a1, l.r);
  const f = (n: number): string => n.toFixed(2);
  // A full circle (one wedge) is two half arcs.
  if (w.a1 - w.a0 >= 2 * Math.PI - 1e-9) {
    const m = polar(l, w.a0 + Math.PI, l.r);
    const ring = `M ${f(o0.x)} ${f(o0.y)} A ${f(l.r)} ${f(l.r)} 0 1 1 ${f(m.x)} ${f(m.y)} A ${f(l.r)} ${f(l.r)} 0 1 1 ${f(o0.x)} ${f(o0.y)} Z`;
    if (l.inner <= 0) return ring;
    const i0 = polar(l, w.a0, l.inner);
    const im = polar(l, w.a0 + Math.PI, l.inner);
    return `${ring} M ${f(i0.x)} ${f(i0.y)} A ${f(l.inner)} ${f(l.inner)} 0 1 0 ${f(im.x)} ${f(im.y)} A ${f(l.inner)} ${f(l.inner)} 0 1 0 ${f(i0.x)} ${f(i0.y)} Z`;
  }
  const outer = `A ${f(l.r)} ${f(l.r)} 0 ${String(large)} 1 ${f(o1.x)} ${f(o1.y)}`;
  if (l.inner <= 0) {
    return `M ${f(l.cx)} ${f(l.cy)} L ${f(o0.x)} ${f(o0.y)} ${outer} Z`;
  }
  const i0 = polar(l, w.a0, l.inner);
  const i1 = polar(l, w.a1, l.inner);
  return `M ${f(i0.x)} ${f(i0.y)} L ${f(o0.x)} ${f(o0.y)} ${outer} L ${f(i1.x)} ${f(i1.y)} A ${f(l.inner)} ${f(l.inner)} 0 ${String(large)} 0 ${f(i0.x)} ${f(i0.y)} Z`;
}

const SWATCHES = ['s1', 's2', 's3', 's4', 's5', 's6', 's7', 's8'] as const;

/**
 * A wedge's colour class (`--swatch`): its state's, its series' or the aggregate's, as the canvas
 * draws it (T22-004); the legend's swatch and the hover lift share it.
 */
export function wedgeColour(row: CategoryRow): string {
  return row.members !== null
    ? cx(pieStyles['other'])
    : row.state !== null
      ? cx(pieStyles['state'], StateEncoding[row.state].className)
      : cx(pieStyles[SWATCHES[seriesColourIndex(row) % 8] ?? 's1']);
}

/** A wedge's percent of the whole, `12.5 %`. */
export function percentText(row: CategoryRow, whole: PieWhole): string {
  return whole.sum > 0 ? `${formatValue(pieRowShare(row, whole) * 100, NO_UNIT)} %` : '';
}

/** A wedge option's text: name, value, percent and the state. */
function optionText(spec: PieSpec, row: CategoryRow, whole: PieWhole): string {
  const value = Number.isFinite(row.value) ? pieValueText(row, spec.unit) : '';
  const percent = percentText(row, whole);
  return row.state === null
    ? t('pie.wedge', { name: row.name, value, percent })
    : t('pie.wedge.state', {
        name: row.name,
        value,
        percent,
        state: t(StateEncoding[row.state].label),
      });
}

export interface PieWedgesHandle {
  /** The listbox, the pie's focus target. */
  readonly list: HTMLDivElement | null;
}

export interface PieWedgesProps {
  id: string;
  spec: PieSpec;
  rows: readonly CategoryRow[];
  size: { readonly width: number; readonly height: number };
  hostRef: RefObject<HTMLDivElement | null>;
  /** The keys of the page selection. */
  selected: ReadonlySet<string>;
  /** The tooltip lines after name, value and state (members, the filter hint, the window). */
  lines: (row: CategoryRow) => readonly string[];
  onPick?: (e: PickEvent, returnFocus: HTMLElement | null) => void;
  /** The wedge the legend points at (its key), lifted as a hovered one; null or absent: none. */
  hot?: string | null;
  /** The wedge under the pointer (its key), so the legend lights its entry; null when it leaves. */
  onHot?: (key: string | null) => void;
}

export const PieWedges = forwardRef<PieWedgesHandle, PieWedgesProps>(function PieWedges(
  { id, spec, rows, size, hostRef, selected, lines, onPick, hot = null, onHot },
  ref,
): JSX.Element {
  const listRef = useRef<HTMLDivElement>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  useImperativeHandle(ref, () => ({ list: listRef.current }), []);
  const [over, setOver] = useState<number | null>(null);
  const [focus, setFocus] = useState<number | null>(null);
  const [focused, setFocused] = useState(false);
  const l = pieLayout(rows, size.width, size.height, spec.donut);
  const whole = pieRowWhole(rows);
  const n = rows.length;
  const active = focused && focus !== null ? Math.min(focus, n - 1) : null;
  // The lifted wedge: under the pointer, else the legend's, else the keyboard's.
  const hotAt = hot === null ? -1 : rows.findIndex((r) => r.key === hot);
  const lit = over ?? (hotAt >= 0 ? hotAt : active);
  const shown = over ?? active;
  const row = shown === null ? undefined : rows[shown];
  const wedge = shown === null ? undefined : l.wedges[shown];
  const anchor =
    wedge === undefined ? null : polar(l, (wedge.a0 + wedge.a1) / 2, (l.r + l.inner) / 2);
  const mark =
    row === undefined || anchor === null
      ? null
      : {
          source: over === null ? ('keyboard' as const) : ('pointer' as const),
          key: row.key,
          index: shown ?? 0,
          xCss: anchor.x,
          yCss: anchor.y,
          rows: [],
        };
  useReadout(tipRef, hostRef, mark === null ? null : { xCss: mark.xCss, yCss: mark.yCss }, null, [
    mark?.key,
    mark?.xCss,
  ]);
  const pick = (i: number, source: 'pointer' | 'keyboard', el: HTMLElement | null): void => {
    const r = rows[i];
    if (r === undefined) return;
    onPick?.({ keys: [r.key], gesture: 'click', source }, el);
  };
  const onKey = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (e.ctrlKey || e.metaKey || e.altKey || n === 0) return;
    const f = focus ?? 0;
    let next: number | null = null;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') next = Math.min(n - 1, f + 1);
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') next = Math.max(0, f - 1);
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = n - 1;
    else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      pick(f, 'keyboard', e.currentTarget);
      return;
    }
    if (next === null) return;
    e.preventDefault();
    setFocus(next);
  };
  const tipLines = row === undefined ? undefined : lines(row);
  return (
    <>
      <svg
        className={cx(styles['pieHits'])}
        viewBox={`0 0 ${String(size.width)} ${String(size.height)}`}
        aria-hidden="true"
        data-pie-hits=""
        data-lit={lit === null ? undefined : ''}
        onPointerLeave={() => {
          setOver(null);
          onHot?.(null);
        }}
      >
        {l.wedges.map((w, i) => {
          const r = rows[i];
          if (r === undefined || w.a1 <= w.a0 || lit !== i) return null;
          // The lit wedge's rim: the wedge standing out past the pie's edge, in its colour.
          return (
            <path
              key={`rim:${w.key}`}
              d={pathOf({ ...l, inner: l.r - 2, r: l.r + LIFT }, w)}
              className={cx(styles['pieRim'], wedgeColour(r))}
              data-pie-rim=""
            />
          );
        })}
        {l.wedges.map((w, i) => {
          const r = rows[i];
          if (r === undefined || w.a1 <= w.a0) return null;
          const keys = r.members === null ? [r.key] : r.members.map((m) => m.key);
          return (
            <path
              key={w.key}
              d={pathOf(l, w)}
              className={cx(styles['pieHit'], wedgeColour(r))}
              data-wedge-key={w.key}
              data-pattern={w.pattern}
              data-hover={over === i ? '' : undefined}
              data-lit={lit === i ? '' : undefined}
              data-focus={active === i ? '' : undefined}
              data-selected={keys.some((k) => selected.has(k)) ? '' : undefined}
              onPointerEnter={() => {
                setOver(i);
                onHot?.(r.key);
              }}
              onClick={(e) => {
                e.stopPropagation();
                pick(i, 'pointer', listRef.current);
              }}
            />
          );
        })}
      </svg>
      <div
        ref={listRef}
        id={id}
        role="listbox"
        tabIndex={0}
        aria-multiselectable="true"
        aria-label={t('pie.wedges', { title: spec.title, count: n })}
        {...(active === null ? {} : { 'aria-activedescendant': `${id}-${String(active)}` })}
        className={cx(styles['srOnly'])}
        data-escape-ladder=""
        data-pie-list=""
        onKeyDown={onKey}
        onFocus={() => {
          setFocused(true);
          setFocus((f) => f ?? 0);
        }}
        onBlur={() => {
          setFocused(false);
        }}
      >
        {rows.map((r, i) => (
          <div
            key={r.key}
            role="option"
            id={`${id}-${String(i)}`}
            aria-selected={
              r.members === null ? selected.has(r.key) : r.members.some((m) => selected.has(m.key))
            }
          >
            {optionText(spec, r, whole)}
          </div>
        ))}
      </div>
      <MarkTooltip
        ref={tipRef}
        mark={mark}
        row={row}
        unit={spec.unit}
        ghost={false}
        {...(row === undefined ? {} : { valueText: pieValueText(row, spec.unit) })}
        {...(tipLines === undefined ? {} : { lines: tipLines })}
      />
    </>
  );
});
