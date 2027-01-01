/**
 * Which panels are widgets, without a query, and which have data. Beside `spec.ts`, which knows the options and with them all
 * rules of a board: each page asks this, and only boards need those.
 */
import type {
  DataPanelSpec,
  PanelSpec,
  PanelVisKind,
  WidgetKind,
  WidgetPanelSpec,
} from '../api/types';

/** The kinds without a query (the Go `widgetKinds`). */
export const WIDGET_KINDS: ReadonlySet<PanelVisKind> = new Set<PanelVisKind>([
  'text',
  'clock',
  'boardList',
]);

/** Whether `kind` is a widget kind. */
export function isWidgetKind(kind: PanelVisKind): kind is WidgetKind {
  return WIDGET_KINDS.has(kind);
}

export function isWidgetPanel(p: PanelSpec): p is WidgetPanelSpec {
  return isWidgetKind(p.vis.kind);
}

export function isDataPanel(p: PanelSpec): p is DataPanelSpec {
  return !isWidgetKind(p.vis.kind);
}
