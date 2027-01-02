/** How long the audit log is kept (ENT-017, #992), for who may change it: the button, and the line of what it did and of the way back while there is one. */
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type JSX } from 'react';
import type { AuditKept } from '../../../api/audit';
import { useCan } from '../../../app/can';
import { useApi } from '../../../app/providers';
import { formatDate, formatHourMinute } from '../../../i18n/format';
import { t } from '../../../i18n/start';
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
/** The list, and the entry of the address. */
export const readLog = (c: QueryClient): void => {
  for (const key of ['audit', 'auditEntry']) void c.invalidateQueries({ queryKey: [key] });
};
/** Its day and time, for a sentence. */
export const dayTime = (ms: number, timeZone: string) => ({
  day: formatDate(ms, timeZone),
  time: formatHourMinute(ms, timeZone),
});
export const moment = (ms: number, timeZone: string): string =>
  Object.values(dayTime(ms, timeZone)).join(', ');

/** A change whose answer was lost may still come: it is looked for once more after so long. */
const SETTLE_MS = 5000;

export function useAuditKeep(timeZone: string): {
  readonly button: JSX.Element | null;
  readonly line: JSX.Element | null;
} {
  const api = useApi();
  const queryClient = useQueryClient();
  const may = useCan('retention.write');
  const [isOpen, setOpen] = useState(false);
  const [did, setDid] = useState<'done' | 'notDone' | null>(null);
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
    if (was.current !== undefined && was.current !== months) readLog(queryClient);
    was.current = months;
  }, [months, queryClient]);

  /** The dialog is there; and its last change has had no answer. */
  const isHere = useRef(false);
  const isUnsure = useRef(false);
  const timer = useRef(0);
  useEffect(
    () => () => {
      window.clearTimeout(timer.current);
    },
    [],
  );
  const settle = (): void => {
    const read = (): void => void queryClient.invalidateQueries({ queryKey: KEPT });
    read();
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(read, SETTLE_MS);
  };

  const button = useRef<HTMLButtonElement>(null);
  const afterDialog = useAfterDialog();
  const close = (): void => {
    isHere.current = false;
    setOpen(false);
    if (isUnsure.current) settle();
    // What opened it may be gone, as the shell is that stood there while the dialog was loaded.
    afterDialog(() => {
      if (focusLost()) button.current?.focus();
    });
  };
  const open = (): void => {
    isHere.current = true;
    isUnsure.current = false;
    setDid(null);
    setOpen(true);
  };
  const onDone = (p: AuditKept): void => {
    queryClient.setQueryData(KEPT, p);
    isUnsure.current = false;
    setDid('done');
    // Another change may have been answered before this one.
    void queryClient.invalidateQueries({ queryKey: KEPT });
  };
  const onNotDone = (isLost: boolean): void => {
    // A later refusal doesn't tell of the one that had no answer.
    isUnsure.current ||= isLost;
    if (isHere.current) return;
    if (isUnsure.current) settle();
    else setDid('notDone');
  };
  if (!may) return { button: null, line: null };
  const until = data?.backUntil;
  return {
    button: (
      <>
        <Button ref={button} variant="ghost" onPress={open}>
          <Icon name="history" className={cx(styles['sign'])} />
          {data === undefined ? tau('keep.open') : tau('keep.for', { n: data.class })}
        </Button>
        {isOpen && (
          <LazyDialog
            loader={loader}
            title={tau('keep.title')}
            failed={t('lazy.failed')}
            onClose={close}
            props={{ timeZone, onDone, onNotDone, onClose: close }}
          />
        )}
      </>
    ),
    line: (
      <div
        className={cx(styles['kept'], pages['muted'])}
        data-empty={until === undefined && did === null}
      >
        <p>
          {/* Alone: the rest is the same at each reading, but for the minute. */}
          <span role="status">
            {did === 'notDone' && tau('keep.notDone')}
            {did === 'done' && data !== undefined && tau('keep.done', { n: data.class })}
          </span>
          {did !== null && ' '}
          {data !== undefined &&
            until !== undefined &&
            tau('keep.hidden', {
              ...dayTime(Date.parse(data.floor), timeZone),
              until: moment(Date.parse(until), timeZone),
            })}
        </p>
        {until !== undefined && <Button onPress={open}>{tau('keep.bring')}</Button>}
      </div>
    ),
  };
}
