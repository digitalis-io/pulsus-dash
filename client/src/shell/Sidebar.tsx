/**
 * The left sidebar (D9, IA-021, VL-017): product mark and tenant switcher, main navigation with the
 * tree of boards (`BoardsNav`, #877) and the service map, Query, Alerts, the
 * Starred and Recent board groups, and a footer with Admin (administrators only), the data-source
 * status line (expanded only) and the collapse control. Collapsed, it is a 56 px icon rail with
 * tooltips. On a phone it is the content of a sheet (`PhoneMenu`), always whole.
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Focusable } from 'react-aria-components';
import { Link, useParams } from 'react-router';
import { preloadRoute, type RouteModuleId } from '../app/routeModules';
import { useCan } from '../app/can';
import { useSession } from '../app/providers';
import { t, type MessageId } from '../i18n/start';
import { Button } from '../kit/Button';
import { Icon, type IconName } from '../kit/Icon';
import { IconButton } from '../kit/IconButton';
import { Tooltip } from '../kit/Tooltip';
import { contextSearchString } from '../state/contextSearch';
import { useTimeContext } from '../state/useTimeContext';
import { motion } from '../styles/measures';
import type { SidebarState } from './sidebarState';
import { BoardsNav } from './BoardsNav';
import { DataSourceStatus } from './DataSourceStatus';
import { SidebarBoards } from './SidebarBoards';
import { SidebarWidth } from './SidebarWidth';
import { TenantSwitcher } from './TenantSwitcher';
import { isMapPath, useShellRoute } from './useShellRoute';
import styles from './Sidebar.module.css';
import { cx } from '../kit/cx';

interface NavItem {
  label: MessageId;
  /** A quiet word after the label: what a query language is for. */
  note?: MessageId;
  icon: IconName;
  path: string;
  module: RouteModuleId;
  /** Route ids for which the item is the current page. */
  ids: readonly string[];
}

const BOARDS: NavItem = {
  label: 'nav.boards',
  icon: 'layout-dashboard',
  path: 'boards',
  module: 'boards',
  ids: ['boards', 'board', 'boardHistory', 'deletedBoards'],
};
const METRICS: NavItem = {
  label: 'nav.metrics',
  note: 'nav.metricsNote',
  icon: 'chart-line',
  path: 'query/promql',
  module: 'metrics',
  ids: ['metrics'],
};
const LOGS: NavItem = {
  label: 'nav.logs',
  note: 'nav.logsNote',
  icon: 'scroll-text',
  path: 'query/logql',
  module: 'logs',
  ids: ['logs'],
};
const TRACES: NavItem = {
  label: 'nav.traces',
  note: 'nav.tracesNote',
  icon: 'list-tree',
  path: 'query/traceql',
  module: 'traces',
  ids: ['traces'],
};
const MAP: NavItem = {
  label: 'nav.map',
  icon: 'network',
  path: 'query/traceql/map',
  module: 'traces',
  ids: ['traceMap'],
};
const HISTORY: NavItem = {
  label: 'nav.alertHistory',
  icon: 'history',
  path: 'alerts/history',
  module: 'alertHistory',
  ids: ['alertHistory', 'alertEvent'],
};
const RULES: NavItem = {
  label: 'nav.rules',
  icon: 'bell',
  path: 'alerts/rules',
  module: 'alertRules',
  ids: ['alertRules', 'alertRuleNew', 'alertRule'],
};
const SILENCES: NavItem = {
  label: 'nav.silences',
  icon: 'bell-off',
  path: 'alerts/silences',
  module: 'silences',
  ids: ['silences', 'silenceNew', 'silenceEdit'],
};
const ROUTING: NavItem = {
  label: 'nav.routing',
  icon: 'git-branch',
  path: 'alerts/routing',
  module: 'routing',
  ids: ['routing'],
};
const CONTACT_POINTS: NavItem = {
  label: 'nav.contactPoints',
  icon: 'send',
  path: 'alerts/contact-points',
  module: 'contactPoints',
  ids: ['contactPoints', 'contactPointNew', 'contactPoint'],
};
const ADMIN: NavItem = {
  label: 'nav.admin',
  icon: 'settings',
  path: 'admin',
  module: 'admin',
  ids: ['admin', 'users', 'audit'],
};

interface NavLinkProps {
  item: NavItem;
  collapsed: boolean;
  /** The visible label: kept while the labels fade out on collapse. */
  showLabel: boolean;
  /** The current page is another row, inside this one (a board of the tree). */
  within?: boolean;
}

