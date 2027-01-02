/** Refused attempts in the audit log (ENT-017): the server sums up a minute, or more, in one entry, and here it is said how many, of whom, why and from where. */
import type { AuditEntry } from '../../../api/audit';
import { formatTime } from '../../../i18n/format';
import { auditReasons, auditRefused } from '../../../i18n/messages.audit';
import { fill } from '../../../i18n/start';
import { own, tau, thing } from './words';

const NUMBER = new Intl.NumberFormat('en-GB');

interface Refused {
  readonly count: number;
  readonly from: number;
  readonly to: number;
  readonly reasons: Readonly<Record<string, number>>;
  readonly addresses?: readonly { readonly address: string; readonly atLeast: number }[] | null;
  readonly moreAddresses?: boolean;
  /** The entry is of so many people or tokens together. */
  readonly others?: number;
}

/** Null: it isn't such an entry. */
export function refusedOf(e: AuditEntry): Refused | null {
  return e.action.endsWith('.refused') && typeof e.values?.['count'] === 'number'
    ? (e.values as unknown as Refused)
    : null;
}

const TOKEN = 'token.not_allowed';

export function refusedSentence(e: AuditEntry, r: Refused): string {
  const { name } = e.resource;
  const isKnown = e.resource.id !== '';
  const of = (r.others ?? 0) > 0 ? 'others' : 'known';
  const which =
    e.action === 'access.refused'
      ? (`access.${of}` as const)
      : e.action === 'sign_in.refused'
        ? (`signIn.${of === 'known' && !isKnown ? 'unknown' : of}` as const)
        : (`token.${of === 'others' ? of : !isKnown ? 'unknown' : name === undefined ? 'gone' : of}` as const);
  const isByToken = Object.keys(r.reasons).every((k) => k === TOKEN);
  return fill(auditRefused[which][r.count === 1 ? 0 : 1], {
    n: NUMBER.format(r.count),
    name: e.action === 'access.refused' ? e.actor.name : (name ?? thing({ kind: 'user' })),
    others: r.others === 1 ? tau('other') : tau('others', { n: NUMBER.format(r.others ?? 0) }),
    why: tau(isByToken ? 'why.token' : 'why.role'),
  });
}

/** From where, for the line beside the sentence. */
export function refusedFrom({ addresses, moreAddresses }: Refused): string {
  const [first, second] = addresses ?? [];
  if (first === undefined) return '';
  return second === undefined && moreAddresses !== true
    ? tau('fromOne', { address: first.address })
    : tau('fromMany');
}

/** When, why and from where, a line for each. */
export function refusedLines(r: Refused, timeZone: string): readonly string[] {
  const upper = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);
  const reasons = Object.entries(r.reasons).sort((a, b) => b[1] - a[1]);
  return [
    tau('span', { from: formatTime(r.from, timeZone), to: formatTime(r.to, timeZone) }),
    ...reasons.map(([k, n]) =>
      tau('reason', {
        what: upper(own(auditReasons, k) ?? tau('permission', { name: k })),
        n: NUMBER.format(n),
      }),
    ),
    ...(r.addresses ?? []).map((a) =>
      tau('atLeast', { address: a.address, n: NUMBER.format(a.atLeast) }),
    ),
    ...(r.moreAddresses === true ? [tau('moreAddresses')] : []),
  ];
}
