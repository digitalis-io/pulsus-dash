/**
 * Promote thresholds to alerts (#527 §4.3, ALR-090): one row per display threshold step of the
 * panel (its state glyph, the rule's title and severity; every step but Watch checked), the query
 * the rules watch (only on a panel with more than one ref), For and the owner team the rules are
 * created for (remembered in this browser). Confirm creates one linked rule per checked step with
 * one keyed `rules/batch`, all or none (`createAlertRules`); a lost answer, an unknown outcome and a
 * replay the caller cannot read are handled as the alert window handles them (`useSubmission`). A
 * refused spec's message shows under its row.
 */
import { useQueryClient } from '@tanstack/react-query';
import { useContext, useEffect, useMemo, useRef, useState, type JSX } from 'react';
import { BoardAlertsContext } from '../../alerts/boardAlerts';
import { emptyDraft, OWNER_TEAM_KEY } from '../../alerts/draft';
import { errorMessage } from '../../alerts/fieldErrors';
import {
  defaultConditionRef,
  promoteRows,
  promoteSpecs,
  promoteTitle,
  type PanelSource,
  type PromoteRow,
} from '../../alerts/fromPanel';
import { checkRuleSpec, type AlertRuleSpec } from '../../alerts/spec';
import { useSubmission, type Clocks } from '../../alerts/submission';
import { ta } from '../../alerts/t';
import { isApiError, type CreatedAlertRule, type FieldError } from '../../api/types';
import { useApi, useSession } from '../../app/providers';
import { panelQueries, type QueryRef } from '../../boards/panelQueries';
import { formatValue } from '../../i18n/format';
import { Button } from '../../kit/Button';
import { Checkbox } from '../../kit/Checkbox';
import { cx } from '../../kit/cx';
import { ModalDialog } from '../../kit/Dialog';
import { Select } from '../../kit/Select';
import { TextField } from '../../kit/TextField';
import { StateEncoding } from '../../theme/stateEncoding';
import { unitOf } from '../../vis/units';
import styles from './AlertAuthoring.module.css';
import { openRulesList, SubmissionNotice } from './SubmissionNotice';

export interface PromoteThresholdsDialogProps {
  readonly src: PanelSource;
  readonly tenant: string;
  readonly onClose: () => void;
  readonly clocks?: Clocks;
}

const SEVERITY: Readonly<Record<PromoteRow['state'], string>> = {
  failing: 'SEV1',
  degraded: 'SEV2',
  watch: 'SEV4',
};

const FROZEN: ReadonlySet<string> = new Set(['sending', 'retrying', 'pending', 'unresolved']);

function ownerTeamStored(): string {
  try {
    return localStorage.getItem(OWNER_TEAM_KEY) ?? '';
  } catch {
    return '';
  }
}

/** Spec i's first problem, by the index of the checked rows (`/rules/<i>/spec…`, or the client's). */
function rowErrors(fields: readonly FieldError[]): Map<number, string> {
  const out = new Map<number, string>();
  for (const f of fields) {
    const m = /^\/rules\/(\d+)(?:\/spec)?(\/.*)?$/.exec(f.pointer);
    if (m === null) continue;
    const i = Number(m[1]);
    if (!out.has(i)) out.set(i, errorMessage(f.messageKey));
  }
  return out;
}