function NavAnchor({ item, collapsed, showLabel, within = false }: NavLinkProps) {
  const { routeId: route, tenant } = useShellRoute();
  const splat = useParams()['*'] ?? '';
  const { search } = useTimeContext();
  const isMap = route === 'traces' && isMapPath(splat);
  const routeId = isMap ? 'traceMap' : route;
  const current = !within && routeId !== undefined && item.ids.includes(routeId);
  const label = t(item.label);
  const note = item.note === undefined ? null : t(item.note);
  const whole = note === null ? label : `${label} ${note}`;
  const preload = (): void => {
    preloadRoute(item.module);
  };
  const link = (
    <Link
      to={{ pathname: `/t/${tenant}/${item.path}`, search: contextSearchString(search) }}
      className={cx(styles['link'])}
      aria-current={current ? 'page' : undefined}
      aria-label={collapsed ? whole : undefined}
      onPointerEnter={preload}
      onFocus={preload}
    >
      <Icon name={item.icon} />
      {showLabel && (
        <span className={cx(styles['label'])}>
          {note === null ? label : `${label} `}
          {note !== null && <span className={cx(styles['note'])}>{note}</span>}
        </span>
      )}
    </Link>
  );
  return (
    <Tooltip label={whole} isEnabled={collapsed}>
      <Focusable>{link}</Focusable>
    </Tooltip>
  );
}

function NavLink(p: NavLinkProps) {
  return (
    <li>
      <NavAnchor {...p} />
    </li>
  );
}

/**
 * The visible state: expanding shows the labels at once (they fade in as the column widens);
 * collapsing keeps them for the width transition so they fade out, then drops them.
 */
function useShownState(state: SidebarState): SidebarState {
  const [shown, setShown] = useState(state);
  const [prev, setPrev] = useState(state);
  if (state !== prev) {
    setPrev(state);
    if (state === 'expanded') setShown('expanded');
  }
  useEffect(() => {
    if (state !== 'collapsed' || shown === 'collapsed') return undefined;
    const id = window.setTimeout(() => {
      setShown('collapsed');
    }, motion.sidebar);
    return () => {
      window.clearTimeout(id);
    };
  }, [state, shown]);
  return state === 'expanded' ? 'expanded' : shown;
}

/**
 * The one current-row indicator: it slides (transform only, through `--indicator-y` in px) to the
 * `aria-current` link of the nav, and follows at once when the rows above that link change height.
 * Until it is placed (and in tests, where nothing has a layout), the row draws its own fill. A
 * board's row in the tree always does, and the indicator is hidden (#877).
 */
function useSelectionIndicator(key: string) {
  const nav = useRef<HTMLElement>(null);
  const indicator = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const root = nav.current;
    const mark = indicator.current;
    if (root === null || mark === null) return undefined;
    // The boards' list leaves room for these (`--tree-height`).
    const entries = root.querySelectorAll('[data-entries] > li').length;
    root.style.setProperty('--entries', String(entries));
    // Both scroll: the whole, or what is below the boards once they have a height of their own.
    const scrollers = [
      ...root.querySelectorAll<HTMLElement>('[data-sidebar-groups], [data-sidebar-rest]'),
    ];
    let frame = 0;
    let placed: { readonly row: HTMLElement; readonly top: number } | null = null;
    const live = (): void => {
      cancelAnimationFrame(frame);
      root.dataset['indicator'] = 'placed';
      frame = requestAnimationFrame(() => {
        root.dataset['indicator'] = 'live';
      });
    };
    const place = (): void => {
      const row = root.querySelector<HTMLElement>(':is(a, button)[aria-current="page"]');
      if (row === null || row.offsetHeight === 0) {
        delete root.dataset['indicator'];
        return;
      }
      const at = row.getBoundingClientRect();
      const view = row.closest('[data-sidebar-rest]')?.getBoundingClientRect();
      // Cut by the edge of what scrolls below the boards: the row draws its own fill, which is cut with it.
      if (view !== undefined && (at.top < view.top - 1 || at.bottom > view.bottom + 1)) {
        delete root.dataset['indicator'];
        return;
      }
      const top = at.top - root.getBoundingClientRect().top;
      const moved = placed?.row === row && placed.top !== top;
      // The first placement does not slide in from the top, nor does a row that moved.
      if (root.dataset['indicator'] === undefined || moved) live();
      placed = { row, top };
      mark.style.setProperty('--indicator-y', String(top));
    };
    place();
    for (const el of scrollers) el.addEventListener('scroll', place, { passive: true });
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(place);
    observer?.observe(root);
    for (const el of scrollers.flatMap((x) => [x, ...x.children])) observer?.observe(el);
    return () => {
      cancelAnimationFrame(frame);
      for (const el of scrollers) el.removeEventListener('scroll', place);
      observer?.disconnect();
    };
  }, [key]);
  return { nav, indicator };
}

export interface SidebarProps {
  state: SidebarState;
  onToggle: () => void;
  /** On a phone, in a sheet: whole, as wide as the sheet, with a button that closes it (`onToggle`). */
  sheet?: boolean;
  hidden?: boolean;
}

