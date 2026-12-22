/** A route as its form holds it (#764 §4.1), and the settings it takes from the routes above. */
import type { PolicyRoute, PolicyTree } from '../../api/types';

export type Matcher = NonNullable<PolicyRoute['matchers']>[number];
export const OPS = ['=', '!=', '=~', '!~'] as const satisfies readonly Matcher['op'][];

/** One message per … ; `same`: as the route above, or the server's default at the root. */
export const GROUPS = ['same', 'incident', 'rule', 'labels', 'point', 'alert'] as const;
export type Group = (typeof GROUPS)[number];
const GROUP_BY: Readonly<Partial<Record<Group, readonly string[]>>> = {
  incident: ['@incident'],
  rule: ['pulsus_rule_uid'],
  point: [],
  alert: ['...'],
};

export interface RouteForm {
  readonly name: string;
  readonly matchers: readonly Matcher[];
  readonly continue: boolean;
  /** A contact point's uid; null: as above, or at the root the default contact point. */
  readonly receiver: string | null;
  readonly group: Group;
  /** The labels of `labels`, separated by commas. */
  readonly labels: string;
  readonly groupWait: string;
  readonly groupInterval: string;
  readonly repeatInterval: string;
}

const BLANK = {
  name: '',
  matchers: [],
  continue: false,
  receiver: null,
  groupWait: '',
  groupInterval: '',
  repeatInterval: '',
};

/** The timings in the order the form shows them. */
export const TIMINGS = ['groupWait', 'groupInterval', 'repeatInterval'] as const;

export function groupOf(groupBy: readonly string[] | undefined): Group {
  if (groupBy === undefined) return 'same';
  const g = GROUPS.find((x) => GROUP_BY[x]?.join('\n') === groupBy.join('\n'));
  // An empty name in the list reads as an empty list once joined.
  return g === undefined || (g === 'point' && groupBy.length > 0) ? 'labels' : g;
}

export function formOf(r: PolicyRoute): RouteForm {
  const group = groupOf(r.groupBy);
  return {
    ...BLANK,
    ...r,
    group,
    labels: group === 'labels' ? (r.groupBy ?? []).join(', ') : '',
  };
}

/** A new route: one empty matcher, one message per incident. */
export const newForm = (): RouteForm => ({
  ...formOf({ groupBy: ['@incident'] }),
  matchers: [{ name: '', op: '=', value: '' }],
});

const orAbsent = (s: string): string | undefined => (s.trim() === '' ? undefined : s.trim());

/** The members the form writes; undefined is an absent one. */
export function membersOf(f: RouteForm, root: boolean): Record<string, unknown> {
  const labels = f.labels.split(/[\s,]+/).filter((x) => x !== '');
  return {
    ...(root
      ? {}
      : { name: f.name === '' ? undefined : f.name, matchers: f.matchers, continue: f.continue }),
    receiver: f.receiver ?? undefined,
    // Without a label the server refuses it: an empty list would mean one message per contact point.
    groupBy: f.group === 'labels' ? (labels.length === 0 ? [''] : labels) : GROUP_BY[f.group],
    ...Object.fromEntries(TIMINGS.map((k) => [k, orAbsent(f[k])])),
  };
}

/** A route's settings in effect at a place: its own, else those above, else the server's defaults. */
export interface Effective {
  /** null: the default contact point. */
  readonly receiver: string | null;
  readonly groupBy: readonly string[];
  readonly ownerOfOrigin: boolean;
  readonly groupWait: string;
  readonly groupInterval: string;
  readonly repeatInterval: string;
}

const DEFAULTS: Effective = {
  receiver: null,
  groupBy: ['alertname'],
  ownerOfOrigin: false,
  groupWait: '10s',
  groupInterval: '5m',
  repeatInterval: '4h',
};

/** A route's own settings over those above it. */
export const effectiveIn = (e: Effective, r: PolicyRoute): Effective => ({ ...e, ...r });

/** The settings above the route at `at` (the defaults above the root). */
export function aboveOf(tree: PolicyTree, at: readonly number[]): Effective {
  let e = DEFAULTS;
  let n: PolicyRoute | undefined = tree;
  for (const i of at) {
    if (n === undefined) break;
    e = effectiveIn(e, n);
    n = n.routes?.[i];
  }
  return e;
}
