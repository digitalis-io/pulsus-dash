/**
 * A line's crosshair tooltip (T27-016, board spec v32, #583): the stored `vis.options.tooltip`
 * resolved over the default, and the tooltip a spec asks for. The default (`all`, `desc`) is the
 * tooltip of every chart before v32, so a spec without the member reads as it did.
 */
import type { VisOptions } from '../api/types';
import type { TooltipSpec, VisSpec } from '../engine/api';

/** Every row, highest value first: the tooltip of every kind and of a line with nothing stored. */
export const TOOLTIP_DEFAULT: TooltipSpec = Object.freeze({ mode: 'all', sort: 'desc' });

/** The stored options over the default; null when `o.tooltip` is absent. */
export function resolveTooltip(o: VisOptions | undefined): TooltipSpec | null {
  const t = o?.tooltip;
  if (t === undefined) return null;
  return { mode: t.mode ?? TOOLTIP_DEFAULT.mode, sort: t.sort ?? TOOLTIP_DEFAULT.sort };
}

/** A line spec's `tooltip ?? TOOLTIP_DEFAULT`; every other kind `TOOLTIP_DEFAULT`. */
export function tooltipOf(spec: VisSpec): TooltipSpec {
  return spec.kind === 'line' ? (spec.tooltip ?? TOOLTIP_DEFAULT) : TOOLTIP_DEFAULT;
}

/**
 * `spec` without its host-only `tooltip` (T27-016): what `ChartFrame` sends a renderer, so a
 * tooltip change is never a layout input. `spec` itself when it has none.
 */
export function withoutTooltip<T extends { readonly tooltip?: unknown }>(spec: T): T {
  if (spec.tooltip === undefined) return spec;
  return Object.fromEntries(Object.entries(spec).filter(([k]) => k !== 'tooltip')) as T;
}