export function Sidebar({ state, onToggle, sheet = false, hidden = false }: SidebarProps) {
  const session = useSession();
  const { routeId, tenant } = useShellRoute();
  const { search } = useTimeContext();
  const collapsed = state === 'collapsed';
  const shown = useShownState(state);
  const showLabel = shown === 'expanded';
  const isAdmin = useCan('user.manage') && session.user.role === 'admin';
  const [routing, contacts] = [useCan('alert.policy.read'), useCan('alert.contact.read')];
  /** The current page is a board's row in the tree. */
  const [inTree, setInTree] = useState(false);
  const { nav: navRef, indicator: indicatorRef } = useSelectionIndicator(
    `${routeId ?? ''}|${tenant}|${shown}|${String(inTree)}`,
  );

  return (
    <aside
      className={cx(styles['sidebar'])}
      hidden={hidden}
      data-state={state}
      data-sheet={sheet ? '' : undefined}
      data-leaving={collapsed && showLabel ? '' : undefined}
    >
      <div className={cx(styles['top'])}>
        <Link
          to={{ pathname: `/t/${tenant}/boards`, search: contextSearchString(search) }}
          className={cx(styles['mark'])}
          aria-label={t('nav.home')}
          onPointerEnter={() => {
            preloadRoute('boards');
          }}
        >
          <Icon name="activity" className={cx(styles['markIcon'])} />
        </Link>
        {showLabel && <TenantSwitcher collapsed={false} />}
        {sheet && (
          <IconButton
            icon="x"
            aria-label={t('nav.closeMenu')}
            className={cx(styles['close'])}
            onPress={onToggle}
          />
        )}
      </div>
      {!showLabel && (
        <div className={cx(styles['rail'])}>
          <TenantSwitcher collapsed />
        </div>
      )}
      <nav ref={navRef} aria-label={t('nav.main')} className={cx(styles['nav'])}>
        <span ref={indicatorRef} className={cx(styles['indicator'])} aria-hidden="true" />
        <div className={cx(styles['groups'])} data-sidebar-groups="">
          <ul className={cx(styles['list'])}>
            <BoardsNav rail={!showLabel} sheet={sheet} marked={inTree} onMarked={setInTree}>
              <NavAnchor
                item={BOARDS}
                collapsed={collapsed}
                showLabel={showLabel}
                within={inTree}
              />
            </BoardsNav>
          </ul>
          <div className={cx(styles['rest'], showLabel && styles['apart'])} data-sidebar-rest="">
            <ul className={cx(styles['list'])} data-entries="">
              <NavLink item={MAP} collapsed={collapsed} showLabel={showLabel} />
            </ul>
            {showLabel && <h2 className={cx(styles['heading'])}>{t('nav.explore')}</h2>}
            <ul className={cx(styles['list'])} data-entries="">
              <NavLink item={METRICS} collapsed={collapsed} showLabel={showLabel} />
              <NavLink item={LOGS} collapsed={collapsed} showLabel={showLabel} />
              <NavLink item={TRACES} collapsed={collapsed} showLabel={showLabel} />
            </ul>
            {showLabel && <h2 className={cx(styles['heading'])}>{t('nav.alerts')}</h2>}
            <ul className={cx(styles['list'])} data-entries="">
              <NavLink item={HISTORY} collapsed={collapsed} showLabel={showLabel} />
              <NavLink item={RULES} collapsed={collapsed} showLabel={showLabel} />
              <NavLink item={SILENCES} collapsed={collapsed} showLabel={showLabel} />
              {routing && <NavLink item={ROUTING} collapsed={collapsed} showLabel={showLabel} />}
              {contacts && (
                <NavLink item={CONTACT_POINTS} collapsed={collapsed} showLabel={showLabel} />
              )}
            </ul>
            {showLabel && <SidebarBoards />}
          </div>
        </div>
        {isAdmin && (
          <ul className={cx(styles['list'], styles['footerLinks'])}>
            <NavLink item={ADMIN} collapsed={collapsed} showLabel={showLabel} />
          </ul>
        )}
      </nav>
      <div className={cx(styles['footer'])}>
        {showLabel && <DataSourceStatus tenant={session.tenants.find((x) => x.slug === tenant)} />}
        {!sheet && (
          <>
            <Button
              variant="ghost"
              className={cx(styles['toggle'])}
              aria-label={t(collapsed ? 'nav.expand' : 'nav.collapse')}
              aria-expanded={!collapsed}
              onPress={onToggle}
            >
              <Icon name={collapsed ? 'panel-left-open' : 'panel-left-close'} />
              {showLabel && <span className={cx(styles['label'])}>{t('nav.collapse')}</span>}
            </Button>
            {!collapsed && <SidebarWidth onCollapse={onToggle} />}
          </>
        )}
      </div>
    </aside>
  );
}
