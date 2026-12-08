/**
 * The panel's linked rules (ALR-091, ALR-094; #526 §4.4): the list of every rule linked to the
 * panel, opened from the header badge or the menu's "Alerts (n)", and the same rows in the
 * Inspector. A row shows the rule's state, title, severity, condition chip and link state, and its
 * actions: Edit and Open rule (the rule page), Re-sync… when the link drifted (the page's links),
 * Detach (confirmed; a new rule version without this panel's link) and History and Silence, not
 * available yet. A failed read leaves no row; an open list then says the alerts are unavailable.
 */
import { QueryClientContext } from '@tanstack/react-query';
import { useContext, useEffect, useId, useRef, useState, type RefObject } from 'react';
import { Heading } from 'react-aria-components';
import { Link } from 'react-router';
import type { Api } from '../../api/Api';
import { useApi } from '../../app/providers';
import { RuleConflictError, type AlertOverlayPanel } from '../../api/types';
import {
  BoardAlertsContext,
  usePanelAlerts,
  type BoardAlerts,
  type PanelRule,
} from '../../alerts/boardAlerts';
import { detachFromPanel } from '../../alerts/linkIntent';
import { ruleChip } from '../../alerts/ruleChip';
import type { RuleCondition } from '../../alerts/spec';
import { ruleStateText, severityHealth } from '../../alerts/states';
import { ta } from '../../alerts/t';
import { formatValue, type Unit } from '../../i18n/format';
import { Button } from '../../kit/Button';
import { cx } from '../../kit/cx';
import { Dialog } from '../../kit/Dialog';
import { Popover } from '../../kit/Popover';
import { StateEncoding, type State } from '../../theme/stateEncoding';
import { PanelAlertBadge } from './PanelAlertBadge';
import styles from './PanelAlerts.module.css';

/** A stale `If-Match` is read again and the save retried this many times (T16 Table 4.17b). */
const DETACH_RETRIES = 4;

/** A value without a panel format: three significant digits, no unit. */
const plain = (v: number): string => formatValue(v, { kind: 'none' });

/** The head spec's condition as the wire carries it (verbatim): a type that is not a string is ''. */
function conditionOf(c: Readonly<Record<string, unknown>>): RuleCondition {
  return { ...c, type: typeof c['type'] === 'string' ? c['type'] : '' };
}

/** The link state's texts: in sync, not checked, or the drift messages (T16 Table 4.17a). */
function linkTexts(link: AlertOverlayPanel['link']): string[] {
  switch (link.state) {
    case 'inSync':
      return [ta('alerts.overlay.link.inSync')];
    case 'unverified':
      return [ta('alerts.overlay.link.unverified')];
    case 'drifted': {
      const d = link.drift ?? 'both';
      return [
        ...(d === 'rule' ? [] : [`≠ ${ta('alerts.overlay.link.panel')}`]),
        ...(d === 'panel' ? [] : [`≠ ${ta('alerts.overlay.link.rule')}`]),
      ];
    }
  }
}

/** A row's state colour: Firing in its severity's health, Error and NoData Unknown, else none. */
function rowHealth(state: string, severity: string): State | null {
  if (state === 'firing') return severityHealth(severity);
  return state === 'error' || state === 'nodata' ? 'unknown' : null;
}

/** Saves the rule without the board panel's link; a stale tag is read again (≤ 4 retries). */
async function detach(api: Api, uid: string, board: string, panel: string): Promise<void> {
  let rule = await api.getAlertRule(uid);
  for (let attempt = 0; ; attempt++) {
    try {
      await api.saveAlertRule(uid, rule.etag, detachFromPanel(rule.spec, board, panel));
      return;
    } catch (e) {
      if (!(e instanceof RuleConflictError) || attempt >= DETACH_RETRIES) throw e;
      rule = e.current;
    }
  }
}

