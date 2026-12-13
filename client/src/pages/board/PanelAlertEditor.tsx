/**
 * The panel's alert window (#527 §4.2; ALR-010, ALR-089, ALR-095): a workspace window with the
 * panel's chart on the left and a 400 px drawer on the right that edits one rule. A new rule starts
 * from the panel (`draftFromPanel` with the entry's seed) and saves as one linked create; an
 * existing rule (a row's Edit) loads its head and saves the next version with `If-Match`. The link
 * chip names the board, the panel, the refs and the board version, and for an existing rule the
 * link's state; a drifted link offers Compare and Re-sync… over the drawer (#674 §4.3, refused
 * while the draft has unsaved edits), whose saved rule becomes the drawer's head and draft. The
 * entity chip the inspected
 * series' entity; Variables shows the bound values; "Only this series" adds the series' labels to
 * the filters, after the board's.
 *
 * A save goes through `useSubmission`: while its answer is not known every field, Save, Esc and
 * Cancel are inert; a lost answer offers Retry (the same spec and key) and Stop retrying, and an
 * unknown outcome offers Check alerts and Discard and start over. A 409 whose current spec is the
 * one sent is the lost save's own success; another 409 opens the conflict. Esc or Cancel when idle
 * closes the window and drops the draft without a prompt (ALR-095).
 *
 * The chart is the rule's backtest (#673 §4.2, `BacktestChart`): its series over 1, 7 or 30 days in
 * the panel's kind, the alert line with its handle (a drag commits its value on release, so
 * `dirty` covers it), and the lanes; the drawer shows the switcher of the panel's linked rules and
 * the four figures. A change of the threshold, `for`, keep firing, severity, routing or notify
 * re-simulates with no new read; a change of the query, interval, filters or window reads again.
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type JSX,
  type ReactNode,
} from 'react';
import type { AuthoringRequest } from '../../alerts/authoring';
import {
  MAX_TICKS,
  tickCount,
  useBacktestData,
  useBacktestSim,
  type BacktestDataRun,
  type BacktestWindow,
} from '../../alerts/backtest';
import { durationMs } from '../../alerts/preview';
import { ruleChip } from '../../alerts/ruleChip';
import { BoardAlertsContext } from '../../alerts/boardAlerts';
import {
  checkDraft,
  draftFromSpec,
  emptyDraft,
  OWNER_TEAM_KEY,
  specFromDraft,
  type RuleDraft,
} from '../../alerts/draft';
import { draftFromPanel, linkedSpec, type PanelSource } from '../../alerts/fromPanel';
import { closure } from '../../alerts/links/hash';
import { linkStateTexts } from '../../alerts/links/text';
import type { AlertSeed } from '../../alerts/seed';
import { checkRuleSpec, type AlertRuleSpec } from '../../alerts/spec';
import { severityHealth } from '../../alerts/states';
import { useSubmission, type Clocks } from '../../alerts/submission';
import { ta } from '../../alerts/t';
import {
  isApiError,
  RuleConflictError,
  RuleManagedError,
  type AlertRule,
  type CreatedAlertRule,
  type FieldError,
} from '../../api/types';
import { useApi, useSession } from '../../app/providers';
import type { VisKind } from '../../engine/api';
import { formatValue } from '../../i18n/format';
import { useClock } from '../../state/useTimeContext';
import { unitOf } from '../../vis/units';
import { canonicalJson } from '../../boards/spec';
import { Button } from '../../kit/Button';
import { cx } from '../../kit/cx';
import { ModalDialog } from '../../kit/Dialog';
import { StateEncoding } from '../../theme/stateEncoding';
import { ConditionBuilder } from '../alerts/ConditionBuilder';
import { ErrorSummary, errorsByTarget, focusTarget } from '../alerts/ErrorSummary';
import { ConflictDialog } from '../alerts/RuleConflict';
import {
  BacktestChart,
  type BacktestEdit,
  type BacktestSpan,
  type BoundKey,
} from './BacktestChart';
import { BacktestFigures } from './BacktestFigures';
import { useLiveSim } from './backtestLive';
import { RuleSwitcher } from './RuleSwitcher';
import { DetailsCard, NotificationsCard, RowsCard } from '../alerts/RuleSideCards';
import { SeriesMatcher } from '../alerts/SeriesMatcher';
import styles from './AlertAuthoring.module.css';
import { LinkDriftDialog } from './LinkDriftDialog';
import { openRulesList, SubmissionNotice } from './SubmissionNotice';

export interface PanelAlertEditorProps {
  readonly request: Extract<AuthoringRequest, { kind: 'create' | 'edit' }>;
  readonly src: PanelSource;
  /** A new rule's seed; an edit ignores it. */
  readonly seed: AlertSeed;
  /** The board's tenant (a new rule's binding when it is not the organisation's default). */
  readonly tenant: string;
  /** The panel's chart (shown while the backtest loads). */
  readonly body: ReactNode;
  /** An `auto` panel's resolved kind: the backtest's (#673 §4.2a). */
  readonly resolved?: VisKind | null;
  readonly onClose: () => void;
  readonly clocks?: Clocks;
}

