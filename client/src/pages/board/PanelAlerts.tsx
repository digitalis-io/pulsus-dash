/**
 * The panel's linked rules (ALR-091, ALR-094; #526 §4.4): the list of every rule linked to the
 * panel, opened from the header badge or the menu's "Alerts (n)", and the same rows in the
 * Inspector. A row shows the rule's state, title, severity, condition chip and link state, and its
 * actions: Edit (the panel's alert window on a board, #527; else the rule page), Open rule (the rule
 * page), Compare and Re-sync… when the link drifted (the link's dialog over the board, #674; else
 * the rule page's links),
 * Detach (confirmed; the link route, #530: a new rule version without this panel's link, also for
 * a board editor who cannot read the rule), History (#793: its alerts over the page's range; one for all
 * the panel's rules is on top) and Silence, not available yet. A failed
 * read leaves no row; an open list then says the alerts are unavailable. In Explore (#647,
 * `BoardAlerts.explore`) a row shows "Matches ref B" and the threshold's note instead of the link
 * state, and only Open rule and History.
 */
import { QueryClientContext } from '@tanstack/react-query';
import { useCan } from '../../app/can';
import { useContext, useEffect, useId, useRef, useState, type JSX, type RefObject } from 'react';
import { Heading } from 'react-aria-components';
import { Link, useLocation } from 'react-router';
import type { Api } from '../../api/Api';
import { useApi } from '../../app/providers';
import {
  ForbiddenError,
  isApiError,
  RuleConflictError,
  RuleManagedError,
  type AlertRuleOverlay,
  type DetachOutcome,
} from '../../api/types';
import { AlertWindowPanelContext, useAlertAuthoring } from '../../alerts/authoring';
import {
  BoardAlertsContext,
  usePanelAlerts,
  type BoardAlerts,
  type PanelRule,
} from '../../alerts/boardAlerts';
import { stoppedText, type DataStopped } from '../../alerts/dataStopped';
import { exploreNote } from '../../alerts/exploreAlerts';
import { historyOf } from '../../alerts/history/address';
import { linkStateTexts } from '../../alerts/links/text';
import { overlayCondition, ruleChip } from '../../alerts/ruleChip';
import { ruleStateText, severityHealth } from '../../alerts/states';
import { ta } from '../../alerts/t';
import { formatValue, type Unit } from '../../i18n/format';
import { Button } from '../../kit/Button';
import { cx } from '../../kit/cx';
import { Dialog } from '../../kit/Dialog';
import { Popover } from '../../kit/Popover';
import { useTimeContext } from '../../state/useTimeContext';
import { StateEncoding, type State } from '../../theme/stateEncoding';
import { PanelAlertBadge } from './PanelAlertBadge';
import styles from './PanelAlerts.module.css';

/** A stale `If-Match` is read again and the save retried this many times (T16 Table 4.17b). */
const DETACH_RETRIES = 4;

/** A value without a panel format: three significant digits, no unit. */
const plain = (v: number): string => formatValue(v, { kind: 'none' });

/** What its row says of a rule whose alerts fire without data. */
const fires = (c: AlertRuleOverlay['counts']): number =>
  c.firing + c.silenced + c.maintenance + c.error;
const stoppedLine = (rule: AlertRuleOverlay, s: DataStopped, tz: string): string =>
  `⊘ ${stoppedText(s, fires(rule.counts), Date.now(), tz)}`;

function StoppedLine(p: { readonly rule: AlertRuleOverlay; readonly stopped: DataStopped }) {
  const { timeZone } = useTimeContext();
  return (
    <div className={cx(styles['link'], StateEncoding.unknown.className)} data-data-stopped="">
      {stoppedLine(p.rule, p.stopped, timeZone)}
    </div>
  );
}

/** A row's state colour: Firing in its severity's health, Error and NoData Unknown, else none. */
function rowHealth(state: string, severity: string): State | null {
  if (state === 'firing') return severityHealth(severity);
  return state === 'error' || state === 'nodata' ? 'unknown' : null;
}

/**
 * Detaches the rule from the board panel through the link route (#530 §3.6): with the rule's ETag
 * when the caller can read it, without one when it cannot (a board editor, answered 204). A stale
 * tag is retried with the current one (≤ 4 retries); a 404 after a retry is another detach that
 * won. A managed rule (`RuleManagedError`) and a refusal (`ForbiddenError`) are not retried.
 */
