/**
 * Explore's alert tool (#647 §4.2; ALR-040): the badge of the rules covering the shown query (the
 * board's `PanelAlertBadge`), and the list it opens: per rule its state, title, severity and
 * condition chip, "Matches ref B" when the query matched a ref other than A, the note of a
 * threshold on another query, and Open rule. Explore holds no link, so there is no Edit, Detach or
 * Re-sync. A failed read shows the "Alerts unavailable" chip instead (fail closed). The chart's
 * alert layer opens the list at a rule (`useAlertsList`), whose row takes focus; closing the list
 * returns focus to its opener.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from 'react';
import { Heading } from 'react-aria-components';
import { Link } from 'react-router';
import type { Tenant } from '../../api/types';
import { useSession } from '../../app/providers';
import type { PanelRule } from '../../alerts/boardAlerts';
import { exploreNote, type ExploreAlerts } from '../../alerts/exploreAlerts';
import { overlayCondition, ruleChip } from '../../alerts/ruleChip';
import { ruleStateText, severityHealth } from '../../alerts/states';
import { ta } from '../../alerts/t';
import { formatValue, type Unit } from '../../i18n/format';
import { cx } from '../../kit/cx';
import { Dialog } from '../../kit/Dialog';
import { Popover } from '../../kit/Popover';
import { StateEncoding, type State } from '../../theme/stateEncoding';
import { PanelAlertBadge } from '../board/PanelAlertBadge';
import listStyles from '../board/PanelAlerts.module.css';
import styles from './Explore.module.css';

/** The session's tenant of the route's slug (its scope epoch keys the alert read). */
export function useExploreTenant(slug: string): Tenant {
  const session = useSession();
  return useMemo(
    () => session.tenants.find((x) => x.slug === slug) ?? { slug, name: slug },
    [session.tenants, slug],
  );
}

/** A row's state colour: Firing in its severity's health, Error and NoData Unknown, else none. */
function rowHealth(state: string, severity: string): State | null {
  if (state === 'firing') return severityHealth(severity);
  return state === 'error' || state === 'nodata' ? 'unknown' : null;
}

/** The list's open state and the rule it opens at; closing returns focus to the opener. */
export function useAlertsList(): {
  readonly isOpen: boolean;
  readonly focusRule: string | null;
  readonly onOpenRule: (uid: string | null) => void;
  readonly onOpenChange: (open: boolean) => void;
} {
  const [isOpen, setOpen] = useState(false);
  const [focusRule, setFocusRule] = useState<string | null>(null);
  const returnTo = useRef<HTMLElement | null>(null);
  const onOpenRule = useCallback((uid: string | null): void => {
    const at = document.activeElement;
    returnTo.current = at instanceof HTMLElement && at !== document.body ? at : null;
    setFocusRule(uid);
    setOpen(true);
  }, []);
  const onOpenChange = useCallback((open: boolean): void => {
    setOpen(open);
    if (open) return;
    setFocusRule(null);
    const el = returnTo.current;
    returnTo.current = null;
    if (el?.isConnected === true) {
      requestAnimationFrame(() => {
        el.focus({ preventScroll: true });
      });
    }
  }, []);
  return { isOpen, focusRule, onOpenRule, onOpenChange };
}