function RuleRow({
  item,
  panelId,
  ctx,
}: {
  readonly item: PanelRule;
  readonly panelId: string;
  readonly ctx: BoardAlerts;
}) {
  const api = useApi();
  // Outside a query client (a bare Inspector) there is no read to refresh.
  const queryClient = useContext(QueryClientContext);
  const notYetId = useId();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const { rule, panel } = item;
  const state = ruleStateText(rule.state);
  const health = rowHealth(rule.state, rule.severity);
  const fmt = ctx.formats.get(panelId) ?? plain;
  const chip = ruleChip(conditionOf(rule.condition), rule.severity, rule.for, fmt);
  const href = `/t/${ctx.tenant}/alerts/rules/${encodeURIComponent(rule.uid)}`;
  const panelTitle = ctx.titles.get(panelId) ?? panelId;
  const onDetach = (): void => {
    setBusy(true);
    detach(api, rule.uid, ctx.board, panelId).then(
      () => {
        setBusy(false);
        setConfirming(false);
        ctx.announce(ta('alerts.overlay.detached', { title: rule.title, panel: panelTitle }));
        void queryClient?.invalidateQueries({ queryKey: ['data', 'alerts'] });
      },
      () => {
        setBusy(false);
        ctx.announce(ta('alerts.overlay.detachFailed', { title: rule.title }));
      },
    );
  };
  return (
    <li className={cx(styles['row'])} data-alert-rule={rule.uid} data-state={rule.state}>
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
      <div
        className={cx(
          styles['link'],
          panel.link.state === 'drifted' ? StateEncoding.degraded.className : undefined,
        )}
        data-link={panel.link.state}
      >
        {linkTexts(panel.link).map((x) => (
          <span key={x}>{x}</span>
        ))}
      </div>
      {confirming ? (
        <div className={cx(styles['confirm'])}>
          <p>{ta('alerts.overlay.detachQuestion', { title: rule.title })}</p>
          <div className={cx(styles['actions'])}>
            <Button variant="primary" isDisabled={busy} onPress={onDetach}>
              {ta('alerts.overlay.detachConfirm')}
            </Button>
            <Button
              variant="ghost"
              isDisabled={busy}
              onPress={() => {
                setConfirming(false);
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
          <Link className={cx(styles['action'])} to={href}>
            {ta('alerts.overlay.edit')}
          </Link>
          <Link className={cx(styles['action'])} to={href}>
            {ta('alerts.overlay.open')}
          </Link>
          {panel.link.state === 'drifted' && (
            <Link className={cx(styles['action'])} to={`${href}#links`}>
              {ta('alerts.overlay.resync')}
            </Link>
          )}
          <Button
            variant="ghost"
            onPress={() => {
              setConfirming(true);
            }}
          >
            {ta('alerts.overlay.detach')}
          </Button>
          <Button variant="ghost" isDisabled aria-describedby={notYetId}>
            {ta('alerts.overlay.history')}
          </Button>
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
}: {
  readonly panelId: string;
  readonly rules: readonly PanelRule[];
}) {
  const ctx = useContext(BoardAlertsContext);
  if (ctx.failed || rules.length === 0) return null;
  return (
    <ul className={cx(styles['rows'])}>
      {rules.map((r) => (
        <RuleRow key={r.rule.uid} item={r} panelId={panelId} ctx={ctx} />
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
}: {
  readonly panelId: string;
  readonly title: string;
  readonly rules: readonly PanelRule[];
  readonly isOpen: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly triggerRef: RefObject<HTMLElement | null>;
}) {
  const { failed } = useContext(BoardAlertsContext);
  return (
    <Popover
      placement="bottom end"
      isOpen={isOpen}
      onOpenChange={onOpenChange}
      triggerRef={triggerRef}
      wash
    >
      <Dialog
        aria-label={ta('alerts.overlay.list', { title })}
        className={cx(styles['list'])}
        data-panel-alerts=""
      >
        <Heading slot="title" className={cx(styles['heading'])}>
          {ta('alerts.overlay.heading')}
        </Heading>
        {failed ? (
          <p className={cx(styles['unavailable'])}>
            {ta('alerts.overlay.unavailable')}
            <span className={cx(styles['hint'])}>{ta('alerts.overlay.unavailableHint')}</span>
          </p>
        ) : (
          <AlertRuleRows panelId={panelId} rules={rules} />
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
}: {
  readonly panelId: string;
  readonly title: string;
  readonly unit: Unit | null;
  readonly isOpen: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const rules = usePanelAlerts(panelId);
  const { formats, titles } = useContext(BoardAlertsContext);
  const anchor = useRef<HTMLSpanElement>(null);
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
        />
      )}
    </span>
  );
}
