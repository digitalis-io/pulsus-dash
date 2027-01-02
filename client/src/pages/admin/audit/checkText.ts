/** What a check of the audit log found (ENT-017, #992), in the words of `pulsus-dash audit check`. */
import type { AuditCheck } from '../../../api/audit';
import { formatDate, formatTime, formatZoneShort } from '../../../i18n/format';
import { tau, type AuditTextId } from './words';

const NUMBER = new Intl.NumberFormat('en-GB');
/** So many are named of those to look at. */
const NAMED = 20;

export type Tone = 'ok' | 'watch' | 'failing';
export interface Line {
  readonly text: string;
  /** Without one it only says more. */
  readonly tone?: Tone;
}
type Some = NonNullable<AuditCheck['unclear']>;

const sum = (a: Some | undefined, b: Some | undefined): Some | undefined =>
  a === undefined || b === undefined
    ? (a ?? b)
    : { count: a.count + b.count, ids: [...a.ids, ...b.ids].slice(0, NAMED) };

/** The parts so far as one. One that has a beginning stands for all: what was checked is too old by now, and it began anew. */
export function joined(all: AuditCheck | null, part: AuditCheck): AuditCheck {
  if (all === null || part.start !== undefined) return part;
  const unclear = sum(all.unclear, part.unclear);
  const late = sum(all.late, part.late);
  // The first that there is of its beginning, the last of its end.
  const from = all.from ?? part.from;
  const to = part.to ?? all.to;
  const hash = part.hash ?? all.hash;
  const expected = part.expected ?? all.expected;
  return {
    ...part,
    checked: all.checked + part.checked,
    ...(all.start === undefined ? {} : { start: all.start }),
    ...(from === undefined ? {} : { from }),
    ...(to === undefined ? {} : { to }),
    ...(hash === undefined ? {} : { hash }),
    ...(expected === undefined ? {} : { expected }),
    ...(unclear === undefined ? {} : { unclear }),
    ...(late === undefined ? {} : { late }),
  };
}

export const count = (n: number): string => NUMBER.format(n);
export const entries = (n: number): string =>
  n === 1 ? tau('check.entry') : tau('check.entries', { n: count(n) });

const at = (ms: number, timeZone: string, fraction = ''): string =>
  `${formatDate(ms, timeZone)}, ${formatTime(ms, timeZone)}${fraction} ${formatZoneShort(timeZone, ms)}`;

export const moment = (iso: string | undefined, timeZone: string): string =>
  at(Date.parse(iso ?? '') || 0, timeZone);

/** The times of entries by their ids, which are these times in microseconds: as exact as it takes to tell them apart. */
export function namesOf(ids: readonly string[], timeZone: string): ReadonlyMap<string, string> {
  const names = ids.map((id) => at(Number(id) / 1000, timeZone));
  return new Map(
    ids.map((id, i) => {
      const name = names[i] ?? '';
      const isOne = names.indexOf(name) === names.lastIndexOf(name);
      return [id, isOne ? name : at(Number(id) / 1000, timeZone, `.${id.slice(-6)}`)];
    }),
  );
}

/** Entries of which nobody can tell. */
export const isOpen = (c: AuditCheck): boolean => c.unclear !== undefined || c.late !== undefined;

/** What was found, the outcome first. `expect`: it was compared with a hash; not `isWhole`: there is more to check. */
export function foundOf(
  c: AuditCheck,
  timeZone: string,
  { isWhole, expect }: { readonly isWhole: boolean; readonly expect: boolean },
): readonly Line[] {
  const n = entries(c.checked);
  const span = {
    from: moment(c.from, timeZone),
    to: moment(c.to, timeZone),
    n: isOpen(c) ? tau('check.but', { n }) : n,
  };
  return [
    ...outcome(c, timeZone, span, isWhole),
    ...(expect ? compared(c, timeZone, isWhole) : []),
  ];
}

function outcome(
  c: AuditCheck,
  timeZone: string,
  span: { readonly from: string; readonly to: string; readonly n: string },
  isWhole: boolean,
): readonly Line[] {
  const b = c.broken;
  if (b !== undefined) {
    const why: AuditTextId =
      b.at === undefined
        ? 'check.gone'
        : b.why === 'gap' && b.after === undefined
          ? 'check.start'
          : `check.${b.why}`;
    const names = namesOf([b.id ?? '0', b.after ?? '0'], timeZone);
    const at = names.get(b.id ?? '0') ?? '';
    const after = names.get(b.after ?? '0') ?? '';
    return [
      { text: tau(why, { at, after }), tone: 'failing' },
      ...(c.checked === 0 ? [] : [{ text: tau('check.before', span) }]),
      { text: tau('check.readOn') },
    ];
  }
  if (!isWhole)
    return [{ text: c.checked === 0 ? tau('check.nothing') : tau('check.soFar', span) }];
  if (c.checked > 0) {
    const start = tau(c.start === 'continues' ? 'check.continues' : 'check.first');
    return [{ text: `${tau('check.sound', span)} ${start}`, tone: isOpen(c) ? 'watch' : 'ok' }];
  }
  return c.hash === undefined
    ? [{ text: tau('check.empty'), tone: 'watch' }]
    : [{ text: tau('check.none'), tone: 'ok' }];
}

function compared(c: AuditCheck, timeZone: string, isWhole: boolean): readonly Line[] {
  if (c.expected === undefined)
    return isWhole && c.broken === undefined
      ? [{ text: tau('check.expected.none'), tone: 'failing' }]
      : [{ text: tau('check.expected.notYet') }];
  const at = namesOf([c.expected], timeZone).get(c.expected) ?? '';
  const is: AuditTextId =
    c.checked === 0 && c.broken === undefined
      ? 'check.expected.last'
      : isOpen(c)
        ? 'check.expected.but'
        : 'check.expected';
  return [{ text: tau(is, { at }), ...(c.broken === undefined && isWhole ? { tone: 'ok' } : {}) }];
}
