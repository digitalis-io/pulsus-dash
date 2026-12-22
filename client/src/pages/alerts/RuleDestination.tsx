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
import { cx } from '../../kit/cx';
import { useShellRoute } from '../../shell/useShellRoute';
import { contextSearchString } from '../../state/contextSearch';
import { useTimeContext } from '../../state/useTimeContext';
import { StateEncoding } from '../../theme/stateEncoding';
import styles from './Alerts.module.css';

export type DestinationRule = NonNullable<RoutingDestinationsRequest['rule']>;

const warn = StateEncoding.degraded;

/** The contact points shown; a rule whose labels the query sets may go to many. */
const SHOWN = 6;

export function RuleDestination({ rule }: { readonly rule: DestinationRule }): JSX.Element {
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
    retry: false,
  });
  const line = (tone: 'muted' | 'ok' | 'warn', key: string, children: JSX.Element | string) => (
    <p key={key} className={cx(styles['notifyLine'])} data-tone={tone}>
      {tone === 'warn' && (
        <span className={cx(styles['sevGlyph'], warn.className)} aria-hidden="true">
          {`${warn.glyph} `}
        </span>
      )}
      {children}
    </p>
  );
  const found = answer.data?.rules[0];
  if (answer.isError || (answer.data !== undefined && found === undefined)) {
    return line('warn', 'failed', ta('alerts.notify.failed'));
  }
  if (found === undefined) return line('muted', 'loading', ta('alerts.notify.loading'));

  const link = (path: string, text: string, params: [string, string][] = []): JSX.Element => (
    <Link
      className={cx(styles['notifyLink'])}
      to={{ pathname: `/t/${tenant}/alerts/${path}`, search: contextSearchString(search, params) }}
    >
      {text}
    </Link>
  );
  /** The route that leads there, focused on the Routing page with this rule in Try it. */
  const by = (d: Destination): JSX.Element =>
    link(
      'routing',
      d.at.length === 0
        ? ta('alerts.notify.else')
        : ta('alerts.notify.route', {
            route: d.routeName === '' ? d.at.map((i) => i + 1).join('.') : d.routeName,
          }),
      [
        ['route', d.at.length === 0 ? '' : d.routeId],
        ...(rule.uid === undefined ? [] : [['rule', rule.uid] as [string, string]]),
      ],
    );
  // One line per contact point: the first route to it.
  const ways = found.now.filter(
    (d, i) => found.now.findIndex((x) => x.contactPoint?.uid === d.contactPoint?.uid) === i,
  );
  const set = found.depends.filter((l) => l !== 'pulsus_rule_uid');
  const { version, routedVersion } = answer.data ?? { version: 0, routedVersion: 0 };
  return (
    <div className={cx(styles['notifyLines'])} aria-live="polite" aria-busy={answer.isFetching}>
      {found.depends.length > 0 &&
        line(
          'muted',
          'depends',
          set.length === 0
            ? ta('alerts.notify.onceSaved')
            : ta('alerts.notify.depends', { labels: set.join(', ') }),
        )}
      {ways.slice(0, SHOWN).map((d) => {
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
        const why = ta(`alerts.notify.${d.nobody}`, { name });
        const sure = d.certain && !d.ownerOfOrigin;
        return line(
          'warn',
          d.routeId,
          <>
            {ta(sure ? 'alerts.notify.nobody' : 'alerts.notify.mayNobody', { why })}{' '}
            {d.contactPoint === null
              ? by(d)
              : link(`contact-points/${d.contactPoint.uid}`, ta('alerts.notify.open', { name }))}
          </>,
        );
      })}
      {ways.length > SHOWN &&
        line('muted', 'more', ta('alerts.notify.more', { n: ways.length - SHOWN }))}
      {version !== routedVersion &&
        line('muted', 'taking', ta('alerts.notify.taking', { n: version }))}
    </div>
  );
}