async function detach(api: Api, uid: string, board: string, panel: string): Promise<DetachOutcome> {
  let etag: string | null;
  try {
    etag = (await api.getAlertRule(uid)).etag;
  } catch (e) {
    if (!isApiError(e, 'notFound')) throw e;
    etag = null;
  }
  for (let attempt = 0; ; attempt++) {
    try {
      return await api.detachAlertRuleLink(uid, etag, board, panel);
    } catch (e) {
      if (attempt > 0 && isApiError(e, 'notFound')) return { kind: 'detached' };
      if (!(e instanceof RuleConflictError) || attempt >= DETACH_RETRIES) throw e;
      etag = e.current.etag;
    }
  }
}

/** The history of the rules, over the range that the page shows (#793). */
function HistoryLink(p: {
  readonly tenant: string;
  readonly rules: readonly string[];
}): JSX.Element {
  const range = new URLSearchParams(useLocation().search);
  const { from, to } = { from: range.get('from') ?? 'now-1h', to: range.get('to') ?? 'now' };
  return (
    <Link className={cx(styles['action'])} to={historyOf(p.tenant, p.rules, { from, to })}>
      {ta('alerts.overlay.history')}
    </Link>
  );
}

function RuleRow({
  item,
  panelId,
  ctx,
  focused,
}: {
  readonly item: PanelRule;
  readonly panelId: string;
  readonly ctx: BoardAlerts;
  /** The row the list opens at (#526 part B: a chart chip or lane): it takes focus. */
  readonly focused: boolean;
}) {
  const api = useApi();
  // On a board, Edit opens the rule in the panel's alert window (#527 §4.1).
  const authoring = useAlertAuthoring();
  const mayWrite = useCan('alert.rule.write');
  // Outside a query client (a bare Inspector) there is no read to refresh.
  const queryClient = useContext(QueryClientContext);
  const notYetId = useId();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  // Why the last detach was refused (managed, or a missing permission), shown in the confirmation.
  const [refusal, setRefusal] = useState<string | null>(null);
  const { rule, panel } = item;
  const state = ruleStateText(rule.state);
  const health = rowHealth(rule.state, rule.severity);
  const fmt = ctx.formats.get(panelId) ?? plain;
  const chip = ruleChip(overlayCondition(rule.condition), rule.severity, rule.for, fmt);
  const href = `/t/${ctx.tenant}/alerts/rules/${encodeURIComponent(rule.uid)}`;
  const panelTitle = ctx.titles.get(panelId) ?? panelId;
  const onDetach = (): void => {
    setBusy(true);
    setRefusal(null);
    detach(api, rule.uid, ctx.board, panelId).then(
      (out) => {
        setBusy(false);
        setConfirming(false);
        // A reader's save is the rule's new head; a board editor's detach leaves no rule to keep.
        if (out.kind === 'saved') queryClient?.setQueryData(['alertRule', rule.uid], out.rule);
        else queryClient?.removeQueries({ queryKey: ['alertRule', rule.uid] });
        ctx.announce(ta('alerts.overlay.detached', { title: rule.title, panel: panelTitle }));
        void queryClient?.invalidateQueries({ queryKey: ['data', 'alerts'] });
      },
      (e: unknown) => {
        setBusy(false);
        if (e instanceof RuleManagedError) setRefusal(ta('alerts.overlay.detachManaged'));
        else if (e instanceof ForbiddenError) setRefusal(ta('alerts.overlay.detachForbidden'));
        else ctx.announce(ta('alerts.overlay.detachFailed', { title: rule.title }));
      },
    );
  };
  return (
    <li
      className={cx(styles['row'])}
      data-alert-rule={rule.uid}
      data-state={rule.state}
      {...(focused ? { tabIndex: -1, 'data-focus-row': '' } : {})}
    >
      <div className={cx(styles['head'])}>
        <span
          className={cx(
            styles['state'],
            health === null ? undefined : StateEncoding[health].className,
          )}
          data-state={rule.state}
          data-health={health ?? undefined}
        >
          {state.glyph} {state.name}
        </span>
        <span className={cx(styles['title'])}>{rule.title}</span>
        <span className={cx(styles['severity'])}>{rule.severity}</span>
      </div>
      <div className={cx(styles['chip'])}>{chip}</div>
      {rule.dataStopped !== undefined && rule.state !== 'paused' && (
        <StoppedLine rule={rule} stopped={rule.dataStopped} />
      )}
      {ctx.explore ? (
        <div className={cx(styles['link'])}>
          {(panel.refs.length !== 1 || panel.refs[0] !== 'A') && (
            <span>{ta('alerts.explore.matches', { refs: panel.refs.join(', ') })}</span>
          )}
          <span>{exploreNote(item)}</span>
        </div>
      ) : (
        <div
          className={cx(
            styles['link'],
            panel.link.state === 'drifted' ? StateEncoding.degraded.className : undefined,
          )}
          data-link={panel.link.state}
        >
          {linkStateTexts(panel.link).map((x) => (
            <span key={x}>{x}</span>
          ))}
        </div>
      )}
      {ctx.explore ? (
        <div className={cx(styles['actions'])}>
          <Link className={cx(styles['action'])} to={href}>
            {ta('alerts.overlay.open')}
          </Link>
          <HistoryLink tenant={ctx.tenant} rules={[rule.uid]} />
        </div>
      ) : confirming ? (
        <div className={cx(styles['confirm'])}>
          <p>{ta('alerts.overlay.detachQuestion', { title: rule.title })}</p>
          {refusal !== null && (
            <p className={cx(styles['refusal'], StateEncoding.degraded.className)} role="alert">
              {refusal}
            </p>
          )}
          <div className={cx(styles['actions'])}>
            <Button variant="primary" isDisabled={busy} onPress={onDetach}>
              {ta('alerts.overlay.detachConfirm')}
            </Button>
            <Button
              variant="ghost"
              isDisabled={busy}
              onPress={() => {
                setConfirming(false);
                setRefusal(null);
              }}
            >
              {ta('alerts.overlay.detachKeep')}
            </Button>
          </div>
        </div>
      ) : (
        <div
          className={cx(styles['actions'])}
          role="group"
          aria-label={ta('alerts.overlay.actions', { title: rule.title })}
        >
          {!mayWrite ? null : authoring === null ? (
            <Link className={cx(styles['action'])} to={href}>
              {ta('alerts.overlay.edit')}
            </Link>
          ) : (
            <Button
              variant="ghost"
              onPress={() => {
                authoring.open({ kind: 'edit', panelId, uid: rule.uid });
              }}
            >
              {ta('alerts.overlay.edit')}
            </Button>
          )}
          <Link className={cx(styles['action'])} to={href}>
            {ta('alerts.overlay.open')}
          </Link>
          {panel.link.state === 'drifted' &&
            (mayWrite ? (['compare', 'resync'] as const) : (['compare'] as const)).map((view) => {
              const label = ta(view === 'compare' ? 'alerts.drift.compare' : 'alerts.drift.resync');
              // On a board, the link's dialog over the board (#674 §4.1); else the rule's links.
              return authoring === null ? (
                <Link key={view} className={cx(styles['action'])} to={`${href}#links`}>
                  {label}
                </Link>
              ) : (
                <Button
                  key={view}
                  variant="ghost"
                  onPress={() => {
                    authoring.open({ kind: 'link', panelId, uid: rule.uid, view });
                  }}
                >
                  {label}
                </Button>
              );
            })}
          {mayWrite && (
            <Button
              variant="ghost"
              onPress={() => {
                setConfirming(true);
              }}
            >
              {ta('alerts.overlay.detach')}
            </Button>
          )}
          <HistoryLink tenant={ctx.tenant} rules={[rule.uid]} />
          <Button variant="ghost" isDisabled aria-describedby={notYetId}>
            {ta('alerts.overlay.silence')}
          </Button>
          <span id={notYetId} className={cx(styles['notYet'])}>
            {ta('alerts.overlay.notYet')}
          </span>
        </div>
      )}
    </li>
  );
}