/** The phases whose answer is not known: the draft is frozen. */
const FROZEN: ReadonlySet<string> = new Set(['sending', 'retrying', 'pending', 'unresolved']);

function ownerTeamStored(): string {
  try {
    return localStorage.getItem(OWNER_TEAM_KEY) ?? '';
  } catch {
    return '';
  }
}

/** The panel's title, else its id. */
const panelName = (s: PanelSource): string => (s.panel.title === '' ? s.panel.id : s.panel.title);

export function PanelAlertEditor(p: PanelAlertEditorProps): JSX.Element {
  const api = useApi();
  const uid = p.request.kind === 'edit' ? p.request.uid : null;
  const rule = useQuery({
    queryKey: ['alertRule', uid],
    queryFn: ({ signal }) => api.getAlertRule(uid ?? '', signal),
    enabled: uid !== null,
    retry: false,
    staleTime: Infinity,
  });
  // A frozen draft keeps the window open: Esc, the overlay and Cancel do nothing.
  const [frozen, setFrozen] = useState(false);
  const frozenRef = useRef(false);
  const onFrozen = useCallback((on: boolean) => {
    frozenRef.current = on;
    setFrozen(on);
  }, []);
  const title =
    uid === null
      ? ta('alerts.drawer.new', { panel: panelName(p.src) })
      : rule.data === undefined
        ? ta('alerts.drawer.loading')
        : ta('alerts.drawer.edit', { title: rule.data.title });
  return (
    <ModalDialog
      title={title}
      icon="bell"
      size="workspace"
      isOpen
      isDismissable={!frozen}
      onCloseRequest={() => !frozenRef.current}
      onOpenChange={(open) => {
        if (!open) p.onClose();
      }}
    >
      {uid !== null && rule.isPending ? (
        <p className={cx(styles['message'])} aria-busy="true">
          {ta('alerts.drawer.loading')}
        </p>
      ) : uid !== null && rule.isError ? (
        <div className={cx(styles['notice'])} role="alert">
          <p className={cx(styles['message'])}>
            {ta(
              isApiError(rule.error, 'notFound')
                ? 'alerts.editor.notFound'
                : 'alerts.editor.loadFailed',
            )}
          </p>
          <div className={cx(styles['noticeActions'])}>
            <Button slot="close">{ta('alerts.editor.cancel')}</Button>
          </div>
        </div>
      ) : (
        <AlertWindow {...p} initial={rule.data ?? null} onFrozen={onFrozen} />
      )}
    </ModalDialog>
  );
}

/** The client's checks: the draft's, then the spec's (#528 §3.2). */
function clientChecks(d: RuleDraft, spec: (d: RuleDraft) => AlertRuleSpec): FieldError[] {
  const own = checkDraft(d);
  return own.length > 0 ? own : checkRuleSpec(spec(d));
}

