/** How the copy of the log at a PulsusDB goes (ENT-019): nothing while it is off, a quiet line, and a notice with what to do while nothing can be sent. */
import { useQuery } from '@tanstack/react-query';
import type { JSX } from 'react';
import type { AuditCopy } from '../../../api/audit';
import { useApi } from '../../../app/providers';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { Section } from '../../../kit/Section';
import { StateEncoding } from '../../../theme/stateEncoding';
import pages from '../../pages.module.css';
import styles from './Audit.module.css';
import { count } from './checkText';
import { moment } from './useAuditKeep';
import { own, tau, type AuditTextId } from './words';

export const COPY = ['auditCopy'];

/** What to call each reason, and what to do; one that only a newer server knows is its fault. */
const WHY: Readonly<Record<NonNullable<AuditCopy['reason']>, readonly [AuditTextId, AuditTextId]>> =
  {
    away: ['copy.away', 'copy.away.do'],
    certificate: ['copy.certificate', 'copy.certificate.do'],
    slow: ['copy.slow', 'copy.slow.do'],
    busy: ['copy.busy', 'copy.busy.do'],
    denied: ['copy.denied', 'copy.denied.do'],
    address: ['copy.address', 'copy.address.do'],
    refused: ['copy.refused', 'copy.refused.do'],
    mask: ['copy.mask', 'copy.mask.do'],
    other: ['copy.other', 'copy.other.do'],
  };

/** The quiet sentences. */
function said(c: AuditCopy, at: (iso: string) => string): readonly string[] {
  const { copiedTo, waiting, skipped = 0 } = c;
  const isLate = waiting !== undefined || c.failingSince !== undefined;
  const [late, all]: readonly [AuditTextId, AuditTextId] =
    skipped === 0 ? ['copy.to', 'copy.all'] : ['copy.none.to', 'copy.none'];
  const upTo = isLate ? late : all;
  return [
    ...(waiting === undefined
      ? []
      : [
          tau(
            waiting.orMore === true
              ? 'copy.waits.more'
              : waiting.count === 1
                ? 'copy.waits.one'
                : 'copy.waits',
            { n: count(waiting.count), since: at(waiting.since) },
          ),
        ]),
    ...(copiedTo !== undefined
      ? [tau(upTo, { at: at(copiedTo) })]
      : isLate
        ? []
        : [tau('copy.begins')]),
    ...(skipped === 0
      ? []
      : [
          tau(skipped === 1 ? 'copy.skipped.one' : 'copy.skipped', { n: count(skipped) }),
          tau('copy.skipped.do'),
        ]),
  ];
}

export function CopyLine({
  timeZone,
  show,
}: {
  readonly timeZone: string;
  /** Leads to an entry, as the check does. */
  readonly show: (id: string) => void;
}): JSX.Element | null {
  const api = useApi();
  const { data, isError } = useQuery({
    queryKey: COPY,
    queryFn: async ({ signal }) => (await api.audit()).copy(signal),
    staleTime: 0,
    refetchOnWindowFocus: 'always',
  });
  // What was read before may not hold any more.
  if (isError) return <p className={cx(pages['muted'])}>{tau('copy.unread')}</p>;
  if (data?.on !== true) return null;
  const at = (iso: string): string => moment(Date.parse(iso), timeZone);
  const quiet = said(data, at).join(' ');
  if (data.failingSince === undefined) return <p className={cx(pages['muted'])}>{quiet}</p>;
  const [why, todo] = own(WHY, data.reason ?? '') ?? WHY.other;
  const { entry } = data;
  const { glyph, className } = StateEncoding.degraded;
  return (
    <Section hue={3} title={tau('copy.title')} isPadded>
      <div className={cx(styles['check'])}>
        <p className={cx(styles['verdict'], className)}>
          <span aria-hidden="true">{glyph}</span>
          <span>{tau('copy.fails', { at: at(data.failingSince), why: tau(why) })}</span>
        </p>
        <p>
          {tau(todo)} {tau('copy.again')}
        </p>
        <p className={cx(pages['muted'])}>{quiet}</p>
        {entry !== undefined && (
          <div>
            <Button
              onPress={() => {
                show(entry);
              }}
            >
              {tau('check.show')}
            </Button>
          </div>
        )}
      </div>
    </Section>
  );
}
