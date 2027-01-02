/** The entry that the address names, when the list doesn't have it: it is further down, or the filters or the time leave it out. */
import { useQuery } from '@tanstack/react-query';
import { useId, type JSX } from 'react';
import { isApiError } from '../../../api/types';
import { useApi } from '../../../app/providers';
import { formatDate } from '../../../i18n/format';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { LoadFailed } from '../../../kit/LoadFailed';
import { Section } from '../../../kit/Section';
import pages from '../../pages.module.css';
import { dayNames } from '../../shared/history/days';
import rows from '../../shared/history/Rows.module.css';
import styles from './Audit.module.css';
import { AuditRow, type AuditContext } from './AuditRows';
import { tau } from './words';

export function Linked({
  id,
  context,
  close,
}: {
  readonly id: string;
  readonly context: AuditContext;
  readonly close: () => void;
}): JSX.Element {
  const api = useApi();
  const heading = useId();
  const q = useQuery({
    queryKey: ['auditEntry', id],
    queryFn: async ({ signal }) => (await api.audit()).entry(id, signal),
    staleTime: 60_000,
    retry: false,
  });
  const { data: e } = q;
  const { now, timeZone } = context;
  const at = Date.parse(e?.at ?? '');
  return (
    <Section
      hue={3}
      title={tau('linked')}
      isPadded
      actions={<Button onPress={close}>{tau('linked.close')}</Button>}
    >
      {isApiError(q.error, 'notFound') ? (
        // Also one that was there: it is hidden, or gone.
        <p role="alert">{tau('linked.gone')}</p>
      ) : e !== undefined ? (
        <div className={cx(rows['room'], styles['list'])}>
          <div className={cx(rows['days'])}>
            <h3 id={heading} className={cx(rows['day'])}>
              {dayNames(now, timeZone)(formatDate(at, timeZone), at)}
            </h3>
            <ol className={cx(rows['rows'])} aria-labelledby={heading}>
              <AuditRow entry={e} context={context} isOpen toggle={close} />
            </ol>
          </div>
        </div>
      ) : q.isError ? (
        <LoadFailed
          load={{
            busy: q.isFetching,
            again: q.errorUpdateCount > 1,
            retry: () => void q.refetch(),
          }}
        >
          {tau('linked.failed')}
        </LoadFailed>
      ) : (
        <p className={cx(pages['muted'])} aria-busy="true">
          {tau('loading')}
        </p>
      )}
    </Section>
  );
}