const NO_FIELDS: readonly FieldError[] = Object.freeze([]);

/** What the window says of a refusal its fields or the conflict dialog do not show; null for none. */
function refusalText(e: unknown): string | null {
  if (e === null || e instanceof RuleConflictError) return null;
  // A refusal with fields shows them; one without (a 413) says what the server said.
  if (isApiError(e, 'invalid')) {
    return e.fields.length > 0 ? null : ta('alerts.editor.failed', { message: e.message });
  }
  if (e instanceof RuleManagedError) return ta('alerts.drawer.managed');
  if (isApiError(e, 'scopeDenied')) return ta('alerts.editor.scopeDenied');
  if (isApiError(e, 'busy')) return ta('alerts.editor.busyNow');
  return ta('alerts.editor.failed', { message: e instanceof Error ? e.message : '' });
}

/** A create's answer, or a save's. */
type Sent = CreatedAlertRule | { readonly rule: AlertRule; readonly changed: boolean };

function AlertWindow(
  p: PanelAlertEditorProps & {
    readonly initial: AlertRule | null;
    readonly onFrozen: (on: boolean) => void;
  },
): JSX.Element {
  const { src, seed, initial, onFrozen, onClose } = p;
  const api = useApi();
  const session = useSession();
  const queryClient = useQueryClient();
  const board = useContext(BoardAlertsContext);
  const root = useRef<HTMLDivElement>(null);
  const isNew = initial === null;
  // The rule's head as this window knows it: the one it opened, then each re-sync's (#674 §4.3).
  const [head, setHead] = useState<AlertRule | null>(initial);
  const [opening, setOpening] = useState<RuleDraft>(() =>
    initial !== null
      ? draftFromSpec(initial.spec)
      : draftFromPanel(emptyDraft(p.tenant, session.defaultTenant, ownerTeamStored()), src, seed),
  );
  const [draft, setDraft] = useState<RuleDraft>(opening);
  const headRef = useRef<AlertRule | null>(initial);
  // The link's Compare or Re-sync dialog over the drawer, and what the last re-sync said.
  const [linkView, setLinkView] = useState<'compare' | 'resync' | null>(null);
  const [resyncNote, setResyncNote] = useState<string | null>(null);
  const [submitted, setSubmitted] = useState(false);
  // The conflict whose dialog was answered: a refusal stays until the next save.
  const [answeredConflict, setAnsweredConflict] = useState<unknown>(null);
  // Discard and start over remounts the series matcher with the opening draft.
  const [round, setRound] = useState(0);

  const specOf = useCallback(
    (d: RuleDraft): AlertRuleSpec => (isNew ? linkedSpec(d, src) : specFromDraft(d)),
    [isNew, src],
  );

  const send = useCallback(
    async (spec: AlertRuleSpec, key: string): Promise<Sent> => {
      const h = headRef.current;
      if (h === null) return api.createAlertRule(spec, key);
      try {
        return await api.saveAlertRule(h.uid, h.etag, spec);
      } catch (e) {
        // A lost save retried: the head is the spec it sent, so it was saved (#527 §4.2).
        if (
          e instanceof RuleConflictError &&
          canonicalJson(e.current.spec) === canonicalJson(spec)
        ) {
          return { rule: e.current, changed: true };
        }
        throw e;
      }
    },
    [api],
  );
  const sub = useSubmission<AlertRuleSpec, Sent>(send, p.clocks);
  const phase = sub.state.phase;
  const frozen = FROZEN.has(phase);
  useEffect(() => {
    onFrozen(frozen);
  }, [frozen, onFrozen]);

  // The answer: done fills the cache, says so and closes; hidden refreshes the overlays only. Once
  // per answer: the board's announcer and the close are read when it arrives.
  const answered = sub.state;
  const latest = useRef({ board, onClose });
  useEffect(() => {
    latest.current = { board, onClose };
  });
  useEffect(() => {
    const { board, onClose } = latest.current;
    if (answered.phase === 'done') {
      const r = answered.result as Sent;
      if ('changed' in r) {
        queryClient.setQueryData(['alertRule', r.rule.uid], r.rule);
        board.announce(ta('alerts.drawer.saved', { n: r.rule.version }));
      } else {
        if (r.replayed === true) queryClient.removeQueries({ queryKey: ['alertRule', r.uid] });
        else queryClient.setQueryData(['alertRule', r.uid], r);
        try {
          localStorage.setItem(OWNER_TEAM_KEY, r.spec.ownerTeam);
        } catch {
          // Storage is optional: the owner team is only a default.
        }
        board.announce(ta('alerts.drawer.created', { title: r.title }));
      }
      void queryClient.invalidateQueries({ queryKey: ['data', 'alerts'] });
      void queryClient.invalidateQueries({ queryKey: ['alertRules'] });
      onClose();
    } else if (answered.phase === 'savedHidden') {
      void queryClient.invalidateQueries({ queryKey: ['data', 'alerts'] });
    }
  }, [answered, queryClient]);

  // A first attempt the server answered: what it said, the draft kept (until the next save).
  const refused = sub.error;
  const conflict =
    refused instanceof RuleConflictError && answeredConflict !== refused ? refused.current : null;
  const serverErrors = isApiError(refused, 'invalid') ? refused.fields : NO_FIELDS;
  const message = refusalText(refused);

  const errors = useMemo(
    () => [
      ...(submitted || serverErrors.length > 0 ? clientChecks(draft, specOf) : []),
      ...serverErrors,
    ],
    [submitted, draft, serverErrors, specOf],
  );
  const byTarget = useMemo(() => errorsByTarget(errors, draft), [errors, draft]);
  const errorOf = useCallback(
    (key: string): string | null => byTarget.get(key) ?? null,
    [byTarget],
  );

  const update = useCallback(
    (patch: Partial<RuleDraft>) => {
      if (frozen) return;
      setDraft((d) => {
        const next = { ...d, ...patch };
        const refs = next.queries.map((q) => q.ref);
        return refs.includes(next.condition.ref)
          ? next
          : { ...next, condition: { ...next.condition, ref: refs[0] ?? 'A' } };
      });
    },
    [frozen],
  );

  const submit = (d: RuleDraft): void => {
    if (clientChecks(d, specOf).length > 0) {
      setSubmitted(true);
      return;
    }
    sub.submit(specOf(d));
  };
  const save = (): void => {
    if (sub.state.phase === 'idle') submit(draft);
  };
  const saveRef = useRef(save);
  useEffect(() => {
    saveRef.current = save;
  });
  // Mod+S saves while the window is open (§4.2).
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 's') {
        e.preventDefault();
        saveRef.current();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, []);

  // The link: the new rule's to this panel, or the edited rule's own with its state.
  const link = useMemo(() => {
    if (head !== null) {
      const l = (head.spec.links ?? []).find(
        (x) => x.board === src.board.uid && x.panel === src.panel.id,
      );
      const status = head.linkStatus.find(
        (x) => x.board === src.board.uid && x.panel === src.panel.id,
      );
      return l === undefined
        ? null
        : { refs: l.refs, version: l.source.boardVersion, status: status ?? null };
    }
    let refs: string[];
    try {
      refs = closure(specFromDraft(draft).queries, [draft.condition.ref]).map((q) => q.ref);
    } catch {
      refs = [draft.condition.ref];
    }
    return { refs, version: src.board.version, status: null };
  }, [head, src, draft]);

  // Re-sync saves the head as it is: unsaved edits, or a save under way, must go first (§4.3).
  const dirty = canonicalJson(specOf(draft)) !== canonicalJson(specOf(opening));
  const resyncBlocked = dirty || phase !== 'idle' ? ta('alerts.drift.saveFirst') : null;
  const onResynced = (r: AlertRule, message: string): void => {
    headRef.current = r;
    setHead(r);
    const d = draftFromSpec(r.spec);
    setOpening(d);
    setDraft(d);
    setRound((n) => n + 1);
    setResyncNote(message);
    board.announce(message);
  };

  const vars = Object.entries(draft.keep.vars ?? {});
  const health = severityHealth(draft.severity);
  const bt = useDrawerBacktest(draft, head, src, update);
  const sentTitle = 'body' in sub.state ? sub.state.body.title : draft.title;

  return (
    <div className={cx(styles['window'])} ref={root} data-alert-window="">
      <div className={cx(styles['chart'])}>
        <BacktestChart
          panel={src.panel}
          resolved={p.resolved ?? null}
          live={bt.live}
          edits={bt.edits}
          {...(bt.fired === undefined ? {} : { fired: bt.fired })}
          window={bt.window}
          span={bt.span}
          onSpan={bt.setSpan}
          tooMany={bt.tooMany}
          notice={bt.notice}
          truncated={bt.run.data?.truncated ?? false}
          loading={p.body}
        />
      </div>
      <div className={cx(styles['drawer'])} data-alert-drawer="">
        <span className={cx(styles['edge'], StateEncoding[health].className)} aria-hidden="true" />
        <div className={cx(styles['chips'])}>
          {link !== null && (
            <span className={cx(styles['chip'], styles['linkChip'])} data-link-chip="">
              {ta('alerts.drawer.link', {
                board: src.board.title,
                panel: panelName(src),
                refs: link.refs.join(', '),
                version: link.version,
              })}
              {link.status !== null && (
                <span
                  className={cx(
                    link.status.state === 'drifted' || link.status.state === 'unlinked'
                      ? styles['linkState']
                      : styles['muted'],
                    link.status.state === 'drifted' || link.status.state === 'unlinked'
                      ? StateEncoding.degraded.className
                      : undefined,
                  )}
                  data-link={link.status.state}
                >
                  · {linkStateTexts(link.status).join(' · ')}
                </span>
              )}
            </span>
          )}
          {link?.status?.state === 'drifted' && (
            <span className={cx(styles['linkActions'])}>
              <Button
                variant="ghost"
                onPress={() => {
                  setLinkView('compare');
                }}
              >
                {ta('alerts.drift.compare')}
              </Button>
              <Button
                variant="ghost"
                onPress={() => {
                  setLinkView('resync');
                }}
              >
                {ta('alerts.drift.resync')}
              </Button>
            </span>
          )}
        </div>
        <RuleSwitcher
          panelId={src.panel.id}
          current={head?.uid ?? null}
          title={head?.title ?? draft.title}
          dirty={dirty}
          frozen={frozen}
        />
        {bt.edits.length > 0 && (
          <BacktestFigures
            live={bt.live}
            id="draft"
            health={health}
            contextLoading={bt.run.status === 'contextLoading'}
          />
        )}
        {resyncNote !== null && (
          <p className={cx(styles['message'], styles['muted'])} role="status">
            {resyncNote}
          </p>
        )}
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
            setDraft(opening);
            setRound((n) => n + 1);
          }}
          onClose={onClose}
        />
        {message !== null && (
          <p className={cx(styles['error'], StateEncoding.failing.className)} role="alert">
            {message}
          </p>
        )}
        {errors.length > 0 && (
          <ErrorSummary
            errors={errors}
            draft={draft}
            onGo={(key) => {
              focusTarget(root.current, key);
            }}
          />
        )}
        <div
          className={cx(styles['fields'])}
          inert={frozen || phase === 'savedHidden'}
          aria-busy={frozen}
        >
          <ConditionBuilder draft={draft} onChange={update} errorOf={errorOf} />
          <section className={cx(styles['section'])} data-alert-vars="">
            <h3 className={cx(styles['sectionTitle'])}>{ta('alerts.drawer.vars')}</h3>
            {vars.length === 0 ? (
              <p className={cx(styles['message'], styles['muted'])}>
                {ta('alerts.drawer.varsNone')}
              </p>
            ) : (
              <>
                <ul className={cx(styles['varList'])}>
                  {vars.map(([name, values]) => {
                    const all = draft.keep.varAll?.[name];
                    return (
                      <li key={name} className={cx(styles['mono'])}>
                        {name} = {all === undefined ? values.join(', ') : `All (${all})`}
                      </li>
                    );
                  })}
                </ul>
                <p className={cx(styles['message'], styles['muted'])}>
                  {ta('alerts.drawer.varsBound')}
                </p>
              </>
            )}
          </section>
          {isNew && (
            <SeriesMatcher
              key={round}
              {...(seed.entityId === undefined ? {} : { entityId: seed.entityId })}
              {...(seed.series === undefined ? {} : { labels: seed.series.labels })}
              keep={draft.keep}
              onKeep={(keep) => {
                update({ keep });
              }}
            />
          )}
          <DetailsCard draft={draft} onChange={update} errorOf={errorOf} />
          <NotificationsCard
            notify={draft.notify}
            onNotify={(notify) => {
              update({ notify });
            }}
          />
          <RowsCard draft={draft} onChange={update} errorOf={errorOf} />
        </div>
        <footer className={cx(styles['footer'])}>
          <Button variant="ghost" slot="close" isDisabled={frozen}>
            {ta('alerts.editor.cancel')}
          </Button>
          <Button variant="primary" isDisabled={phase !== 'idle'} onPress={save}>
            {ta('alerts.drawer.save')}
          </Button>
        </footer>
      </div>
      {linkView !== null && head !== null && (
        <LinkDriftDialog
          uid={head.uid}
          board={src.board.uid}
          panel={src.panel.id}
          where={ta('alerts.boards.where', { board: src.board.title, panel: panelName(src) })}
          view={linkView}
          resyncBlocked={resyncBlocked}
          onResynced={onResynced}
          onClose={() => {
            setLinkView(null);
          }}
        />
      )}
      {conflict !== null && (
        <ConflictDialog
          current={conflict}
          busy={frozen}
          onClose={() => {
            setAnsweredConflict(refused);
          }}
          onLoad={() => {
            headRef.current = conflict;
            setDraft(draftFromSpec(conflict.spec));
            setAnsweredConflict(refused);
          }}
          onSaveMine={() => {
            headRef.current = conflict;
            setAnsweredConflict(refused);
            submit(draft);
          }}
        />
      )}
    </div>
  );
}

