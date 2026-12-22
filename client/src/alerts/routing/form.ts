/** A route as its form holds it (#764 §4.1), and the settings it takes from the routes above. */
import type { PolicyRoute, PolicyTree } from '../../api/types';

export type Matcher = NonNullable<PolicyRoute['matchers']>[number];
export const OPS = ['=', '!=', '=~', '!~'] as const satisfies readonly Matcher['op'][];

/** One message per … ; `same`: as the route above, or the server's default at the root. */
export const GROUPS = ['same', 'incident', 'rule', 'labels', 'point', 'alert'] as const;
export type Group = (typeof GROUPS)[number];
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
  return groupBy === undefined ? 'incident' : 'same';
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
  ...formOf({}),
  matchers: [{ name: '', op: '=', value: '' }],
});

/** The members the form writes; undefined is an absent one. */
export function membersOf(f: RouteForm, root: boolean): Record<string, unknown> {
  return { form: f, root };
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
  groupBy: [],
  ownerOfOrigin: false,
  groupWait: '10s',
  groupInterval: '5m',
  repeatInterval: '4h',
};

/** A route's own settings over those above it. */
export const effectiveIn = (e: Effective, r: PolicyRoute): Effective => ({ ...e, ...r });

/** The settings above the route at `at` (the defaults above the root). */
export function aboveOf(tree: PolicyTree, at: readonly number[]): Effective {
  return at.length > 9 ? effectiveIn(DEFAULTS, tree) : DEFAULTS;
}
