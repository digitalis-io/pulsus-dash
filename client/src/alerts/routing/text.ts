/** What the routing screen says about a route, a contact point or a destination (#764 §4.1). */
import type {
  ContactPointSummary,
  Destination,
  NotificationPolicy,
  PolicyRoute,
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
  return g === 'labels' ? groupBy.join(', ') : tr(`per.${g}`);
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

/** The contact point a receiver names (null: the default one), as the list has it. */
export function pointOf(points: readonly ContactPointSummary[], receiver: string | null): Point {
  const p = points.find((x) => (receiver === null ? x.isDefault : x.uid === receiver));
  if (p !== undefined) {
    const on = p.integrations.find((i) => !i.disabled);
    return { ...p, kind: on?.kind ?? '', ...(on === undefined ? { why: 'no_integration' } : {}) };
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