const DAY_MS = 86_400_000;
/** The kinds the alert core evaluates, and the conditions it does not (T16 §4.5). */
const SIMULATED_KINDS: ReadonlySet<string> = new Set(['threshold', 'absence', 'sloBurn']);
const UNSIMULATED: ReadonlySet<string> = new Set(['anomaly']);
const SPAN_DAYS: Readonly<Record<BacktestSpan, number>> = { '1d': 1, '7d': 7, '30d': 30 };
const SPANS: readonly BacktestSpan[] = ['1d', '7d', '30d'];

/** The backtest window of `span` ending at `nowMs` floored to the interval. */
function spanWindow(span: BacktestSpan, nowMs: number, intervalMs: number): BacktestWindow {
  const toMs = Math.floor(nowMs / intervalMs) * intervalMs;
  return { fromMs: toMs - SPAN_DAYS[span] * DAY_MS, toMs };
}

/** What the backtest says instead of its figures; null for none. */
function backtestNotice(run: BacktestDataRun, failed: boolean): string | null {
  if (run.problem === 'unsupported') return ta('alerts.backtest.unsupported');
  if (failed || run.status === 'error') return ta('alerts.backtest.failed');
  if (run.status === 'tooManyTicks') return ta('alerts.backtest.tooMany');
  if (run.status === 'noData') return ta('alerts.backtest.noData');
  if (run.status === 'loading') return ta('alerts.backtest.loading');
  return null;
}

