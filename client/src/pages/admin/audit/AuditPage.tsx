/**
 * The audit log (ENT-018, #992), for administrators: who changed what, newest first and by day, within the time of the header.
 * The filters and the entry that is open are in the address (`useAuditParams`).
 */
import { keepPreviousData, useInfiniteQuery } from '@tanstack/react-query';
import { useEffect, useId, useMemo, useRef, type JSX } from 'react';
import type { AuditEntry, AuditFilter, AuditWindow } from '../../../api/audit';
import { useApi, useSession } from '../../../app/providers';
import { formatDate, formatMoment } from '../../../i18n/format';
import { t } from '../../../i18n/t';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { EmptyState } from '../../../kit/EmptyState';
import { LoadFailed } from '../../../kit/LoadFailed';
import { Section } from '../../../kit/Section';
import { usePageTitle } from '../../../shell/PageTitle';
import { useShellRoute } from '../../../shell/useShellRoute';
import { contextSearchString } from '../../../state/contextSearch';
import { NO_AUDIT_FILTER, useAuditParams } from '../../../state/useAuditParams';
import { useClock, useTimeContext } from '../../../state/useTimeContext';
import pages from '../../pages.module.css';
import { byDay, dayNames } from '../../shared/history/days';
import { Older } from '../../shared/history/Parts';
import rows from '../../shared/history/Rows.module.css';
import styles from './Audit.module.css';
import { AuditFilters } from './AuditFilters';
import { AuditRow, type AuditContext } from './AuditRows';
import { reasonOf } from './auditText';
import { tau, thing } from './words';
import { useAuditExport } from './useAuditExport';

const timeOf = (e: AuditEntry): number => Date.parse(e.at);

export function AuditPage(): JSX.Element {
  usePageTitle(t('nav.audit'));
  const api = useApi();
  const { tenant } = useShellRoute();
  const { user, canSignOut } = useSession();
  const { search, window: w, timeZone, anchorMs, manualEpoch } = useTimeContext();
  const now = Math.max(useClock().now(), anchorMs);
  const { params, set } = useAuditParams();
  const { entry: open, ...chosen } = params;
  const filter: AuditFilter = chosen;
  const heading = useId();
  // "Now" is when the page was opened or refreshed. What was done since is there too: somebody comes here to see what they just did.
  const read: AuditWindow = { fromMs: w.fromMs, toMs: search.to === 'now' ? null : w.toMs };
  const exporting = useAuditExport();
  const q = useInfiniteQuery({
    // By the time as it was asked for: of "the last 30 days" the list stays while it is read again, also when that fails.
    queryKey: ['audit', filter, search.from, search.to],
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ signal, pageParam }) =>
      (await api.audit()).list(filter, read, pageParam, signal),
    getNextPageParam: (last) => (last.more ? last.items.at(-1)?.id : undefined),
    // The list stays until the next one is there.
    placeholderData: keepPreviousData,
    staleTime: 0,
  });
  const { refetch } = q;
  const refreshed = useRef(manualEpoch);
  useEffect(() => {
    if (refreshed.current === manualEpoch) return;
    refreshed.current = manualEpoch;
    void refetch();
  }, [manualEpoch, refetch]);

  const all = q.data?.pages;
  const entries = useMemo(() => all?.flatMap((p) => p.items) ?? [], [all]);
  const days = useMemo(
    () => byDay(entries, timeOf, (ms) => formatDate(ms, timeZone)),
    [entries, timeZone],
  );
  const dayName = dayNames(now, timeZone);
  const isFiltered = Object.values(filter).some((v) => v !== '');
  const failed = (
    <LoadFailed
      load={{ busy: q.isFetching, again: q.errorUpdateCount > 1, retry: () => void refetch() }}
    >
      {tau(reasonOf(q.error) === 'audit.slow' ? 'slow' : all === undefined ? 'failed' : 'old')}
    </LoadFailed>
  );
  const context: AuditContext = {
    self: user.id,
    now,
    timeZone,
    hasPeople: canSignOut,
    to: (path) => ({ pathname: `/t/${tenant}/${path}`, search: contextSearchString(search) }),
    filter: (p) => {
      set({ ...p, entry: '' });
    },
  };
  const span = {
    from: formatMoment(w.fromMs, now, timeZone),
    to: formatMoment(w.toMs, now, timeZone),
  };
  const nameOf = (what: 'actor' | 'token' | 'thing'): string | undefined => {
    const [e] = entries;
    if (e === undefined || q.isPlaceholderData) return undefined;
    if (what === 'actor') return e.actor.name;
    return what === 'token' ? e.token?.name : thing(e.resource);
  };
  return (
    <div className={cx(pages['page'])}>
      <AuditFilters
        filter={filter}
        set={context.filter}
        nameOf={nameOf}
        hasPeople={canSignOut}
        isExporting={exporting.isBusy}
        onExport={(format) => void exporting.run(filter, read, format)}
        onStop={exporting.stop}
      />
      <p role="status" className={cx(pages['muted'], styles['said'])}>
        {exporting.said}
      </p>
      {!canSignOut && <p className={cx(pages['muted'])}>{tau('signInOff')}</p>}
      {q.isError && !q.isFetchNextPageError && failed}
      {all === undefined ? (
        !q.isError && (
          <p className={cx(pages['muted'])} aria-busy="true">
            {tau('loading')}
          </p>
        )
      ) : entries.length === 0 ? (
        <EmptyState title={tau(isFiltered ? 'empty.filtered' : 'empty', span)}>
          {isFiltered && (
            <Button
              onPress={() => {
                context.filter(NO_AUDIT_FILTER);
              }}
            >
              {tau('everything')}
            </Button>
          )}
        </EmptyState>
      ) : (
        <Section
          hue={3}
          title={tau('list')}
          count={`${String(entries.length)}${q.hasNextPage ? '+' : ''}`}
          isPadded
          aria-busy={q.isPlaceholderData}
        >
          <div className={cx(rows['room'], styles['list'])}>
            <div className={cx(rows['days'])}>
              {days.map((d, i) => (
                <div key={d.day} role="group" aria-labelledby={`${heading}${String(i)}`}>
                  <h3 id={`${heading}${String(i)}`} className={cx(rows['day'])}>
                    {dayName(d.day, timeOf(d.rows[0]))}
                  </h3>
                  <ol className={cx(rows['rows'])}>
                    {d.rows.map((e) => (
                      <AuditRow
                        key={e.id}
                        entry={e}
                        context={context}
                        isOpen={e.id === open}
                        toggle={() => {
                          set({ entry: e.id === open ? '' : e.id }, { replace: true });
                        }}
                      />
                    ))}
                  </ol>
                </div>
              ))}
              {q.hasNextPage && (
                <Older
                  isLoading={q.isFetchingNextPage}
                  failed={q.isFetchNextPageError ? tau('older.failed') : ''}
                  onPress={() => {
                    void q.fetchNextPage();
                  }}
                />
              )}
            </div>
          </div>
        </Section>
      )}
    </div>
  );
}
