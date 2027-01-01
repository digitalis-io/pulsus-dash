/** How long the audit log is kept (ENT-017, #992), for who may change it: the button, and the line of what it did and of the way back while there is one. */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type JSX } from 'react';
import type { AuditKept } from '../../../api/audit';
import { useCan } from '../../../app/can';
import { useApi } from '../../../app/providers';
import { formatDate, formatHourMinute } from '../../../i18n/format';
import { t } from '../../../i18n/t';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { Icon } from '../../../kit/Icon';
import { focusLost, useAfterDialog } from '../../../shell/tree/focusLost';
import pages from '../../pages.module.css';
import { dialogLoader, LazyDialog } from '../../board/lazyDialog';
import styles from './Audit.module.css';
import { tau } from './words';

const loader = dialogLoader(() => import('./KeepDialog').then((m) => m.KeepDialog));

export const KEPT = ['auditKept'];
/** Its day and time, for a sentence. */
export const dayTime = (ms: number, timeZone: string) => ({
  day: formatDate(ms, timeZone),
  time: formatHourMinute(ms, timeZone),
});
export const moment = (ms: number, timeZone: string): string =>
  Object.values(dayTime(ms, timeZone)).join(', ');

export function useAuditKeep({
  now,
  timeZone,
}: {
  readonly now: number;
  readonly timeZone: string;
}): { readonly button: JSX.Element | null; readonly line: JSX.Element | null } {
  const api = useApi();
  const queryClient = useQueryClient();
  const may = useCan('retention.write');
  const [isOpen, setOpen] = useState(false);
  const [isChanged, setChanged] = useState(false);
  const { data } = useQuery({
    queryKey: KEPT,
    queryFn: async ({ signal }) => (await api.audit()).kept(signal),
    enabled: may,
    staleTime: 0,
    refetchOnWindowFocus: 'always',
  });
  // Whoever changed it, and however that became known: other entries are to be seen now, and the change is one too.
  const months = data?.class;
  const was = useRef(months);
  useEffect(() => {
    if (was.current !== undefined && was.current !== months)
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
    was.current = months;
  }, [months, queryClient]);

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
    setChanged(false);
    setOpen(true);
  };
  const onDone = (p: AuditKept): void => {
    queryClient.setQueryData(KEPT, p);
    setChanged(true);
    // Another change may have been answered before this one.
    void queryClient.invalidateQueries({ queryKey: KEPT });
  };
  if (!may) return { button: null, line: null };
  const until = Date.parse(data?.backUntil ?? '');
  const isHidden = data !== undefined && until > now;
  return {
    button: (
      <>
        <Button ref={button} variant="ghost" onPress={open}>
          <Icon name="history" />
          {data === undefined ? tau('keep.open') : tau('keep.for', { n: data.class })}
        </Button>
        {isOpen && (
          <LazyDialog
            loader={loader}
            title={tau('keep.title')}
            failed={t('lazy.failed')}
            onClose={close}
            props={{ timeZone, onDone, onClose: close }}
          />
        )}
      </>
    ),
    line: (
      <div className={cx(styles['kept'], pages['muted'])} data-empty={!isHidden && !isChanged}>
        <p>
          {/* Alone: the rest is the same at each reading, but for the minute. */}
          <span role="status">
            {isChanged && data !== undefined && tau('keep.done', { n: data.class })}
          </span>
          {isChanged && ' '}
          {isHidden &&
            tau('keep.hidden', {
              ...dayTime(Date.parse(data.floor), timeZone),
              until: moment(until, timeZone),
            })}
        </p>
        {isHidden && <Button onPress={open}>{tau('keep.bring')}</Button>}
      </div>
    ),
  };
}