function RuleRow({
  item,
  tenant,
  fmt,
  focused,
}: {
  readonly item: PanelRule;
  readonly tenant: string;
  readonly fmt: (v: number) => string;
  readonly focused: boolean;
}) {
  const { rule, panel } = item;
  const state = ruleStateText(rule.state);
  const health = rowHealth(rule.state, rule.severity);
  const chip = ruleChip(overlayCondition(rule.condition), rule.severity, rule.for, fmt);
  const href = `/t/${tenant}/alerts/rules/${encodeURIComponent(rule.uid)}`;
  const matched = panel.refs.length === 1 && panel.refs[0] === 'A';
  const note = exploreNote(item);
  return (
    <li
      className={cx(listStyles['row'])}
      data-alert-rule={rule.uid}
      data-state={rule.state}
      {...(focused ? { tabIndex: -1, 'data-focus-row': '' } : {})}
    >
      <div className={cx(listStyles['head'])}>
        <span
          className={cx(
            listStyles['state'],
            health === null ? undefined : StateEncoding[health].className,
          )}
          data-state={rule.state}
          data-health={health ?? undefined}
        >
          {state.glyph} {state.name}
        </span>
        <span className={cx(listStyles['title'])}>{rule.title}</span>
        <span className={cx(listStyles['severity'])}>{rule.severity}</span>
      </div>
      <div className={cx(listStyles['chip'])}>{chip}</div>
      {(!matched || note !== null) && (
        <div className={cx(listStyles['link'])} data-explore-match="">
          {!matched && <span>{ta('alerts.explore.matches', { refs: panel.refs.join(', ') })}</span>}
          {note !== null && <span data-explore-note="">{note}</span>}
        </div>
      )}
      <div
        className={cx(listStyles['actions'])}
        role="group"
        aria-label={ta('alerts.overlay.actions', { title: rule.title })}
      >
        <Link className={cx(listStyles['action'])} to={href}>
          {ta('alerts.overlay.open')}
        </Link>
      </div>
    </li>
  );
}

function Rows({
  alerts,
  fmt,
  focusRule,
}: {
  readonly alerts: ExploreAlerts;
  readonly fmt: (v: number) => string;
  readonly focusRule: string | null;
}) {
  const list = useRef<HTMLUListElement>(null);
  const shown = alerts.rules.length > 0;
  useEffect(() => {
    if (!shown || focusRule === null) return undefined;
    // After the dialog's own initial focus (its focus scope's, on mount).
    const id = requestAnimationFrame(() => {
      list.current?.querySelector<HTMLElement>('[data-focus-row]')?.focus();
    });
    return () => {
      cancelAnimationFrame(id);
    };
  }, [shown, focusRule]);
  if (!shown) return null;
  return (
    <ul ref={list} className={cx(listStyles['rows'])}>
      {alerts.rules.map((r) => (
        <RuleRow
          key={r.rule.uid}
          item={r}
          tenant={alerts.tenant}
          fmt={fmt}
          focused={r.rule.uid === focusRule}
        />
      ))}
    </ul>
  );
}

/**
 * The Result toolbar's alert tool: the badge and the list anchored by it; the "Alerts
 * unavailable" chip after a failed read; nothing without rules.
 */
export function ExploreAlertsTool(p: {
  readonly alerts: ExploreAlerts;
  readonly unit: Unit | null;
  readonly isOpen: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly focusRule: string | null;
}): JSX.Element | null {
  const { alerts, unit, isOpen, onOpenChange, focusRule } = p;
  const anchor = useRef<HTMLSpanElement>(null);
  const fmt = useCallback((v: number): string => formatValue(v, unit ?? { kind: 'none' }), [unit]);
  // The rules went (a failed read, another query): an open list closes with them.
  const none = alerts.rules.length === 0;
  useEffect(() => {
    if (none && isOpen) onOpenChange(false);
  }, [none, isOpen, onOpenChange]);
  if (alerts.failed) {
    return (
      <span
        className={cx(styles['alertsUnavailable'])}
        role="status"
        aria-label={ta('alerts.explore.unavailable')}
        title={ta('alerts.explore.unavailableHint')}
        data-explore-alerts-unavailable=""
      >
        {ta('alerts.explore.unavailable')}
      </span>
    );
  }
  if (none) return null;
  return (
    <span ref={anchor} className={cx(listStyles['anchor'])} data-explore-alerts="">
      <PanelAlertBadge
        rules={alerts.rules}
        onPress={() => {
          onOpenChange(true);
        }}
      />
      {isOpen && (
        <Popover placement="bottom end" isOpen onOpenChange={onOpenChange} triggerRef={anchor} wash>
          <Dialog
            aria-label={ta('alerts.explore.list')}
            className={cx(listStyles['list'])}
            data-explore-alerts-list=""
          >
            <Heading slot="title" className={cx(listStyles['heading'])}>
              {ta('alerts.explore.heading')}
            </Heading>
            <Rows alerts={alerts} fmt={fmt} focusRule={focusRule} />
          </Dialog>
        </Popover>
      )}
    </span>
  );
}
