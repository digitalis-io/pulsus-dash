/**
 * Promote thresholds to alerts (#527 §4.3, ALR-090): one row per display threshold step of the
 * panel (its state glyph, the rule's title and severity; every step but Watch checked), the query
 * the rules watch (only on a panel with more than one ref), For and the owner team the rules are
 * created for (remembered in this browser). Confirm creates one linked rule per checked step with
 * one keyed `rules/batch`, all or none (`createAlertRules`); a lost answer, an unknown outcome and a
 * replay the caller cannot read are handled as the alert window handles them (`useSubmission`). A
 * refused spec's message shows under its row.
 *
 * Above the rows, the backtest of the chosen ref (#673 §4.4; ALR-090): one chart, one read and one
 * engine; one rule per checked row (`step:<i>`, the dialog's For), each with its alert line and
 * handle (a drag moves that row's value only), its own labelled lane (in step order, no merging;
 * the lanes host grows 12 px a lane and the body scrolls) and "would fire n×" on its row.
 */
import { useQueryClient } from '@tanstack/react-query';
import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type JSX,
} from 'react';
import { BoardAlertsContext } from '../../alerts/boardAlerts';
import { useBacktestData, useBacktestSim, type BacktestWindow } from '../../alerts/backtest';
import { emptyDraft, OWNER_TEAM_KEY, specFromDraft, type RuleDraft } from '../../alerts/draft';
import { CoreError, fromSpec } from '../../alerts/core/rule';
import type { CoreRule } from '../../alerts/core/types';
import { durationMs } from '../../alerts/preview';
import { ruleChip } from '../../alerts/ruleChip';
import type { SimResult } from '../../alerts/sim/types';
import { errorMessage } from '../../alerts/fieldErrors';
import {
  defaultConditionRef,
  draftFromPanel,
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
import type { VisKind } from '../../engine/api';
import { useClock } from '../../state/useTimeContext';
import { unitOf } from '../../vis/units';
import styles from './AlertAuthoring.module.css';
import { BacktestChart, type BacktestEdit, type BacktestSpan } from './BacktestChart';
import { failedText } from '../../alerts/useRuleBacktest';
import { useLiveSim } from './backtestLive';
import { ListedAllChoice } from './ListedAllChoice';
import { TypedTexts } from './TypedTexts';
import { openRulesList, SubmissionNotice } from './SubmissionNotice';

export interface PromoteThresholdsDialogProps {
  readonly src: PanelSource;
  readonly tenant: string;
  /** An `auto` panel's resolved kind: the backtest's (#673 §4.2a). */
  readonly resolved?: VisKind | null;
  /** What to know before saving: the board is in Personal now (#879). */
  readonly notice?: string | null;
  readonly onClose: () => void;
  readonly clocks?: Clocks;
}

const SEVERITY: Readonly<Record<PromoteRow['state'], string>> = {
  failing: 'SEV1',
  degraded: 'SEV2',
  watch: 'SEV4',
};

const FROZEN: ReadonlySet<string> = new Set(['sending', 'retrying', 'pending', 'unresolved']);

const DAY_MS = 86_400_000;
const SPAN_DAYS: Readonly<Record<BacktestSpan, number>> = { '1d': 1, '7d': 7, '30d': 30 };

/** A row's lane label: "‹label or state› ‹above|below› ‹value›". */
const laneLabel = (r: PromoteRow, format: (v: number) => string): string =>
  `${r.label === '' ? r.state : r.label} ${r.direction} ${format(r.value)}`;

/** A row's core rule over `base` (its comparison and value, severity, the dialog's For). */
function rowRule(base: RuleDraft, r: PromoteRow, forText: string): CoreRule | null {
  try {
    return fromSpec(
      specFromDraft({
        ...base,
        for: forText,
        severity: SEVERITY[r.state] as RuleDraft['severity'],
        condition: { ...base.condition, op: r.direction, value: String(r.value) },
      }),
    );
  } catch (e) {
    if (e instanceof CoreError) return null;
    throw e;
  }
}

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

export function PromoteThresholdsDialog(props: PromoteThresholdsDialogProps): JSX.Element {
  // The variables that watch only today's values (#888 A3f), by name.
  const [only, setOnly] = useState<readonly string[]>([]);
  const src = useMemo<PanelSource>(
    () =>
      only.length === 0
        ? props.src
        : {
            ...props.src,
            listed: (props.src.listed ?? []).map((l) =>
              only.includes(l.name) ? { ...l, every: false } : l,
            ),
          },
    [props.src, only],
  );
  const p = { ...props, src };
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
  const bt = usePromoteBacktest(p, rows, setRows, ref, forText, ownerTeam, format);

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
      <p role="status" className={cx(styles['personal'])}>
        {p.notice ?? ''}
      </p>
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
        <div className={cx(styles['promoteChart'])}>
          <BacktestChart
            panel={src.panel}
            resolved={p.resolved ?? null}
            live={bt.live}
            edits={bt.edits}
            window={bt.window}
            span={bt.span}
            onSpan={bt.setSpan}
            tooMany={[]}
            notice={bt.notice}
            truncated={bt.truncated}
            averaged={bt.averaged}
            progress={bt.progress}
            onRetry={bt.onRetry}
          />
        </div>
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
                    {r.checked && bt.fired(i) !== null && (
                      <span className={cx(styles['muted'])} data-would-fire="">
                        {ta('alerts.promote.wouldFire', { n: bt.fired(i) ?? 0 })}
                      </span>
                    )}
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
        <TypedTexts texts={props.src.texts ?? []} />
        <ListedAllChoice
          listed={props.src.listed ?? []}
          isEvery={(l) => l.every && !only.includes(l.name)}
          onEvery={(l, every) => {
            setOnly((o) => (every ? o.filter((n) => n !== l.name) : [...o, l.name]));
          }}
        />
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

/**
 * The promote dialog's backtest (#673 §4.4): the chosen ref's data over 7 days ending when the
 * dialog opened, one engine, and one edited rule per checked row.
 */
function usePromoteBacktest(
  p: PromoteThresholdsDialogProps,
  rows: readonly PromoteRow[],
  setRows: (f: (rs: PromoteRow[]) => PromoteRow[]) => void,
  ref: QueryRef,
  forText: string,
  ownerTeam: string,
  format: (v: number) => string,
) {
  const session = useSession();
  const clock = useClock();
  const [openedAt] = useState(() => clock.now());
  const [span, setSpan] = useState<BacktestSpan>('7d');
  const base = useMemo((): RuleDraft => {
    const d = draftFromPanel(emptyDraft(p.tenant, session.defaultTenant, ownerTeam), p.src, {
      window: { fromMs: 0, toMs: 0 },
      threshold: 0,
    });
    return { ...d, for: forText, condition: { ...d.condition, ref } };
  }, [p.tenant, p.src, session.defaultTenant, ownerTeam, forText, ref]);
  const iv = durationMs(base.interval) ?? 60_000;
  const toMs = Math.floor(openedAt / iv) * iv;
  const window: BacktestWindow = { fromMs: toMs - SPAN_DAYS[span] * DAY_MS, toMs };
  const run = useBacktestData(base, ownerTeam, null, window);
  const engine = useBacktestSim(run.data, run.figuresContext);
  const live = useLiveSim(engine);
  const result = useSyncExternalStore(
    useCallback((cb: () => void) => live?.subscribe(cb) ?? (() => undefined), [live]),
    (): SimResult | null => live?.snapshot().result ?? null,
  );
  const edits = useMemo((): BacktestEdit[] => {
    const out: BacktestEdit[] = [];
    rows.forEach((r, i) => {
      if (!r.checked) return;
      const rule = rowRule(base, r, forText);
      if (rule === null) return;
      const label = laneLabel(r, format);
      const cond = { type: 'threshold', ref, op: r.direction, value: r.value } as const;
      out.push({
        id: `step:${String(i)}`,
        rule,
        label,
        handleLabel: ta('alerts.handle.alertStep', { label }),
        health: r.state,
        bounds: [{ key: 'value', value: r.value }],
        chip: (_k, v) => ruleChip({ ...cond, value: v }, SEVERITY[r.state], forText, format),
        onCommit: (_k, v) => {
          setRows((rs) => rs.map((x, j) => (j === i ? { ...x, value: v } : x)));
        },
      });
    });
    return out;
  }, [rows, base, forText, format, ref, setRows]);
  const notice =
    run.status === 'error'
      ? failedText(run.error)
      : run.status === 'noData'
        ? ta('alerts.backtest.noData')
        : run.status === 'tooManyTicks'
          ? ta('alerts.backtest.tooMany')
          : run.status === 'loading'
            ? ta('alerts.backtest.loading')
            : null;
  return {
    live,
    edits,
    window,
    span,
    setSpan,
    notice,
    truncated: run.data?.truncated ?? false,
    averaged: run.averaged,
    progress: run.status === 'loading' ? run.progress : null,
    onRetry: run.status === 'error' ? run.retry : null,
    /** Row i's would-fire count, once computed for its value; null before. */
    fired: (i: number): number | null => {
      const f = result?.figures.get(`step:${String(i)}`);
      return f === undefined ? null : f.fired;
    },
  };
}
