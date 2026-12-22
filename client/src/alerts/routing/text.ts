/** What the routing screen says about a route, a contact point or a destination (#764 §4.1). */
import type {
  ContactPointSummary,
  Destination,
  NotificationPolicy,
  PolicyRoute,
  RoutingDestinations,
} from '../../api/types';
import { groupOf, type Matcher } from './form';
import { tr } from './t';

/** A route's number as shown: its place, counted from 1. */
export const numberOf = (at: readonly number[]): string => at.map((i) => i + 1).join('.');

export const matchersText = (ms: readonly Matcher[] = []): string =>
  ms.length === 0
    ? tr('every')
    : ms.map((m) => `${m.name} ${tr(`op.${m.op}`)} ${m.value || '“”'}`).join(', ');

export const routeText = (r: PolicyRoute | undefined): string =>
  r?.name ? r.name : matchersText(r?.matchers);

export function perText(groupBy: readonly string[]): string {
  const g = groupOf(groupBy);
  if (g !== 'labels') return tr(`per.${g}`);
  return groupBy.map((l) => (l === 'alertname' ? tr('per.alertname') : l)).join(', ');
}
export const onePer = (groupBy: readonly string[]): string => `${tr('per')} ${perText(groupBy)}`;

/** Who saved a version, by name. */
export const whoOf = (p: NotificationPolicy): string => p.updatedBy?.name ?? '—';

export interface Point {
  readonly uid: string | null;
  readonly name: string;
  /** The kind of its first enabled integration; '' has none. */
  readonly kind: string;
  /** Why it reaches nobody. */
  readonly why?: NonNullable<Destination['nobody']>;
}

/** What is known of the contact points: the list, and those the answer about the routes names. */
export interface Known {
  readonly items: readonly ContactPointSummary[];
  /** The list is all of them: one that is not in it is gone. False while it loads, failed or cut. */
  readonly complete: boolean;
  readonly routes: RoutingDestinations['routes'];
}

/** The contact point a receiver names (null: the default one), without claims that are not known. */
export function pointOf(known: Known, receiver: string | null): Point {
  const p = known.items.find((x) => (receiver === null ? x.isDefault : x.uid === receiver));
  if (p !== undefined) {
    const on = p.integrations.find((i) => !i.disabled);
    return { ...p, kind: on?.kind ?? '', ...(on === undefined ? { why: 'no_integration' } : {}) };
  }
  const named = known.routes.find((r) => receiver !== null && r.contactPoint?.uid === receiver);
  if (named?.contactPoint != null) {
    const { nobody } = named;
    return { ...named.contactPoint, kind: '', ...(nobody === undefined ? {} : { why: nobody }) };
  }
  if (!known.complete) {
    return { uid: receiver, name: receiver ?? tr('root.default'), kind: '' };
  }
  return receiver === null
    ? { uid: null, name: tr('noDefault'), kind: '', why: 'no_default' }
    : { uid: null, name: tr('deleted'), kind: '', why: 'missing' };
}

export const whyText = (why: NonNullable<Destination['nobody']>, name = ''): string =>
  tr(`nobody.${why}`, { name });

/** A destination by name. */
export function placeText(d: Destination): string {
  const name = d.contactPoint?.name ?? tr('impact.nowhere');
  return d.ownerOfOrigin ? tr('owner', { name }) : name;
}
