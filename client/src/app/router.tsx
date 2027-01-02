/**
 * Routes on React Router data mode (ADR-0017): code-based routes, loaders and `lazy`, client only.
 * Loaders gate rendering on the session, reject unknown tenants and `replace()` non-canonical
 * search to its canonical form (IA-022, T08-005), so no extra history entry is added.
 */
import { queryOptions, type QueryClient } from '@tanstack/react-query';
import {
  createBrowserRouter,
  createMemoryRouter,
  data,
  Outlet,
  replace,
  type DataRouter,
  type LoaderFunctionArgs,
  type RouteObject,
} from 'react-router';
import { alertRuleQuery } from '../alerts/ruleQuery';
import type { Api } from '../api/Api';
import { isApiError } from '../api/types';
import { t } from '../i18n/start';
import { cx } from '../kit/cx';
import { needs } from '../pages/Needs';
import { NotFoundPage, ShellNotFoundPage } from '../pages/NotFoundPage';
import pages from '../pages/pages.module.css';
import { AppShell } from '../shell/AppShell';
import type { Clock } from '../state/clock';
import { contextSearchString, DEFAULT_CONTEXT, normalisedSearch } from '../state/contextSearch';
import { normalisedExploreSearch } from '../state/exploreParams';
import { normalisedLogsSearch } from '../state/logsParams';
import { AlertLinkFailed } from './AlertLinkFailed';
import {
  alertLinkList,
  alertLinkPage,
  alertsOfLink,
  compactLink,
  fullLink,
  type AlertLink,
} from './alertLinks';
import { RouteErrorPage } from './RouteErrorPage';
import { routeModules } from './routeModules';
import type { RangeStore } from '../data/rangeStore';

/** A board page and an alert event's (#792): their first open sets the time (plan #64 §4.6). */
const OWN_TIME_PATH = /^\/t\/[^/]+\/(?:board\/[^/]+|alerts\/history\/[^/]+\/[^/]+\/[^/]+)$/;

export interface RouterDeps {
  api: Api;
  queryClient: QueryClient;
  clock: Clock;
  timeZone: string;
  /** The page's range store (#304); absent: the providers make one on `api`. */
  rangeStore?: RangeStore;
  /**
   * Called with each navigation's pathname as it starts (#649): by the tenant loader before the
   * session resolves, and by the chart routes' loaders (the board, Explore › Metrics), which run on
   * a navigation inside the tenant too. The app's chart route warm-up (`chartWarmup.ts`), which
   * acts once per page. Absent: nothing (tests).
   */
  warmRoute?: (pathname: string) => void;
}

export type RouterHistory = { kind: 'browser' } | { kind: 'memory'; initialEntries: string[] };

// retry: false: a failed session shows the error page at once with an explicit, keyboard-reachable
// Retry; other queries keep the QueryClient default (retry: 1).
export const sessionQuery = (api: Api) =>
  queryOptions({
    queryKey: ['session'],
    queryFn: ({ signal }) => api.getSession(signal),
    staleTime: Infinity,
    retry: false,
  });

function BootFallback() {
  return <div aria-busy="true" />;
}

/** Shown while a message's link finds its page (#795): somebody was paged, so it says so. */
function OpeningLink() {
  return (
    <main className={cx(pages['standalone'])} aria-busy="true">
      <p role="status" className={cx(pages['muted'])}>
        {t('alertLink.opening')}
      </p>
    </main>
  );
}

