import { logDecoder } from '../api/http/logDecoder';

/** Route module importers, shared by the router's `lazy` and by preloading on hover and focus. */
export const routeModules = {
  boards: () => import('../pages/boards/BoardsPage'),
  deletedBoards: () => import('../pages/boards/DeletedBoards'),
  board: () => import('../pages/board/BoardPage'),
  boardHistory: () => import('../pages/board/history/HistoryPages'),
  metrics: () => import('../pages/explore/prom/PromPage'),
  logs: () => {
    // The page's first answer needs it; a request asks for it again if this fails.
    logDecoder.load().catch(() => undefined);
    return import('../pages/explore/LogsPage');
  },
  traces: () => import('../pages/traces/TracePages'),
  admin: () => import('../pages/admin/AdminPage'),
  users: () => import('../pages/admin/UsersPage'),
  audit: () => import('../pages/admin/audit/AuditPage'),
  alertRules: () => import('../pages/alerts/RulesPage'),
  alertRule: () => import('../pages/alerts/RuleEditorPage'),
  alertEvent: () => import('../pages/alerts/history/EventPage'),
  alertHistory: () => import('../pages/alerts/history/HistoryPage'),
  contactPoints: () => import('../pages/alerts/contacts/ContactPointsPage'),
  contactPoint: () => import('../pages/alerts/contacts/ContactPointEditorPage'),
  silences: () => import('../pages/alerts/silences/SilencesPage'),
  silenceForm: () => import('../pages/alerts/silences/SilenceFormPage'),
  routing: () => import('../pages/alerts/routing/RoutingPage'),
} as const;

export type RouteModuleId = keyof typeof routeModules;

/** Starts loading a route module. Rejection is swallowed here; the route's `lazy` surfaces it. */
export function preloadRoute(id: RouteModuleId): void {
  routeModules[id]().catch(() => undefined);
}