/** The draft's draggable bounds: a threshold's value, a range's low and high. */
function boundsOf(d: RuleDraft): BacktestEdit['bounds'] {
  const num = (x: string): number => (x.trim() === '' ? NaN : Number(x));
  const c = d.condition;
  if (c.type === 'threshold' && Number.isFinite(num(c.value))) {
    return [{ key: 'value', value: num(c.value) }];
  }
  if (c.type === 'range' && Number.isFinite(num(c.low)) && Number.isFinite(num(c.high))) {
    return [
      { key: 'low', value: num(c.low) },
      { key: 'high', value: num(c.high) },
    ];
  }
  return [];
}

/**
 * The drawer's backtest (#673 §4.1): the window (7 d by default, ending when the window opened),
 * its data and engine, the live handle state, the edited rule and the rule's own firing spans.
 */
function useDrawerBacktest(
  draft: RuleDraft,
  head: AlertRule | null,
  src: PanelSource,
  update: (patch: Partial<RuleDraft>) => void,
) {
  const uid = head?.uid ?? null;
  // A saved rule of a kind or condition the core cannot simulate (anomaly, composite…): the draft
  // shows it as a threshold, so the head says so. SLO burn simulates over its lead (#684 §4.4).
  const unsupported =
    head !== null &&
    (!SIMULATED_KINDS.has(head.spec.kind) || UNSIMULATED.has(head.spec.condition.type));
  const api = useApi();
  const clock = useClock();
  const [openedAt] = useState(() => clock.now());
  const [span, setSpan] = useState<BacktestSpan>('7d');
  const intervalMs = durationMs(draft.interval) ?? 60_000;
  const window = spanWindow(span, openedAt, intervalMs);
  const run = useBacktestData(draft, draft.ownerTeam, uid, window);
  const engine = useBacktestSim(run.data, run.figuresContext);
  const live = useLiveSim(engine);
  // The engine's status only: a re-render when it fails, none per result.
  const engineStatus = useSyncExternalStore(
    useCallback((cb: () => void) => engine?.subscribe(cb) ?? (() => undefined), [engine]),
    () => engine?.status ?? 'loading',
  );
  const tooMany = SPANS.filter(
    (s) => tickCount(spanWindow(s, openedAt, intervalMs), intervalMs) > MAX_TICKS,
  );
  const fired = useQuery({
    queryKey: ['backtestFired', src.board.uid, uid, window.fromMs, window.toMs],
    queryFn: ({ signal }) => api.getBoardAlertOverlays(src.board.uid, window, undefined, signal),
    enabled: uid !== null,
    retry: false,
    staleTime: 60_000,
  });
  const unit = src.panel.vis.unit;
  const fmt = useCallback(
    (v: number): string => formatValue(v, unit === undefined ? { kind: 'none' } : unitOf(unit)),
    [unit],
  );
  const rule = unsupported ? null : run.rule;
  const edits = useMemo((): BacktestEdit[] => {
    if (rule === null) return [];
    const d = draft;
    const cond = specFromDraft(d).condition;
    return [
      {
        id: 'draft',
        rule,
        label: ta('alerts.backtest.wouldRow'),
        handleLabel: ta('alerts.handle.alert'),
        health: severityHealth(d.severity),
        bounds: boundsOf(d),
        chip: (key: BoundKey, v: number) => ruleChip({ ...cond, [key]: v }, d.severity, d.for, fmt),
        onCommit: (key: BoundKey, v: number) => {
          update({ condition: { ...d.condition, [key]: String(v) } });
        },
      },
    ];
  }, [rule, fmt, update, draft]);
  const firedSpans =
    uid === null
      ? undefined
      : fired.isError
        ? ('failed' as const)
        : (fired.data?.rules.find((r) => r.uid === uid)?.spans ?? []);
  return {
    window,
    span,
    setSpan,
    tooMany,
    run,
    live,
    edits,
    fired: firedSpans,
    notice: unsupported
      ? ta('alerts.backtest.unsupported')
      : backtestNotice(run, engineStatus === 'error'),
  };
}
