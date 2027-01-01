/**
 * Alerts › Contact points (#763 §4.2; ALR-060, ALR-063): where alerts can go, by name, with the
 * integrations, the roles, how many routes use each one and its deliveries in the last hour. The
 * search (`q` in the URL, `/` focuses it) finds a name, a uid or a kind. An organisation without one
 * is led to its first.
 */
import { useQuery } from '@tanstack/react-query';
import { useCan } from '../../../app/can';
import { useEffect, useMemo, useRef, useState, type JSX } from 'react';
import { Link } from 'react-router';
import type { ContactPointSummary } from '../../../api/types';
import { ROLES } from '../../../alerts/contacts/draft';
import { kindLabel } from '../../../alerts/contacts/kinds';
import { tc } from '../../../alerts/contacts/t';
import { HUES } from '../../../alerts/hues';
import { healthMark, markedNames } from '../../../alerts/contacts/week';
import { useApi } from '../../../app/providers';
import { preloadRoute } from '../../../app/routeModules';
import { formatDate, formatMoment, formatTime } from '../../../i18n/format';
import { t } from '../../../i18n/t';
import { Bar, ChipRow } from '../../../kit/Bar';
import { Button } from '../../../kit/Button';
import { ButtonLink } from '../../../kit/ButtonLink';
import { cx } from '../../../kit/cx';
import { EmptyState } from '../../../kit/EmptyState';
import { Icon } from '../../../kit/Icon';
import { inTextField } from '../../../kit/inTextField';
import { Section } from '../../../kit/Section';
import { listTable } from '../../../kit/table';
import { FilterField } from '../../../shell/tree/FilterField';
import { usePageTitle } from '../../../shell/PageTitle';
import { useShellRoute } from '../../../shell/useShellRoute';
import { useContactSearch } from '../../../state/contactListParams';
import { contextSearchString } from '../../../state/contextSearch';
import { stillOn, useRouterInstance } from '../../../state/useLeaving';
import { useTimeContext } from '../../../state/useTimeContext';
import pages from '../../pages.module.css';
import { HealthTag } from '../shared/HealthTag';
import { KindIcon } from '../shared/KindIcon';
import { relativeTime } from '../shared/relativeTime';
import { useContactPoints } from '../shared/useContactPoints';
import { routesText } from '../shared/UsedByList';
import styles from './Contacts.module.css';

const NOTHING = (): void => undefined;

/** The rows shown at first, and the most each Show more adds. */
const PAGE = 100;

function matches(p: ContactPointSummary, needle: string): boolean {
  return [p.name, p.uid, ...p.integrations.flatMap((i) => [i.kind, kindLabel(i.kind)])].some((s) =>
    s.toLowerCase().includes(needle),
  );
}

/** The kinds a point sends to, each once: enabled when any of that kind is. */
function kindsOf(p: ContactPointSummary): { kind: string; on: boolean; n: number }[] {
  const out: { kind: string; on: boolean; n: number }[] = [];
  for (const i of p.integrations) {
    const same = out.find((x) => x.kind === i.kind);
    if (same === undefined) out.push({ kind: i.kind, on: !i.disabled, n: 1 });
    else {
      same.on ||= !i.disabled;
      same.n += 1;
    }
  }
  return out;
}

