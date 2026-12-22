/**
 * The stub's notification policy (#764), in memory with versions, ids and conflicts as the server's.
 * It has no matcher: where rules go is what `answer` was given; without one, the routes with their
 * contact points and no rules. `lag` holds the version alerts follow back until it is set.
 */
import { nodeAt, sameTree } from '../../alerts/routing/change';
import { effectiveIn, aboveOf } from '../../alerts/routing/form';
import {
  PolicyConflictError,
  type ContactPointSummary,
  type NotificationPolicy,
  type PolicyRoute,
  type PolicySaveResult,
  type PolicyTree,
  type RoutingDestinations,
  type RoutingDestinationsRequest,
  type RoutingSimulateRequest,
  type RoutingSimulation,
} from '../types';

const BUILT_IN: PolicyTree = {
  groupBy: ['pulsus_rule_uid'],
  groupWait: '10s',
  groupInterval: '5m',
  repeatInterval: '4h',
  routes: [],
};

/** The tree with ids as the server's are: by the matchers from the root, equal siblings by order. */
export function withIds(t: PolicyTree): PolicyTree {
  const walk = (routes: readonly PolicyRoute[], key: string): PolicyRoute[] => {
    const seen = new Map<string, number>();
    return routes.map((r) => {
      const set = JSON.stringify((r.matchers ?? []).map((m) => m.name + m.op + m.value).sort());
      const n = seen.get(set) ?? 0;
      seen.set(set, n + 1);
      const id = `${key}/${set}${n === 0 ? '' : `#${String(n)}`}`;
      return {
        ...r,
        id,
        matchers: r.matchers ?? [],
        continue: r.continue ?? false,
        routes: walk(r.routes ?? [], id),
      };
    });
  };
  return { ...t, routes: walk(t.routes ?? [], 'r') };
}

type Answer = (req: RoutingDestinationsRequest) => Partial<RoutingDestinations>;
type Trace = (req: RoutingSimulateRequest) => Partial<RoutingSimulation>;

export class StubRouting {
  private tree: PolicyTree = BUILT_IN;
  private version = 0;
  private by = 'Local';
  /** The version alerts follow; null: the head at once. */
  lag: number | null = null;
  answer: Answer = () => ({});
  trace: Trace = () => ({});

  constructor(
    private readonly now: () => number,
    private readonly points: () => readonly ContactPointSummary[],
  ) {}

  /** Replaces the policy, as another session's save does. */
  reset(tree: PolicyTree, version = this.version + 1, by = 'Ada'): void {
    this.tree = structuredClone(tree);
    this.version = version;
    this.by = by;
  }

  get(): NotificationPolicy {
    return {
      policy: withIds(structuredClone(this.tree)),
      version: this.version,
      etag: String(this.version),
      routedVersion: this.lag ?? this.version,
      builtIn: this.version === 0,
      ...(this.version === 0
        ? {}
        : {
            updatedAt: new Date(this.now()).toISOString(),
            updatedBy: { kind: 'user', name: this.by },
          }),
    };
  }

  save(etag: string, tree: PolicyTree): PolicySaveResult {
    if (etag !== String(this.version)) throw new PolicyConflictError(this.get());
    if (sameTree(tree, this.tree)) return { policy: this.get(), changed: false };
    this.reset(tree, this.version + 1, 'Local');
    return { policy: this.get(), changed: true };
  }

  destinations(req: RoutingDestinationsRequest): RoutingDestinations {
    const tree = withIds(req.policy ?? this.tree);
    const points = this.points();
    const routes: RoutingDestinations['routes'] = [];
    const walk = (r: PolicyRoute, at: number[]): void => {
      const { receiver } = effectiveIn(aboveOf(tree, at), r);
      const p = points.find((x) => (receiver === null ? x.isDefault : x.uid === receiver));
      const nobody =
        p === undefined
          ? receiver === null
            ? 'no_default'
            : 'missing'
          : p.integrations.some((i) => !i.disabled)
            ? undefined
            : 'no_integration';
      routes.push({
        at,
        routeId: r.id ?? 'root',
        contactPoint: p === undefined ? null : { uid: p.uid, name: p.name },
        ...(nobody === undefined ? {} : { nobody }),
        certain: 0,
        possible: 0,
      });
      (r.routes ?? []).forEach((x, i) => {
        walk(x, [...at, i]);
      });
    };
    if (req.rule === undefined) walk(tree, []);
    const root = req.rule === undefined ? undefined : new Map(points.map((p) => [p.isDefault, p]));
    const def = root?.get(true);
    return {
      version: this.version,
      routedVersion: this.lag ?? this.version,
      draft: req.policy !== undefined,
      scope: 'all',
      routes,
      labels: [],
      moved: 0,
      mayMove: 0,
      nobody: 0,
      rules:
        req.rule === undefined
          ? []
          : [
              {
                uid: req.rule.uid ?? null,
                title: req.rule.title,
                labels: req.rule.labels,
                depends: [],
                now: [
                  {
                    at: [],
                    routeId: 'root',
                    routeName: '',
                    ownerOfOrigin: false,
                    certain: true,
                    contactPoint: def === undefined ? null : { uid: def.uid, name: def.name },
                    ...(def === undefined ? { nobody: 'no_default' as const } : {}),
                  },
                ],
              },
            ],
      ...this.answer(req),
    };
  }

  simulate(req: RoutingSimulateRequest): RoutingSimulation {
    return {
      version: this.version,
      draft: req.policy !== undefined,
      matches: [],
      trace: [
        { routeId: 'root', at: [], depth: 0, evaluated: true, matched: true, continue: false },
      ],
      inhibition: { scope: 'all', inhibitedBy: null, rules: [] },
      ...this.trace(req),
    };
  }

  /** The route at a place of the stored tree (tests). */
  route(...at: number[]): PolicyRoute | undefined {
    return nodeAt(this.get().policy, at);
  }
}
