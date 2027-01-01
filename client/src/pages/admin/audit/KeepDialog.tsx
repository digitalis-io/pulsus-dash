/** The choice of how long the audit log is kept. A shorter time is asked about first, with what goes as the server counts it at that moment. */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type JSX } from 'react';
import type { AuditKept } from '../../../api/audit';
import { isUnanswered } from '../../../api/boardHistory';
import { isApiError } from '../../../api/types';
import { useApi } from '../../../app/providers';
import { formatDate, formatHourMinute } from '../../../i18n/format';
import { t } from '../../../i18n/t';
import { cx } from '../../../kit/cx';
import { LoadFailed } from '../../../kit/LoadFailed';
import { Select } from '../../../kit/Select';
import { ChangeDialog, Failure } from '../../../shell/tree/ChangeDialog';
import dialog from '../../../shell/tree/TreeDialogs.module.css';
import { reasonOf } from './auditText';
import { KEPT, moment } from './useAuditKeep';
import { tau } from './words';

const NUMBER = new Intl.NumberFormat('en-GB');
const DAY = 86_400_000;

interface Ask {
  readonly confirm: string;
  readonly text: string;
}

export function KeepDialog({
  timeZone,
  onDone,
  onClose,
}: {
  readonly timeZone: string;
  /** Also when the dialog was closed before the answer came. */
  readonly onDone: (p: AuditKept) => void;
  readonly onClose: () => void;
}): JSX.Element {
  const api = useApi();
  const queryClient = useQueryClient();
  const [picked, setPicked] = useState<number | null>(null);
  const [ask, setAsk] = useState<Ask | null>(null);
  const [error, setError] = useState('');
  const q = useQuery({
    queryKey: KEPT,
    queryFn: async ({ signal }) => (await api.audit()).kept(signal),
    staleTime: 0,
  });
  const { data } = q;
  const now = data?.class ?? 0;
  const months = picked ?? now;

  const askOf = (e: unknown): Ask | null => {
    if (!isApiError(e, 'conflict') || reasonOf(e) !== 'retention.audit.confirm') return null;
    const h = e.detail.hint ?? {};
    const floor = Date.parse(String(h['floor']));
    const n = NUMBER.format(Number(h['entries']));
    const text = tau('keep.asks', {
      day: formatDate(floor, timeZone),
      time: formatHourMinute(floor, timeZone),
      n: h['more'] === true ? tau('keep.atLeast', { n }) : n,
      until: moment(Date.now() + Number(h['back_days']) * DAY, timeZone),
    });
    return {
      confirm: String(h['confirm']),
      text: ask === null ? text : `${tau('keep.other')} ${text}`,
    };
  };
  const send = async (): Promise<void> => {
    setError('');
    try {
      onDone(await (await api.audit()).keep(months, ask?.confirm));
    } catch (e) {
      const asked = askOf(e);
      setAsk(asked);
      if (asked === null) {
        setError(
          tau(
            isUnanswered(e)
              ? 'keep.unsure'
              : isApiError(e, 'forbidden')
                ? 'keep.forbidden'
                : 'keep.failed',
          ),
        );
      }
      void queryClient.invalidateQueries({ queryKey: KEPT });
      throw e;
    }
  };
  return (
    <ChangeDialog
      title={tau('keep.title')}
      icon="history"
      primary={ask === null ? tau('keep.save', { n: months }) : tau('keep.confirm')}
      question={ask?.text ?? null}
      disabled={data === undefined || (months === now && ask === null)}
      send={send}
      onSent={onClose}
      onClose={onClose}
    >
      {data === undefined ? (
        q.isError ? (
          <LoadFailed
            load={{
              busy: q.isFetching,
              again: q.errorUpdateCount > 1,
              retry: () => void q.refetch(),
            }}
          >
            {tau('keep.unread')}
          </LoadFailed>
        ) : (
          <p className={cx(dialog['line'])} role="status">
            {t('lazy.loading')}
          </p>
        )
      ) : (
        <>
          <Select
            label={tau('keep.label')}
            value={String(months)}
            options={data.classes.map((n) => ({
              id: String(n),
              label: tau('keep.months', { n }),
            }))}
            onChange={(id) => {
              setPicked(Number(id));
              setAsk(null);
              setError('');
            }}
          />
          {ask === null && months !== now && (
            <p className={cx(dialog['body'])}>
              {tau(
                months < now
                  ? 'keep.shorter'
                  : data.backUntil === undefined
                    ? 'keep.longer'
                    : 'keep.back',
              )}
            </p>
          )}
        </>
      )}
      <Failure text={error} />
    </ChangeDialog>
  );
}