/** The rows of the panel's rules (the list's and the Inspector's); none after a failed read. */
export function AlertRuleRows({
  panelId,
  rules,
  focusRule = null,
}: {
  readonly panelId: string;
  readonly rules: readonly PanelRule[];
  /** The row of this rule takes focus once shown (#526 part B). */
  readonly focusRule?: string | null;
}) {
  const ctx = useContext(BoardAlertsContext);
  const list = useRef<HTMLUListElement>(null);
  const shown = !ctx.failed && rules.length > 0;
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
    <ul ref={list} className={cx(styles['rows'])}>
      {rules.map((r) => (
        <RuleRow
          key={r.rule.uid}
          item={r}
          panelId={panelId}
          ctx={ctx}
          focused={r.rule.uid === focusRule}
        />
      ))}
    </ul>
  );
}

/** The list in a popover by the badge: every linked rule, or "Alerts unavailable". */
export function PanelAlertsList({
  panelId,
  title,
  rules,
  isOpen,
  onOpenChange,
  triggerRef,
  focusRule = null,
  label = ta('alerts.overlay.list', { title }),
}: {
  readonly panelId: string;
  readonly title: string;
  readonly rules: readonly PanelRule[];
  readonly isOpen: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly triggerRef: RefObject<HTMLElement | null>;
  /** The row of this rule takes focus (#526 part B). */
  readonly focusRule?: string | null;
  /** The dialog's name: "Alerts: ‹title›" on a board. */
  readonly label?: string;
}) {
  const { failed, tenant } = useContext(BoardAlertsContext);
  return (
    <Popover
      placement="bottom end"
      isOpen={isOpen}
      onOpenChange={onOpenChange}
      triggerRef={triggerRef}
      wash
    >
      <Dialog aria-label={label} className={cx(styles['list'])} data-panel-alerts="">
        <Heading slot="title" className={cx(styles['heading'])}>
          {ta('alerts.overlay.heading')}
        </Heading>
        {failed ? (
          <p className={cx(styles['unavailable'])}>
            {ta('alerts.overlay.unavailable')}
            <span className={cx(styles['hint'])}>{ta('alerts.overlay.unavailableHint')}</span>
          </p>
        ) : (
          <>
            {rules.length > 1 && (
              <div className={cx(styles['actions'])}>
                <HistoryLink tenant={tenant} rules={rules.map((r) => r.rule.uid).slice(0, 50)} />
              </div>
            )}
            <AlertRuleRows panelId={panelId} rules={rules} focusRule={focusRule} />
          </>
        )}
      </Dialog>
    </Popover>
  );
}

