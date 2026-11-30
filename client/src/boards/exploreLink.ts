/**
 * A panel's "Open in Explore" link (plan #64 §3.5). A PromQL panel links to the server's substituted
 * text of its current key's own response (`planned.expanded`, before the rate rewrite): its board
 * variables and its `$__interval` / `$__rate_interval` at the panel's step, with the board's window.
 * Without that response there is no link. A LogQL panel links the server's substituted text of its
 * current answer to Explore › Logs (plan #67 §2), and has no link without one. Both carry the
 * board's label filters, which Explore applies (#193).
 */
import type { DataPanelSpec, LabelFilter } from '../api/types';
import type { VisKind } from '../engine/api';
import { contextSearchString, type ContextSearch } from '../state/contextSearch';
import { primaryQuery } from './panelQueries';

export function exploreHref(
  tenant: string,
  panel: DataPanelSpec,
  search: ContextSearch,
  expanded: string | null,
  filters: readonly LabelFilter[] = [],
): string | null {
  if (expanded === null) return null;
  const k = panel.vis.kind;
  // Logs and the kinds Explore does not draw (pie, #173 Part 1; table and bar gauge, #414; gauge
  // and bullet, #430) open on Auto; a bar chart opens Explore's bar chart (#173 Part 3b).
  const vis =
    k === 'logs' ||
    k === 'pie' ||
    k === 'table' ||
    k === 'bargauge' ||
    k === 'gauge' ||
    k === 'bullet'
      ? 'auto'
      : k;
  return exploreHrefFor(tenant, primaryQuery(panel).lang, vis, search, expanded, filters);
}

/**
 * Explore's address for a query in the Context (also the Inspector's Explore pivot, T25 §4.3):
 * Explore › Logs for LogQL, else Explore › Metrics with `vis` (none for `auto`).
 */
export function exploreHrefFor(
  tenant: string,
  lang: 'promql' | 'logql',
  vis: VisKind | 'auto',
  search: ContextSearch,
  text: string,
  filters: readonly LabelFilter[] = [],
): string {
  // The board's filters in URL order (`f` sorts before `q`, as `writeExploreParams` keeps it):
  // Explore applies them (#193, T25-010).
  const time =
    contextSearchString(search) +
    filters.map((f) => `&f=${encodeURIComponent(`${f.key}=${f.value}`)}`).join('');
  if (lang === 'logql') return `/t/${tenant}/explore/logs${time}&q=${encodeURIComponent(text)}`;
  const v = vis === 'auto' ? '' : `&vis=${vis}`;
  return `/t/${tenant}/explore/metrics${time}&q=${encodeURIComponent(text)}${v}`;
}
