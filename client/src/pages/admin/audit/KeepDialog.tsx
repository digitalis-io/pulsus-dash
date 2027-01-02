/** The choice of how long the audit log is kept. A shorter time is asked about first, with what goes as the server counts it at that moment. */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type JSX } from 'react';
import type { AuditKept } from '../../../api/audit';
import { isUnanswered } from '../../../api/boardHistory';
import { ApiError, isApiError } from '../../../api/types';
import { useApi } from '../../../app/providers';
import { t } from '../../../i18n/start';
import { cx } from '../../../kit/cx';
import { LoadFailed } from '../../../kit/LoadFailed';
import { Select } from '../../../kit/Select';
import { ChangeDialog, Failure } from '../../../shell/tree/ChangeDialog';
import dialog from '../../../shell/tree/TreeDialogs.module.css';
import { reasonOf } from './auditText';
import { dayTime, KEPT } from './useAuditKeep';
import { tau } from './words';

const NUMBER = new Intl.NumberFormat('en-GB');

/** What the server asked, in words, about one choice. */
interface Ask {
  readonly months: number;
  /** How long it was kept then. */
  readonly was: number;
  readonly confirm: string;
  readonly text: string;
}

/** The class that a refusal names. */
const classOf = (e: unknown): number | undefined => {
  const n = e instanceof ApiError ? e.detail.hint?.['class'] : undefined;
  return typeof n === 'number' ? n : undefined;
};

export function KeepDialog({
  timeZone,
  onDone,
  onNotDone,
  onClose,
}: {
  readonly timeZone: string;
  /** Also when the dialog was closed before the answer came. */
  readonly onDone: (p: AuditKept) => void;
  /** It was refused or asked about; `isLost`: nobody knows yet. */
  readonly onNotDone: (isLost: boolean) => void;
  readonly onClose: () => void;
}): JSX.Element {
  const api = useApi();
  const queryClient = useQueryClient();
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
  const mine = ask?.months === months ? ask : null;
  // Of a time that has become a shorter one "these entries" would bring some back: what was asked is over when it is kept for another time.
  const isOver = mine !== null && mine.was !== now;
  const asked = isOver ? null : mine;

  /** Null: it isn't the server's question, or one that can't be told whole. */
  const askOf = (e: unknown, was: number): Ask | null => {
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
      days,
    });
    const isOther = asked !== null || was !== now;
    return { months, was, confirm, text: isOther ? `${tau('keep.other')} ${text}` : text };
  };
  const send = async (): Promise<void> => {
    setError('');
    try {
      onDone(await (await api.audit()).keep(months, asked?.confirm));
    } catch (e) {
      // How it is now: the answer may be lost and not the change, or somebody else has changed it.
      const is = await read().catch(() => null);
      if (is !== null) queryClient.setQueryData(KEPT, is);
      if (is?.class === months) {
        onDone(is);
        return;
      }
      const was = is?.class ?? classOf(e) ?? now;
      const next = months < was ? askOf(e, was) : null;
      const isLost = isUnanswered(e);
      if (next !== null) setAsk(next);
      else if (isApiError(e, 'forbidden')) setError(tau('keep.forbidden'));
      else if (reasonOf(e) === 'retention.audit.changed' || was !== (asked?.was ?? now)) {
        // Somebody has changed it: nothing was done.
        setAsk(null);
        const changed = tau('keep.changed', { n: was });
        setError(isLost ? `${changed} ${tau('keep.unsure')}` : changed);
      } else setError(tau(isLost ? 'keep.unsure' : 'keep.failed'));
      onNotDone(isLost);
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
      <Failure text={error === '' && isOver ? tau('keep.changed', { n: now }) : error} />
    </ChangeDialog>
  );
}
