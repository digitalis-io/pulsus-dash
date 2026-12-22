/**
 * Where the edited rule's alerts go (#764 §4.6, ALR-071): each contact point with the route that
 * leads there, the labels it depends on, and a warning when nobody is reached. Asked with the unsaved
 * title, severity and labels, a moment after they change.
 */
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useEffect, useState, type JSX } from 'react';
import { Link } from 'react-router';
import type { Destination, RoutingDestinationsRequest } from '../../api/types';
import { ta } from '../../alerts/t';
import { useApi } from '../../app/providers';
import { Button } from '../../kit/Button';
import { cx } from '../../kit/cx';
import { useShellRoute } from '../../shell/useShellRoute';
import { contextSearchString } from '../../state/contextSearch';
import { useTimeContext } from '../../state/useTimeContext';
import { StateEncoding } from '../../theme/stateEncoding';
import styles from './Alerts.module.css';

export type DestinationRule = NonNullable<RoutingDestinationsRequest['rule']>;

const warn = StateEncoding.degraded;

export function RuleDestination({
  rule,
  newTab,
}: {
  readonly rule: DestinationRule;
  /** Its links open a new tab: what is being edited here stays. */
  readonly newTab: boolean;
}): JSX.Element {
  const api = useApi();
  const { tenant } = useShellRoute();
  const { search } = useTimeContext();
  const now = JSON.stringify(rule);
  const [asked, setAsked] = useState(now);
  useEffect(() => {
    const id = window.setTimeout(() => {
      setAsked(now);
    }, 400);
    return () => {
      window.clearTimeout(id);
    };
  }, [now]);
  const answer = useQuery({
    queryKey: ['ruleDestination', asked],
    queryFn: ({ signal }) =>
      api.routingDestinations({ rule: JSON.parse(asked) as DestinationRule }, signal),
    placeholderData: keepPreviousData,
    refetchOnMount: 'always',
    // It may have been fixed in the tab its links open.
    refetchOnWindowFocus: 'always',
    retry: false,
  });
  const line = (tone: 'muted' | 'ok' | 'warn', key: string, children: JSX.Element | string) => (
    <p
      key={key}
      className={cx(styles['notifyLine'], tone === 'warn' && warn.className)}
      data-tone={tone}
    >
      {tone === 'warn' && <span aria-hidden="true">{`${warn.glyph} `}</span>}
      {children}
    </p>
  );
  const found = answer.data?.rules[0];
  const failed =
    (answer.isError || (answer.data !== undefined && found === undefined)) &&
    line(
      'warn',
      'failed',
      <>
        {ta('alerts.notify.failed')}{' '}
        <Button variant="ghost" onPress={() => void answer.refetch()}>
          {ta('alerts.pending.retry')}
        </Button>
      </>,
    );
  // An answer to this very question stays when it could not be asked again.
  if (found === undefined) return failed || line('muted', 'loading', ta('alerts.notify.loading'));

  const link = (path: string, text: string, params: [string, string][] = []): JSX.Element => (
    <Link
      className={cx(styles['notifyLink'])}
      {...(newTab ? { target: '_blank' } : {})}
      to={{ pathname: `/t/${tenant}/alerts/${path}`, search: contextSearchString(search, params) }}
    >
      {newTab ? `${text} ↗` : text}
    </Link>
  );
  /** The route that leads there, focused on the Routing page with this rule in Try it. */
  const by = (d: Destination): JSX.Element =>
    link(
      'routing',
      d.at.length === 0
        ? ta(d.certain ? 'alerts.notify.else' : 'alerts.notify.maybeElse')
        : ta('alerts.notify.route', {
            route: d.routeName === '' ? d.at.map((i) => i + 1).join('.') : d.routeName,
          }),
      [
        ['route', d.at.length === 0 ? '' : d.routeId],
        ...(rule.uid === undefined ? [] : [['rule', rule.uid] as [string, string]]),
      ],
    );
  // One line per contact point: the first route to it, or the one all alerts take.
  const place = (d: Destination): string =>
    `${d.contactPoint?.uid ?? `${d.nobody ?? ''} `}${d.ownerOfOrigin ? ' owner' : ''}`;
  const sorted = [...found.now].sort((a, b) => Number(b.certain) - Number(a.certain));
  const ways = sorted.filter((d, i) => sorted.findIndex((x) => place(x) === place(d)) === i);
  /** Someone gets every alert: a dead end beside it loses none. */
  const served = found.now.some((d) => d.certain && d.nobody === undefined);
  const set = found.depends.filter((l) => l !== 'pulsus_rule_uid');
  const { version, routedVersion } = answer.data ?? { version: 0, routedVersion: 0 };
  return (
    <div
      className={cx(styles['notifyLines'])}
      aria-live="polite"
      aria-busy={answer.isFetching || now !== asked}
    >
      {found.depends.length > 0 &&
        line(
          'muted',
          'depends',
          set.length === 0
            ? ta('alerts.notify.onceSaved')
            : ta('alerts.notify.depends', { labels: set.join(', ') }),
        )}
      {ways.map((d) => {
        const name = d.contactPoint?.name ?? '';
        if (d.nobody === undefined) {
          const to = ta(d.ownerOfOrigin ? 'alerts.notify.owner' : 'alerts.notify.to', { name });
          return line(
            'ok',
            d.routeId,
            <>
              {to} {by(d)}
            </>,
          );
        }
        const { nobody: why } = d;
        const sure = d.certain && !d.ownerOfOrigin;
        const what = served ? 'someNobody' : sure ? 'nobody' : 'mayNobody';
        const fix = ta(`alerts.notify.fix.${why}`, { name });
        return line(
          'warn',
          d.routeId,
          <>
            {ta(`alerts.notify.${what}`, { why: ta(`alerts.notify.${why}`, { name }) })}{' '}
            {why === 'missing'
              ? link('routing', fix, [['route', d.at.length === 0 ? '' : d.routeId]])
              : link(
                  why === 'no_default'
                    ? 'contact-points'
                    : `contact-points/${d.contactPoint?.uid ?? ''}`,
                  fix,
                )}
          </>,
        );
      })}
      {version !== routedVersion &&
        line('muted', 'taking', ta('alerts.notify.taking', { n: version }))}
      {failed}
    </div>
  );
}