export function ContactPointsPage(): JSX.Element {
  usePageTitle(tc('contacts.title'));
  const api = useApi();
  const { tenant } = useShellRoute();
  const { search, timeZone } = useTimeContext();
  const [q, setQ] = useContactSearch();
  const [text, setText] = useState(q);
  const [shown, setShown] = useState(PAGE);
  const router = useRouterInstance();
  const box = useRef<HTMLInputElement>(null);
  const list = useContactPoints();
  const status = useQuery({
    queryKey: ['alertingStatus'],
    queryFn: ({ signal }) => api.alertingStatus(signal),
    refetchOnWindowFocus: 'always',
    retry: false,
  });

  // The URL follows the box a moment after typing stops; Back and Forward move the box.
  const written = useRef(q);
  useEffect(() => {
    if (q !== written.current) {
      written.current = q;

      setText(q);
    }
  }, [q]);
  useEffect(() => {
    const next = text.trim();
    if (next === written.current) return undefined;
    const entry = router?.state.location.key ?? null;
    const id = window.setTimeout(() => {
      // A click may have left the list, or be on its way to: its page is not taken back.
      if (!stillOn(router, entry)) return;
      written.current = next;
      setQ(next);
    }, 250);
    return () => {
      window.clearTimeout(id);
    };
  }, [text, setQ, router]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== '/' || e.metaKey || e.ctrlKey || e.altKey || inTextField(e.target)) return;
      e.preventDefault();
      box.current?.focus();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, []);

  const health = useMemo(
    () =>
      new Map(
        status.data?.contactPoints.map((p) => [
          p.uid,
          { delivered: p.delivered1h, failed: p.failed1h, unsent: p.unsent1h ?? 0 },
        ]),
      ),
    [status.data],
  );
  const to = (uid: string) => ({
    pathname: `/t/${tenant}/alerts/contact-points/${uid}`,
    search: contextSearchString(search),
  });
  const preload = (): void => {
    preloadRoute('contactPoint');
  };
  const mayWrite = useCan('alert.contact.write');
  const add = mayWrite && (
    <ButtonLink variant="primary" to={to('new')} onPointerEnter={preload} onFocus={preload}>
      <Icon name="plus" />
      {tc('contacts.list.add')}
    </ButtonLink>
  );

  const items = list.data?.items ?? [];
  const needle = text.trim().toLowerCase();
  const found = needle === '' ? items : items.filter((p) => matches(p, needle));

  const row = (p: ContactPointSummary): JSX.Element => {
    // Absent from a replica of an earlier release.
    const marked = markedNames(p.integrations, p.lastFailed ?? []);
    const updated = Date.parse(p.updatedAt);
    return (
      <tr key={p.uid}>
        <td>
          <span className={cx(styles['nameCell'])}>
            {p.uid === 'new' ? (
              <span className={cx(styles['reserved'])}>
                {p.name}
                <span className={cx(styles['hint'])}>{tc('contacts.list.reserved')}</span>
              </span>
            ) : (
              <Link
                to={to(p.uid)}
                className={cx(pages['rowLink'])}
                onPointerEnter={preload}
                onFocus={preload}
              >
                {p.name}
              </Link>
            )}
            {ROLES.filter((r) => p[r]).map((r) => (
              <span key={r} className={cx(styles['chip'], styles['chipRole'])}>
                {tc(`contacts.role.${r}`)}
              </span>
            ))}
            {p.managedBy !== undefined && (
              <span className={cx(styles['chip'])}>{tc('contacts.managed')}</span>
            )}
          </span>
        </td>
        <td>
          <span className={cx(styles['kinds'])}>
            {kindsOf(p).map((k) => (
              <span key={k.kind} className={cx(styles['kind'], !k.on && styles['kindOff'])}>
                <KindIcon kind={k.kind} small off={!k.on} />
                {k.on ? kindLabel(k.kind) : tc('contacts.list.off', { kind: kindLabel(k.kind) })}
                {k.n > 1 && <span className={cx(styles['hint'])}>{`×${String(k.n)}`}</span>}
              </span>
            ))}
            {p.integrations.length === 0 && (
              <span className={cx(styles['hint'])}>{tc('contacts.list.nowhere')}</span>
            )}
          </span>
        </td>
        <td className={cx(styles['meta'])}>
          {p.routeCount === undefined ? (
            <span>—</span>
          ) : (
            <span title={routesText(p.routeCount)}>{routesText(p.routeCount)}</span>
          )}
        </td>
        <td>
          <HealthTag
            mark={healthMark(health.get(p.uid) ?? null, marked !== null)}
            kinds={marked ?? []}
          />
        </td>
        <td className={cx(styles['meta'])}>
          <span title={`${formatDate(updated, timeZone)}, ${formatTime(updated, timeZone)}`}>
            {list.dataUpdatedAt - updated < 86_400_000
              ? relativeTime(updated, list.dataUpdatedAt, timeZone)
              : formatMoment(updated, list.dataUpdatedAt, timeZone)}
          </span>
        </td>
      </tr>
    );
  };

  const failed = (
    <>
      <p>{tc('contacts.list.failed')}</p>
      <Button onPress={() => void list.refetch()}>{tc('contacts.list.retry')}</Button>
    </>
  );
  let body: JSX.Element;
  if (list.isPending) {
    body = (
      <p className={cx(pages['muted'])} aria-busy="true">
        {t('app.loading')}
      </p>
    );
  } else if (list.isError && items.length === 0) {
    body = (
      <div className={cx(styles['failed'])} role="alert">
        {failed}
      </div>
    );
  } else if (items.length === 0) {
    body = (
      <EmptyState title={tc('contacts.list.empty')}>
        <p className={cx(pages['muted'])}>{tc('contacts.list.emptyBody')}</p>
      </EmptyState>
    );
  } else if (found.length === 0) {
    body = (
      <div role="status">
        <EmptyState title={tc('contacts.list.none', { q: text.trim() })} />
      </div>
    );
  } else {
    const left = Math.min(PAGE, found.length - shown);
    body = (
      <Section
        hue={HUES.points}
        title={tc('contacts.title')}
        isPadded
        count={
          <span role="status">
            <span aria-hidden="true">{found.length}</span>
            <span className={cx(styles['srOnly'])}>
              {found.length === 1
                ? tc('contacts.list.countOne')
                : tc('contacts.list.count', { n: found.length })}
            </span>
          </span>
        }
      >
        <div className={cx(styles['room'])}>
          <table className={cx(listTable, styles['table'])} aria-label={tc('contacts.title')}>
            <thead>
              <tr>
                <th scope="col" className={cx(styles['colName'])}>
                  {tc('contacts.list.name')}
                </th>
                <th scope="col" className={cx(styles['colKinds'])}>
                  {tc('contacts.list.sendsTo')}
                </th>
                <th scope="col" className={cx(styles['colUsed'])}>
                  {tc('contacts.list.usedBy')}
                </th>
                <th scope="col">{tc('contacts.list.health')}</th>
                <th scope="col" className={cx(styles['colUpdated'])}>
                  {tc('contacts.list.updated')}
                </th>
              </tr>
            </thead>
            <tbody>{found.slice(0, shown).map(row)}</tbody>
          </table>
        </div>
        {left > 0 && (
          <div className={cx(styles['showMore'])}>
            <Button
              onPress={() => {
                setShown(shown + PAGE);
              }}
            >
              {tc('contacts.list.more', { n: left })}
            </Button>
          </div>
        )}
      </Section>
    );
  }

  return (
    <div className={cx(pages['page'], styles['page'])}>
      <Bar
        label={tc('contacts.list.actions')}
        actions={add}
        chosen={
          items.length > 0 && (
            <ChipRow>
              <div className={cx(styles['find'])}>
                <FilterField
                  ref={box}
                  label={tc('contacts.list.search')}
                  hint={tc('contacts.list.placeholder')}
                  text={text}
                  count={null}
                  onText={setText}
                  onClear={() => {
                    setText('');
                  }}
                  onDown={NOTHING}
                  onEnter={NOTHING}
                />
              </div>
            </ChipRow>
          )
        }
      />
      {list.data?.truncated === true && (
        <p className={cx(styles['hint'])}>{tc('contacts.list.truncated')}</p>
      )}
      {list.isError && items.length > 0 && (
        <div className={cx(styles['notice'])} role="status">
          <Icon name="info" />
          {failed}
        </div>
      )}
      {body}
    </div>
  );
}