export function createRoutes(deps: RouterDeps): RouteObject[] {
  const { api, queryClient, clock, timeZone } = deps;
  const env = () => ({ nowMs: clock.anchor(), timeZone });
  // Cached for the page's lifetime; `removeQueries` (Retry) drops it.
  const session = () => queryClient.query({ ...sessionQuery(api), staleTime: 'static' });

  /**
   * Replaces a message's link with its page. The rule is read for its tenant; its own page reuses it. When
   * the alert can't be read, it answers with the rule's page, which `AlertLinkFailed` offers.
   */
  const openAlert = async (link: AlertLink | null, signal: AbortSignal): Promise<string> => {
    if (link === null) throw data(null, { status: 404 });
    // A rule that cannot be read has its page too: it says why.
    const read = queryClient.query(alertRuleQuery(api, link.uid)).catch(() => null);
    // Whose data is restricted reads no history: the rule's page says so.
    const find = alertsOfLink(api, link, clock.now(), signal).catch((e: unknown) =>
      isApiError(e, 'scopeDenied') ? null : 'failed',
    );
    const [s, rule, alerts] = await Promise.all([session(), read, find]);
    if (alerts === 'failed') return alertLinkPage(s, link, rule, null, env());
    // Read for its tenant alone: the rule's own page, opened later, reads it as it is by then.
    if (alerts !== null) queryClient.removeQueries({ queryKey: ['alertRule', link.uid] });
    throw replace(alertLinkPage(s, link, rule, alerts, env()));
  };

  return [
    {
      id: 'root',
      Component: Outlet,
      HydrateFallback: BootFallback,
      ErrorBoundary: RouteErrorPage,
      children: [
        {
          id: 'index',
          index: true,
          loader: async () => {
            const s = await session();
            throw replace(`/t/${s.defaultTenant}/boards${contextSearchString(DEFAULT_CONTEXT)}`);
          },
        },
        // The addresses in alert messages (#795, `alertLinks.ts`), sent ones included: each is replaced
        // with the page it opens, in the rule's tenant.
        {
          id: 'alertLink',
          path: 'alerting/rules/:uid',
          loader: ({ request, params }: LoaderFunctionArgs) =>
            openAlert(
              fullLink(params['uid'] ?? '', new URL(request.url).searchParams),
              request.signal,
            ),
          HydrateFallback: OpeningLink,
          Component: AlertLinkFailed,
        },
        {
          id: 'alertPushLink',
          path: 'a/:uid/:fp/:window',
          loader: ({ request, params }: LoaderFunctionArgs) =>
            openAlert(
              compactLink(params['uid'] ?? '', params['fp'] ?? '', params['window'] ?? ''),
              request.signal,
            ),
          HydrateFallback: OpeningLink,
          Component: AlertLinkFailed,
        },
        {
          id: 'alertListLink',
          path: 'alerts/rules',
          loader: async () => {
            throw replace(alertLinkList(await session(), env()));
          },
          HydrateFallback: OpeningLink,
        },
        {
          id: 'tenant',
          path: 't/:tenant',
          Component: AppShell,
          loader: async ({ request, params, url: { hash } }: LoaderFunctionArgs) => {
            // Beside the session, not after it: a chart route's language and engine (#649). The
            // chart routes' own loaders call it too, for navigations that reuse this loader; the
            // warm-up runs once per page.
            deps.warmRoute?.(new URL(request.url).pathname);
            const s = await session();
            if (!s.tenants.some((t) => t.slug === params['tenant'])) {
              throw data(null, { status: 404 });
            }
            const url = new URL(request.url);
            // A board link without a time is left to the board, which opens on its saved time, and an
            // alert event's to its page, which shows the event whole
            // (plan #64 §4.6, A.8): normalising here would set the default window first.
            const p = url.searchParams;
            if (OWN_TIME_PATH.test(url.pathname) && !p.has('from') && !p.has('to')) return null;
            const n = normalisedSearch(url.search, env());
            if (n !== null) throw replace(url.pathname + n + hash);
            return null;
          },
          children: [
            {
              id: 'tenantIndex',
              index: true,
              loader: ({ request, params }: LoaderFunctionArgs) => {
                const url = new URL(request.url);
                const search = normalisedSearch(url.search, env()) ?? url.search;
                throw replace(`/t/${params['tenant'] ?? ''}/boards${search}`);
              },
            },
            {
              id: 'boards',
              path: 'boards',
              lazy: () => routeModules.boards().then((m) => ({ Component: m.BoardsPage })),
            },
            {
              id: 'deletedBoards',
              path: 'deleted-boards',
              lazy: () =>
                routeModules.deletedBoards().then((m) => ({
                  Component: needs('board.write', 'role.editor', 'boards.deleted', m.DeletedBoards),
                })),
            },
            {
              id: 'board',
              path: 'board/:uid',
              // The chart route's own warm-up (#649): the tenant loader is not run again on a
              // navigation inside the tenant (Boards → a board), this one is.
              loader: ({ request }: LoaderFunctionArgs) => {
                deps.warmRoute?.(new URL(request.url).pathname);
                return null;
              },
              // The grid chunk starts as the route's module arrives (#652), well before the board
              // answers, so the board's first render with data mounts its panels directly.
              lazy: () =>
                routeModules.board().then((m) => {
                  m.preloadBoardGrid().catch(() => undefined);
                  return { Component: m.BoardPage };
                }),
            },
            {
              id: 'boardHistory',
              path: 'board/:uid/history/*',
              lazy: () => routeModules.boardHistory().then((m) => ({ Component: m.HistoryPages })),
            },
            {
              id: 'metrics',
              path: 'query/promql',
              // The explore keys `q`, `vis`, `rate` in canonical form (plan #63 §3.5).
              loader: ({ request, url: { hash } }: LoaderFunctionArgs) => {
                const url = new URL(request.url);
                // As the board route's (#649): a navigation inside the tenant warms here.
                deps.warmRoute?.(url.pathname);
                const n = normalisedExploreSearch(url.search, env());
                if (n !== null) throw replace(url.pathname + n + hash);
                return null;
              },
              lazy: () => routeModules.metrics().then((m) => ({ Component: m.PromPage })),
            },
            {
              id: 'logs',
              path: 'query/logql',
              // The logs keys `q`, `dir`, `wrap` in canonical form (plan #66 Part C §3.1).
              loader: ({ request, url: { hash } }: LoaderFunctionArgs) => {
                const url = new URL(request.url);
                const n = normalisedLogsSearch(url.search, env());
                if (n !== null) throw replace(url.pathname + n + hash);
                return null;
              },
              lazy: () => routeModules.logs().then((m) => ({ Component: m.LogsPage })),
            },
            // The four pages of traces, which the route's own module tells apart (IA-022).
            {
              id: 'traces',
              path: 'query/traceql/*',
              lazy: () => routeModules.traces().then((m) => ({ Component: m.TracePages })),
            },
            // Alerts › Rules and the rule editor (#528 §3.5, ADR-0017): no query text in these URLs
            // (T09); Explore's Create alert hands its query over in navigation state.
            {
              id: 'alertRules',
              path: 'alerts/rules',
              lazy: () => routeModules.alertRules().then((m) => ({ Component: m.RulesPage })),
            },
            {
              id: 'alertRuleNew',
              path: 'alerts/rules/new',
              lazy: () =>
                routeModules.alertRule().then((m) => ({
                  Component: needs(
                    'alert.rule.write',
                    'role.editor',
                    'nav.rules',
                    m.RuleEditorPage,
                  ),
                })),
            },
            {
              id: 'alertRule',
              path: 'alerts/rules/:uid',
              lazy: () => routeModules.alertRule().then((m) => ({ Component: m.RuleEditorPage })),
            },
            // Alerts › History (#792): its filters are `state`, `severity`, `rule`, `label` and `q`.
            {
              id: 'alertHistory',
              path: 'alerts/history',
              lazy: () => routeModules.alertHistory().then((m) => ({ Component: m.HistoryPage })),
            },
            {
              id: 'alertEvent',
              path: 'alerts/history/:rule/:instance/:at',
              lazy: () => routeModules.alertEvent().then((m) => ({ Component: m.EventPage })),
            },
            // Alerts › Contact points and their editor (#763 §4.1). `new` is a create.
            {
              id: 'contactPoints',
              path: 'alerts/contact-points',
              lazy: () =>
                routeModules.contactPoints().then((m) => ({
                  Component: needs(
                    'alert.contact.read',
                    'role.editor',
                    'nav.contactPoints',
                    m.ContactPointsPage,
                  ),
                })),
            },
            {
              id: 'contactPointNew',
              path: 'alerts/contact-points/new',
              lazy: () =>
                routeModules.contactPoint().then((m) => ({
                  Component: needs(
                    'alert.contact.write',
                    'role.admin',
                    'nav.contactPoints',
                    m.ContactPointEditorPage,
                  ),
                })),
            },
            {
              id: 'contactPoint',
              path: 'alerts/contact-points/:uid',
              lazy: () =>
                routeModules.contactPoint().then((m) => ({
                  Component: needs(
                    'alert.contact.read',
                    'role.editor',
                    'nav.contactPoints',
                    m.ContactPointEditorPage,
                  ),
                })),
            },
            // Alerts › Silences: the list; `new` (`?copy=`) and one by its uid are the form.
            {
              id: 'silences',
              path: 'alerts/silences',
              lazy: () => routeModules.silences().then((m) => ({ Component: m.SilencesPage })),
            },
            ...(['new', ':uid'] as const).map((path) => ({
              id: path === 'new' ? 'silenceNew' : 'silenceEdit',
              path: `alerts/silences/${path}`,
              lazy: () =>
                routeModules.silenceForm().then((m) => ({
                  Component: needs(
                    'alert.silence',
                    'role.responder',
                    'nav.silences',
                    m.SilenceFormPage,
                  ),
                })),
            })),
            // Alerts › Routing (#764): `?rule=` fills Try it, `?route=` focuses a route.
            {
              id: 'routing',
              path: 'alerts/routing',
              lazy: () =>
                routeModules.routing().then((m) => ({
                  Component: needs(
                    'alert.policy.read',
                    'role.editor',
                    'nav.routing',
                    m.RoutingPage,
                  ),
                })),
            },
            {
              id: 'admin',
              path: 'admin',
              lazy: () =>
                routeModules.admin().then((m) => ({
                  Component: needs('user.manage', 'role.admin', 'nav.admin', m.AdminPage),
                })),
            },
            {
              id: 'users',
              path: 'admin/users',
              lazy: () =>
                routeModules.users().then((m) => ({
                  Component: needs('user.manage', 'role.admin', 'nav.users', m.UsersPage),
                })),
            },
            // Who changed what (#992): its filters and the open entry are in the address (`useAuditParams`).
            {
              id: 'audit',
              path: 'admin/audit',
              lazy: () =>
                routeModules.audit().then((m) => ({
                  Component: needs('audit.read', 'role.admin', 'nav.audit', m.AuditPage),
                })),
            },
            // The chart and widget galleries and the LogQL editor and log stream harnesses: dev and stub builds only. The condition is inline, so Vite's
            // static replacement lets Rollup drop the branch and its chunk from `http` builds.
            // The backtest drag harness of bench:backtest-drag and e2e:backtest-pool-isolation
            // (#673): the Vite dev server only, never a build (stub builds included).
            ...(import.meta.env.DEV
              ? [
                  {
                    id: 'backtestDrag',
                    path: 'dev/backtest-drag',
                    lazy: () =>
                      import('../dev/BacktestDragHarness').then((m) => ({
                        Component: m.BacktestDragHarness,
                      })),
                  },
                ]
              : []),
            ...(import.meta.env.DEV || import.meta.env.VITE_API_MODE !== 'http'
              ? [
                  {
                    id: 'gallery',
                    path: 'dev/gallery',
                    lazy: () =>
                      import('../dev/GalleryPage').then((m) => ({ Component: m.GalleryPage })),
                  },
                  // The state timeline gallery of golden:interim-gallery and its bench (#170).
                  {
                    id: 'stateGallery',
                    path: 'dev/states',
                    lazy: () =>
                      import('../dev/StateGalleryPage').then((m) => ({
                        Component: m.StateGalleryPage,
                      })),
                  },
                  // The histogram gallery of golden:interim-gallery and e2e:hist-inspect (#208).
                  {
                    id: 'histogramGallery',
                    path: 'dev/histograms',
                    lazy: () =>
                      import('../dev/HistogramGalleryPage').then((m) => ({
                        Component: m.HistogramGalleryPage,
                      })),
                  },
                  // The widget gallery of golden:widget-gallery (plan #198 Part 3b §2).
                  {
                    id: 'widgetGallery',
                    path: 'dev/widgets',
                    lazy: () =>
                      import('../dev/WidgetGalleryPage').then((m) => ({
                        Component: m.WidgetGalleryPage,
                      })),
                  },
                  // The geomap gallery of golden:gallery and bench:geomap-markers (plan #234 Part 3).
                  {
                    id: 'geoGallery',
                    path: 'dev/geo',
                    lazy: () =>
                      import('../dev/GeoGalleryPage').then((m) => ({
                        Component: m.GeoGalleryPage,
                      })),
                  },
                  // The table gallery and bench:table-dom (#414).
                  {
                    id: 'tableGallery',
                    path: 'dev/tables',
                    lazy: () =>
                      import('../dev/TableGalleryPage').then((m) => ({
                        Component: m.TableGalleryPage,
                      })),
                  },
                  // The bar gauge gallery, its goldens and bench:frame-gallery's bargauge-2000 (#415).
                  {
                    id: 'gaugeGallery',
                    path: 'dev/bargauge',
                    lazy: () =>
                      import('../dev/BargaugeGalleryPage').then((m) => ({
                        Component: m.BargaugeGalleryPage,
                      })),
                  },
                  // The gauge and bullet gallery, its goldens and bench:frame-gallery's gauge-64 (#431).
                  {
                    id: 'gaugeTileGallery',
                    path: 'dev/gauges',
                    lazy: () =>
                      import('../dev/GaugeGalleryPage').then((m) => ({
                        Component: m.GaugeGalleryPage,
                      })),
                  },
                  // The LogQL editor harness of the editor benches (plan #66 Part A §3.12).
                  {
                    id: 'logqlBench',
                    path: 'dev/logql-editor',
                    lazy: () =>
                      import('../dev/LogQLEditorBenchPage').then((m) => ({
                        Component: m.LogQLEditorBenchPage,
                      })),
                  },
                  // The log stream harness of e2e:log-stream and bench:log-scroll (plan #66 Part B, B.2).
                  {
                    id: 'logStreamBench',
                    path: 'dev/log-stream',
                    lazy: () =>
                      import('../dev/LogStreamBenchPage').then((m) => ({
                        Component: m.LogStreamBenchPage,
                      })),
                  },
                ]
              : []),
            { id: 'tenantNotFound', path: '*', Component: ShellNotFoundPage },
          ],
        },
        { id: 'notFound', path: '*', Component: NotFoundPage },
      ],
    },
  ];
}

export function createAppRouter(deps: RouterDeps, h: RouterHistory): DataRouter {
  const routes = createRoutes(deps);
  return h.kind === 'browser'
    ? createBrowserRouter(routes)
    : createMemoryRouter(routes, { initialEntries: h.initialEntries });
}
