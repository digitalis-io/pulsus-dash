/**
 * The stub's notification policy (#764), in memory with versions, ids and conflicts as the server's.
 * It has no matcher: where rules go is what `answer` was given; without one, the routes with their
 * contact points and no rules. `lag` holds the version alerts follow back until it is set.
 */
import { nodeAt, sameTree } from '../../alerts/routing/change';
import { effectiveIn, aboveOf } from '../../alerts/routing/form';
import {
  PolicyConflictError,
  ApiError,
  type ContactPointSummary,
  type FieldError,
  type NotificationPolicy,
  type PolicyImport,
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
  const of = (ms: PolicyRoute['matchers']): string[] =>
    (ms ?? []).map((m) => m.name + m.op + m.value).sort();
  const inhibitRules = t.inhibitRules?.map((r) => ({
    ...r,
    id: JSON.stringify([of(r.sourceMatchers), of(r.targetMatchers), [...(r.equal ?? [])].sort()]),
  }));
  return {
    ...t,
    routes: walk(t.routes ?? [], 'r'),
    ...(inhibitRules === undefined ? {} : { inhibitRules }),
  };
}

const NAME = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const DURATION = /^(\d+(y|w|d|h|ms|m|s))+$/;

/** Refuses what the server does of a form left unfinished: names, durations and grouping labels. */
function check(tree: PolicyTree, prefix: string): void {
  const fields: FieldError[] = [];
  const refuse = (pointer: string, messageKey: string): void => {
    fields.push({ pointer, messageKey });
  };
  const walk = (r: PolicyRoute, at: string): void => {
    r.matchers?.forEach((m, i) => {
      if (!NAME.test(m.name)) refuse(`${at}/matchers/${String(i)}/name`, 'policy.matcher.name');
    });
    const special = r.groupBy?.length === 1 && ['...', '@incident'].includes(r.groupBy[0] ?? '');
    if (!special && r.groupBy?.some((l) => !NAME.test(l)) === true) {
      refuse(`${at}/groupBy`, 'policy.group_by.invalid');
    }
    for (const k of ['groupWait', 'groupInterval', 'repeatInterval'] as const) {
      const v = r[k];
      if (v !== undefined && !DURATION.test(v)) refuse(`${at}/${k}`, 'policy.duration.invalid');
    }
    r.routes?.forEach((x, i) => {
      walk(x, `${at}/routes/${String(i)}`);
    });
  };
  walk(tree, prefix);
  if (fields.length > 0) throw new ApiError('invalid', 'invalid notification policy', { fields });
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
    check(tree, '');
    if (sameTree(tree, this.tree)) return { policy: this.get(), changed: false };
    this.reset(tree, this.version + 1, 'Local');
    return { policy: this.get(), changed: true };
  }

  export(): string {
    return JSON.stringify(this.tree, null, 2);
  }

  /** Of YAML it reads what is JSON too, which its export is; keys it does not know are left out. */
  import(yaml: string): PolicyImport {
    const refuse = (messageKey: string, pointer = '', line = 1): never => {
      throw new ApiError('invalid', 'not a policy', { fields: [{ pointer, messageKey, line }] });
    };
    let doc: PolicyTree & Record<string, unknown>;
    try {
      doc = JSON.parse(yaml) as typeof doc;
    } catch {
      return refuse('policy.import.yaml');
    }
    const lines = yaml.split('\n');
    const uids = this.points().map((p) => p.uid);
    const known = (r: PolicyRoute, at: string): void => {
      const { receiver } = r;
      if (receiver !== undefined && !uids.includes(receiver)) {
        const line = lines.findIndex((l) => l.includes(`"${receiver}"`)) + 1;
        refuse('policy.import.receiver_unknown', `${at}/receiver`, line);
      }
      r.routes?.forEach((x, i) => {
        known(x, `${at}/routes/${String(i)}`);
      });
    };
    known(doc, '');
    const { global, templates, ...tree } = doc;
    const ignored = Object.entries({ global, templates }).flatMap(([k, v]) => (v ? [k] : []));
    const ids = (t: PolicyTree): Map<string, string> => {
      const out = new Map([['root', JSON.stringify({ ...t, routes: [] })]]);
      const walk = ({ id = '', routes = [], ...own }: PolicyRoute): void => {
        out.set(id, JSON.stringify(own));
        routes.forEach(walk);
      };
      withIds(t).routes?.forEach(walk);
      return out;
    };
    const names = (t: PolicyTree) =>
      new Map((t.inhibitRules ?? []).map((r) => [r.name ?? '', JSON.stringify(r)]));
    const diff = (a: Map<string, string>, b: Map<string, string>) => ({
      added: [...b.keys()].filter((k) => !a.has(k)),
      removed: [...a.keys()].filter((k) => !b.has(k)),
      changed: [...b.keys()].filter((k) => a.has(k) && a.get(k) !== b.get(k)),
    });
    return {
      dryRun: true,
      policy: { ...this.get(), policy: withIds(tree) },
      changed: !sameTree(tree, this.tree),
      version: this.version,
      diff: {
        routes: diff(ids(this.tree), ids(tree)),
        inhibitRules: diff(names(this.tree), names(tree)),
      },
      ignored,
      receivers: [],
    };
  }

  destinations(req: RoutingDestinationsRequest): RoutingDestinations {
    if (req.policy !== undefined) check(req.policy, '/policy');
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
    if (req.policy !== undefined) check(req.policy, '/policy');
    return {
      version: this.version,
      draft: req.policy !== undefined,
      matches: [],
      trace: [
        { routeId: 'root', at: [], depth: 0, evaluated: true, matched: true, continue: false },
      ],
      inhibition: { scope: 'all', inhibitedBy: null, rules: [] },
      silencedBy: [],
      ...this.trace(req),
    };
  }

  /** The route at a place of the stored tree (tests). */
  route(...at: number[]): PolicyRoute | undefined {
    return nodeAt(this.get().policy, at);
  }
}