/**
 * The header's alert tool: the badge, and the list anchored by it (opened by the badge or the
 * menu's "Alerts (n)"). The anchor stays when the badge goes, so an open list can say the alerts
 * are unavailable. Writes the panel's value format and title for the Inspector's rows.
 */
export function PanelAlertsTool({
  panelId,
  title,
  unit,
  isOpen,
  onOpenChange,
  focusRule,
}: {
  readonly panelId: string;
  readonly title: string;
  readonly unit: Unit | null;
  readonly isOpen: boolean;
  readonly onOpenChange: (open: boolean) => void;
  /**
   * The rule whose row takes focus as the list opens (#526 part B: a chart chip or an alert lane
   * span opened it); null: the list's own first focus.
   */
  readonly focusRule?: string | null;
}) {
  const rules = usePanelAlerts(panelId);
  const { formats, titles } = useContext(BoardAlertsContext);
  const anchor = useRef<HTMLSpanElement>(null);
  // The panel's alert window opening (a row's Edit) closes the list under it (#527).
  const windowOpen = useContext(AlertWindowPanelContext) === panelId;
  useEffect(() => {
    if (windowOpen && isOpen) onOpenChange(false);
  }, [windowOpen, isOpen, onOpenChange]);
  useEffect(() => {
    formats.set(panelId, unit === null ? plain : (v) => formatValue(v, unit));
    titles.set(panelId, title);
    return () => {
      formats.delete(panelId);
      titles.delete(panelId);
    };
  }, [formats, titles, panelId, unit, title]);
  return (
    <span ref={anchor} className={cx(styles['anchor'])}>
      <PanelAlertBadge
        rules={rules}
        onPress={() => {
          onOpenChange(true);
        }}
      />
      {isOpen && (
        <PanelAlertsList
          panelId={panelId}
          title={title}
          rules={rules}
          isOpen
          onOpenChange={onOpenChange}
          triggerRef={anchor}
          focusRule={focusRule ?? null}
        />
      )}
    </span>
  );
}
