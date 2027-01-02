/**
 * Ancestors of the page title (IA-016): `Boards` on a board page, its history and the deleted boards, and the folders it is in (`BoardPlace`), `Explore` on Explore pages,
 * `Alerts` on History, Rules, Silences, Routing and Contact points, and `Alerts / Rules` or `Alerts / Contact points` on their
 * editors (#528, #763) and forms, and `Admin` on Users (#60). `Query` on the page that finds
 * traces, and `Traces` on one trace and on two, linked to it. The service map has none: it is an entry of its own.
 */
import type { ReactNode } from 'react';
import { Link, useParams } from 'react-router';
import { t, type MessageId } from '../i18n/start';
import { contextSearchString } from '../state/contextSearch';
import { useTimeContext } from '../state/useTimeContext';
import { isMapPath } from './useShellRoute';
import styles from './Header.module.css';
import { cx } from '../kit/cx';

/** The editors under Alerts: their list's path and name. */
const ALERT_EDITORS: Readonly<Record<string, readonly [string, MessageId]>> = {
  alertEvent: ['history', 'nav.alertHistory'],
  alertRuleNew: ['rules', 'nav.rules'],
  alertRule: ['rules', 'nav.rules'],
  silenceNew: ['silences', 'nav.silences'],
  silenceEdit: ['silences', 'nav.silences'],
  contactPointNew: ['contact-points', 'nav.contactPoints'],
  contactPoint: ['contact-points', 'nav.contactPoints'],
};

export function Breadcrumb({
  routeId,
  tenant,
  folders,
}: {
  routeId: string | undefined;
  tenant: string;
  /** Steps after the first: the folders around a board. */
  folders?: ReactNode;
}) {
  const { search } = useTimeContext();
  const splat = useParams()['*'] ?? '';
  const isInTraces = splat !== '';
  // The map has an entry of its own in the menu, and nothing above it.
  if (routeId === 'traces' && isMapPath(splat)) return null;
  let crumb;
  const editor = ALERT_EDITORS[routeId ?? ''];
  const isBoard = ['board', 'boardHistory', 'deletedBoards'].includes(routeId ?? '');
  const isInAdmin = routeId === 'users' || routeId === 'audit';
  if (isBoard || isInAdmin || (routeId === 'traces' && isInTraces)) {
    const [path, name] = isBoard
      ? (['boards', 'nav.boards'] as const)
      : isInAdmin
        ? (['admin', 'nav.admin'] as const)
        : (['query/traceql', 'breadcrumb.traces'] as const);
    crumb = (
      <Link
        to={{ pathname: `/t/${tenant}/${path}`, search: contextSearchString(search) }}
        className={cx(styles['crumbLink'])}
      >
        {t(name)}
      </Link>
    );
  } else if (routeId === 'metrics' || routeId === 'logs' || routeId === 'traces') {
    crumb = <span className={cx(styles['crumbText'])}>{t('nav.explore')}</span>;
  } else if (
    ['alertRules', 'alertHistory', 'silences', 'routing', 'contactPoints'].includes(routeId ?? '')
  ) {
    crumb = <span className={cx(styles['crumbText'])}>{t('nav.alerts')}</span>;
  } else if (editor !== undefined) {
    const [list, name] = editor;
    return (
      <nav aria-label={t('breadcrumb.label')} className={cx(styles['breadcrumb'])}>
        <ol className={cx(styles['crumbs'])}>
          <li className={cx(styles['crumb'])}>
            <span className={cx(styles['crumbText'])}>{t('nav.alerts')}</span>
            <span className={cx(styles['separator'])} aria-hidden="true">
              /
            </span>
          </li>
          <li className={cx(styles['crumb'])}>
            <Link
              to={{ pathname: `/t/${tenant}/alerts/${list}`, search: contextSearchString(search) }}
              className={cx(styles['crumbLink'])}
            >
              {t(name)}
            </Link>
            <span className={cx(styles['separator'])} aria-hidden="true">
              /
            </span>
          </li>
        </ol>
      </nav>
    );
  } else {
    return null;
  }
  return (
    <nav aria-label={t('breadcrumb.label')} className={cx(styles['breadcrumb'])}>
      <ol className={cx(styles['crumbs'])}>
        <li className={cx(styles['crumb'])}>
          {crumb}
          <span className={cx(styles['separator'])} aria-hidden="true">
            /
          </span>
        </li>
        {folders}
      </ol>
    </nav>
  );
}
