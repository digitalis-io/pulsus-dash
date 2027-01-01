/** The choice of how long the audit log is kept. A shorter time is asked about first, with what goes as the server counts it at that moment. */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type JSX } from 'react';
import type { AuditKept } from '../../../api/audit';
import { isUnanswered } from '../../../api/boardHistory';
import { isApiError } from '../../../api/types';
import { useApi } from '../../../app/providers';
import { t } from '../../../i18n/t';
import { cx } from '../../../kit/cx';
import { LoadFailed } from '../../../kit/LoadFailed';
import { Select } from '../../../kit/Select';
import { ChangeDialog, Failure } from '../../../shell/tree/ChangeDialog';
import dialog from '../../../shell/tree/TreeDialogs.module.css';
import { useClock } from '../../../state/useTimeContext';
import { reasonOf } from './auditText';
import { dayTime, KEPT, moment } from './useAuditKeep';
import { tau } from './words';

const NUMBER = new Intl.NumberFormat('en-GB');
const DAY = 86_400_000;

/** What the server asked, in words, about one choice. */
interface Ask {
  readonly months: number;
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
  const clock = useClock();
  const [picked, setPicked] = useState<number | null>(null);
  const [ask, setAsk] = useState<Ask | null>(null);
  const [error, setError] = useState('');
  const read = async (signal?: AbortSignal): Promise<AuditKept> => (await api.audit()).kept(signal);
  const q = useQuery({
    queryKey: KEPT,
    queryFn: ({ signal }) => read(signal),
    staleTime: 0,
    refetchOnWindowFocus: 'always',
  });
  const { data } = q;
  const now = data?.class ?? 0;
  const months = picked ?? now;
  // An answer may come when another time is chosen already.
  const asked = ask?.months === months ? ask : null;

  /** Null: it isn't the server's question, or one that can't be told whole. */
  const askOf = (e: unknown): Ask | null => {
    if (!isApiError(e, 'conflict') || reasonOf(e) !== 'retention.audit.confirm') return null;
    const { confirm, floor, entries, more, back_days: days } = e.detail.hint ?? {};
    const from = Date.parse(String(floor));
    if (
      typeof confirm !== 'string' ||
      Number.isNaN(from) ||
      typeof entries !== 'number' ||
      typeof days !== 'number'
    )
      return null;
    const n = entries === 0 ? tau('keep.none') : NUMBER.format(entries);
    const text = tau('keep.asks', {
      ...dayTime(from, timeZone),
      n: more === true ? tau('keep.atLeast', { n }) : n,
      until: moment(clock.now() + days * DAY, timeZone),
    });
    return { months, confirm, text: asked === null ? text : `${tau('keep.other')} ${text}` };
  };
  const send = async (): Promise<void> => {
    setError('');
    try {
      onDone(await (await api.audit()).keep(months, asked?.confirm));
    } catch (e) {
      const next = askOf(e);
      if (next !== null) setAsk(next);
      else if (isApiError(e, 'forbidden')) setError(tau('keep.forbidden'));
      else {
        // The answer may be lost, and not the change.
        const is = await read().catch(() => null);
        if (is?.class === months) {
          onDone(is);
          return;
        }
        setError(tau(isUnanswered(e) ? 'keep.unsure' : 'keep.failed'));
      }
      void queryClient.invalidateQueries({ queryKey: KEPT });
      throw e;
    }
  };
  const hint =
    months === now
      ? data?.backUntil !== undefined && 'keep.choose'
      : months < now
        ? 'keep.shorter'
        : data?.backUntil === undefined
          ? 'keep.longer'
          : 'keep.back';
  return (
    <ChangeDialog
      title={tau('keep.title')}
      icon="history"
      primary={asked === null ? tau('keep.save', { n: months }) : tau('keep.confirm')}
      question={asked?.text ?? null}
      disabled={data === undefined || (months === now && asked === null && error === '')}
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
            {tau(isApiError(q.error, 'forbidden') ? 'keep.forbidden' : 'keep.unread')}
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
          {asked === null && hint !== false && <p className={cx(dialog['body'])}>{tau(hint)}</p>}
        </>
      )}
      <Failure text={error} />
    </ChangeDialog>
  );
}