export function PromoteThresholdsDialog(p: PromoteThresholdsDialogProps): JSX.Element {
  const { src } = p;
  const api = useApi();
  const session = useSession();
  const queryClient = useQueryClient();
  const board = useContext(BoardAlertsContext);
  const [rows, setRows] = useState<PromoteRow[]>(() => promoteRows(src.panel));
  const refs = useMemo(() => panelQueries(src.panel).map((q) => q.ref), [src.panel]);
  const [ref, setRef] = useState<QueryRef>(() => defaultConditionRef(src.panel));
  const [forText, setFor] = useState('5m');
  const [ownerTeam, setOwnerTeam] = useState(ownerTeamStored);
  // The client's refusals; the server's come with the last answer (`sub.error`).
  const [clientErrors, setClientErrors] = useState<readonly FieldError[]>([]);
  const unit = src.panel.vis.unit;
  const format = useMemo(
    () =>
      (v: number): string =>
        formatValue(v, unit === undefined ? { kind: 'none' } : unitOf(unit)),
    [unit],
  );
  const checked = rows.filter((r) => r.checked);

  const sub = useSubmission<readonly AlertRuleSpec[], readonly CreatedAlertRule[]>(
    (specs, key) => api.createAlertRules(specs, key),
    p.clocks,
  );
  const phase = sub.state.phase;
  const frozen = FROZEN.has(phase);
  const frozenRef = useRef(frozen);
  useEffect(() => {
    frozenRef.current = frozen;
  }, [frozen]);

  const latest = useRef({ board, onClose: p.onClose });
  useEffect(() => {
    latest.current = { board, onClose: p.onClose };
  });
  const answered = sub.state;
  useEffect(() => {
    if (answered.phase !== 'done' && answered.phase !== 'savedHidden') return;
    void queryClient.invalidateQueries({ queryKey: ['data', 'alerts'] });
    if (answered.phase !== 'done') return;
    const created = answered.result as readonly CreatedAlertRule[];
    void queryClient.invalidateQueries({ queryKey: ['alertRules'] });
    try {
      localStorage.setItem(OWNER_TEAM_KEY, ownerTeam);
    } catch {
      // Storage is optional: the owner team is only a default.
    }
    latest.current.board.announce(ta('alerts.promote.created', { n: created.length }));
    latest.current.onClose();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per answer
  }, [answered, queryClient]);

  const refused = sub.error;
  const fieldErrors = isApiError(refused, 'invalid') ? refused.fields : clientErrors;
  const message =
    refused === null || (isApiError(refused, 'invalid') && refused.fields.length > 0)
      ? null
      : isApiError(refused, 'scopeDenied')
        ? ta('alerts.editor.scopeDenied')
        : ta('alerts.editor.failed', { message: refused instanceof Error ? refused.message : '' });

  const specsOf = (): AlertRuleSpec[] =>
    promoteSpecs(
      { ...emptyDraft(p.tenant, session.defaultTenant, ownerTeam) },
      src,
      ref,
      forText,
      checked,
      format,
    );

  const confirm = (): void => {
    if (phase !== 'idle' || checked.length === 0) return;
    const specs = specsOf();
    const client = specs.flatMap((s, i) =>
      checkRuleSpec(s).map((f) => ({ ...f, pointer: `/rules/${String(i)}/spec${f.pointer}` })),
    );
    setClientErrors(client);
    if (client.length === 0) sub.submit(specs);
  };

  const byRow = rowErrors(fieldErrors);
  const sentTitle = 'body' in sub.state ? (sub.state.body[0]?.title ?? '') : '';
  const ownerError = fieldErrors.some((f) => /\/ownerTeam$/.test(f.pointer))
    ? errorMessage('rule.ownerTeam.invalid')
    : null;

  return (
    <ModalDialog
      title={ta('alerts.promote.title')}
      icon="bell"
      isOpen
      isDismissable={!frozen}
      onCloseRequest={() => !frozenRef.current}
      onOpenChange={(open) => {
        if (!open) p.onClose();
      }}
    >
      <SubmissionNotice
        phase={phase}
        onRetry={() => {
          sub.retry();
        }}
        onStop={() => {
          sub.giveUp();
        }}
        onCheck={() => {
          openRulesList(p.tenant, sentTitle);
        }}
        onDiscard={() => {
          sub.discard();
        }}
        onClose={p.onClose}
      />
      {message !== null && (
        <p className={cx(styles['error'], StateEncoding.failing.className)} role="alert">
          {message}
        </p>
      )}
      <div className={cx(styles['fields'])} inert={frozen || phase === 'savedHidden'}>
        <ul className={cx(styles['rows'])} data-promote-rows="">
          {rows.map((r, i) => {
            const e = StateEncoding[r.state];
            const at = checked.indexOf(r);
            const error = at < 0 ? undefined : byRow.get(at);
            return (
              <li key={`${String(i)}-${String(r.value)}`} className={cx(styles['row'])}>
                <Checkbox
                  isSelected={r.checked}
                  onChange={(on) => {
                    setRows((rs) => rs.map((x, j) => (j === i ? { ...x, checked: on } : x)));
                    setClientErrors([]);
                  }}
                >
                  <span className={cx(styles['rowLabel'])}>
                    <span className={cx(styles['glyph'], e.className)} aria-hidden="true">
                      {e.glyph}
                    </span>
                    <span>{promoteTitle(src.panel, r, format)}</span>
                    <span className={cx(styles['tag'])}>{SEVERITY[r.state]}</span>
                  </span>
                </Checkbox>
                {error !== undefined && (
                  <p className={cx(styles['error'], StateEncoding.failing.className)} role="status">
                    {error}
                  </p>
                )}
              </li>
            );
          })}
        </ul>
        <div className={cx(styles['controls'])}>
          {refs.length > 1 && (
            <Select
              label={ta('alerts.promote.ref')}
              value={ref}
              options={refs.map((r) => ({ id: r, label: r }))}
              onChange={setRef}
            />
          )}
          <TextField label={ta('alerts.promote.for')} value={forText} onChange={setFor} mono />
          <TextField
            label={ta('alerts.details.owner')}
            value={ownerTeam}
            onChange={setOwnerTeam}
            mono
            autoComplete="off"
            error={ownerError}
          />
        </div>
      </div>
      <div className={cx(styles['footer'])}>
        <Button variant="ghost" slot="close" isDisabled={frozen}>
          {ta('alerts.editor.cancel')}
        </Button>
        <Button
          variant="primary"
          isDisabled={phase !== 'idle' || checked.length === 0}
          onPress={confirm}
        >
          {checked.length === 0
            ? ta('alerts.promote.none')
            : ta('alerts.promote.confirm', { n: checked.length })}
        </Button>
      </div>
    </ModalDialog>
  );
}
