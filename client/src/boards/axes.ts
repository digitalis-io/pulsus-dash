/**
 * A panel's stored value axes (board spec v24, the axes version, #408, T27 §6, T27-006): the rules
 * the client's validator shares with the server's (`server/internal/spec/validate.go` `axes`), the
 * axes a kind keeps on a kind change, and the seam's `AxisSpec` of a stored axis.
 */
import type { PanelAxes, PanelAxis, PanelVisKind } from '../api/types';
import type { AxisScale, AxisSpec } from '../engine/api';
import { listed } from './listed';

/** The largest |limit| (T27 §6: numbers finite, |v| ≤ 1e15). */
export const AXIS_LIMIT = 1e15;
/** The longest axis label, code points. */
export const AXIS_LABEL_MAX = 64;
const SCALE_KINDS = ['linear', 'log', 'symlog'];
const LOG_BASES = [2, 10];
export const AXIS_PLACEMENTS = ['auto', 'hidden'] as const;
/** An axis's members, in the server's order. */
export const AXIS_MEMBERS = [
  'scale',
  'softMin',
  'softMax',
  'min',
  'max',
  'label',
  'decimals',
  'placement',
] as const;

/**
 * Whether a stored scale is valid: `linear` alone; `log` with base 2 or 10; `symlog` with base 10
 * or none and a threshold that is finite, > 0 and ≤ 1e15, or none (1).
 */
export function axisScaleValid(s: NonNullable<PanelAxis['scale']>): boolean {
  if (!listed(SCALE_KINDS, s.kind)) return false;
  switch (s.kind) {
    case 'linear':
      return s.base === undefined && s.linearThreshold === undefined;
    case 'log':
      return s.base !== undefined && listed(LOG_BASES, s.base) && s.linearThreshold === undefined;
    case 'symlog': {
      const c = s.linearThreshold;
      return (
        (s.base === undefined || s.base === 10) &&
        (c === undefined || (Number.isFinite(c) && c > 0 && c <= AXIS_LIMIT))
      );
    }
    default:
      return false;
  }
}

/**
 * The stored axes `kind` keeps (T27 §6): line and bars all, a heatmap its left axis's scale, any
 * other kind none. Undefined when none is left.
 */
export function keepAxes(kind: PanelVisKind, axes: PanelAxes | undefined): PanelAxes | undefined {
  if (axes === undefined) return undefined;
  if (kind === 'line' || kind === 'bars') return axes;
  if (kind !== 'heatmap' || axes.left?.scale === undefined) return undefined;
  return { left: { scale: axes.left.scale } };
}

/** The seam's scale of a valid stored one (absent: linear). */
function scaleOf(s: PanelAxis['scale']): AxisScale {
  if (s === undefined || s.kind === 'linear') return { kind: 'linear' };
  if (s.kind === 'log') return { kind: 'log', base: s.base === 2 ? 2 : 10 };
  return { kind: 'symlog', linearThreshold: s.linearThreshold ?? 1 };
}

/** The seam's axes of a panel's valid stored ones (T27 §5): one `AxisSpec` per stored side. */
export function axisSpecs(axes: PanelAxes | undefined): AxisSpec[] {
  const out: AxisSpec[] = [];
  for (const side of ['left', 'right'] as const) {
    const a = axes?.[side];
    if (a === undefined) continue;
    out.push({
      side,
      scale: scaleOf(a.scale),
      softMin: a.softMin ?? null,
      softMax: a.softMax ?? null,
      min: a.min ?? null,
      max: a.max ?? null,
      label: a.label ?? '',
      decimals: a.decimals ?? null,
      ...(a.placement === undefined ? {} : { placement: a.placement }),
    });
  }
  return out;
}
