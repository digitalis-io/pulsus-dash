/** How long the audit log is kept (ENT-017, #992), for who may change it: the button, what it did, and the way back while there is one. */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState, type JSX } from 'react';
import type { AuditKept } from '../../../api/audit';
import { useCan } from '../../../app/can';
import { useApi } from '../../../app/providers';
import { formatDate, formatHourMinute } from '../../../i18n/format';
import { t } from '../../../i18n/t';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { focusLost, useAfterDialog } from '../../../shell/tree/focusLost';
import pages from '../../pages.module.css';
import { dialogLoader, LazyDialog } from '../../board/lazyDialog';
import styles from './Audit.module.css';
import { tau } from './words';

const loader = dialogLoader(() => import('./KeepDialog').then((m) => m.KeepDialog));

export const KEPT = ['auditKept'];
export const moment = (at: string | number, timeZone: string): string => {
  const ms = new Date(at).getTime();
  return `${formatDate(ms, timeZone)}, ${formatHourMinute(ms, timeZone)}`;
};

export function useAuditKeep({
  now,
  timeZone,
}: {
  readonly now: number;
  readonly timeZone: string;
}): {
  readonly button: JSX.Element | null;
  readonly hidden: JSX.Element | null;
  readonly said: string;
} {
  const api = useApi();
  const queryClient = useQueryClient();
  const may = useCan('retention.write');
  const [isOpen, setOpen] = useState(false);
  const [said, setSaid] = useState('');
  const q = useQuery({
    queryKey: KEPT,
    queryFn: async ({ signal }) => (await api.audit()).kept(signal),
    enabled: may,
    staleTime: 0,
  });
  const { data } = q;
  const button = useRef<HTMLButtonElement>(null);
  const afterDialog = useAfterDialog();
  const close = (): void => {
    setOpen(false);
    // What opened it may be gone, as the shell is that stood there while the dialog was loaded.
    afterDialog(() => {
      if (focusLost()) button.current?.focus();
    });
  };
  const open = (): void => {
    setSaid('');
    setOpen(true);
  };
  const onDone = (p: AuditKept): void => {
    queryClient.setQueryData(KEPT, p);
    setSaid(tau('keep.done', { n: p.class }));
    // The change is an entry too, and others went or are there again.
    void queryClient.invalidateQueries({ queryKey: ['audit'] });
  };
  if (!may) return { button: null, hidden: null, said: '' };
  const until = data?.backUntil;
  return {
    said,
    button: (
      <>
        <Button ref={button} variant="ghost" onPress={open}>
          {data === undefined ? tau('keep.open') : tau('keep.for', { n: data.class })}
        </Button>
        {isOpen && (
          <LazyDialog
            loader={loader}
            title={tau('keep.title')}
            failed={t('lazy.failed')}
            onClose={close}
            props={{
              timeZone,
              onDone,
              onClose: close,
            }}
          />
        )}
      </>
    ),
    hidden:
      data === undefined || until === undefined || Date.parse(until) <= now ? null : (
        <div className={cx(styles['hidden'], pages['muted'])}>
          <p>
            {tau('keep.hidden', {
              day: formatDate(Date.parse(data.floor), timeZone),
              time: formatHourMinute(Date.parse(data.floor), timeZone),
              until: moment(until, timeZone),
            })}
          </p>
          <Button onPress={open}>{tau('keep.bring')}</Button>
        </div>
      ),
  };
}
