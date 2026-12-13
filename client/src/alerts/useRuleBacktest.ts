/**
 * The rule's backtest (#627 §3.3, moved from the panel's alert drawer of #673 §4.1), shared by the
 * drawer and the rule editor: the window (a span ending when the caller opened, floored to the
 * interval), its data and simulation engine, the live handle state, the edited rule and the rule's
 * own firing spans, and what the chart says instead of its figures.
 *
 * The notice, first match wins: a saved rule of a kind or condition the core cannot simulate, or a
 * draft whose condition it does not simulate yet (SLO burn, #684 part 2) (`unsupported`), then a draft whose queries have not run (`preview` null: `needsRun`), then no
 * owner team (`needsTeam`), then the run's state. Nothing is read while `preview` is null, nor for
 * an unsupported rule unless `fetchUnsupported` (the drawer reads it as #673 did; the editor shows
 * the preview instead).
 */
import { useQuery } from '@tanstack/react-query';
import { useCallback, useMemo, useState, useSyncExternalStore } from 'react';
import type { AlertOverlaySpan, AlertRule, PreviewDraft } from '../api/types';
import { useApi } from '../app/providers';
import { formatValue } from '../i18n/format';
import type { BacktestEdit, BacktestSpan, BoundKey } from '../pages/board/BacktestChart';
import { useLiveSim, type LiveSim } from '../pages/board/backtestLive';
import { useClock } from '../state/useTimeContext';
import { unitOf, type PanelUnit } from '../vis/units';
import {
  coreRuleOf,
  MAX_TICKS,
  tickCount,
  useBacktestData,
  useBacktestSim,
  type BacktestDataRun,
  type BacktestWindow,
} from './backtest';
import { specFromDraft, type RuleDraft } from './draft';
import { durationMs } from './preview';
import { ruleChip } from './ruleChip';
import { severityHealth } from './states';
import { ta } from './t';

/** Where the rule's own firing spans are read: a board's overlays; null: no Fired row. */
export type FiredSource = { readonly board: string } | null;

export interface RuleBacktestInput {
  readonly draft: RuleDraft;
  /** The saved rule; null for a new one. */
  readonly head: AlertRule | null;
  readonly update: (patch: Partial<RuleDraft>) => void;
  /** The value format of the chips (the panel's unit); undefined: plain numbers. */
  readonly unit: PanelUnit | undefined;
  readonly fired: FiredSource;
  /** The data's draft; null: the queries have not run, nothing is read; absent: the draft's. */
  readonly preview?: PreviewDraft | null;
  /** The first span; `widest`: the first of 30 d, 7 d, 1 d within `MAX_TICKS`. */
  readonly defaultSpan: BacktestSpan | 'widest';
  /** Read the data of a condition the core cannot simulate (the drawer, #673); the editor does not. */
  readonly fetchUnsupported: boolean;
}

export interface RuleBacktest {
  readonly window: BacktestWindow;
  readonly span: BacktestSpan;
  readonly setSpan: (s: BacktestSpan) => void;
  /** The spans over the tick limit at the draft's interval. */
  readonly tooMany: readonly BacktestSpan[];
  readonly run: BacktestDataRun;
  readonly live: LiveSim | null;
  readonly edits: readonly BacktestEdit[];
  /** The saved rule's firing spans; 'failed' when unread; absent: no Fired row. */
  readonly fired?: readonly AlertOverlaySpan[] | 'failed';
  readonly notice: string | null;
  /** The saved rule's kind or condition is one the core cannot simulate. */
  readonly unsupported: boolean;
}

const DAY_MS = 86_400_000;
/** The kinds the alert core evaluates, and the conditions it does not (T16 §4.5). */
const SIMULATED_KINDS: ReadonlySet<string> = new Set(['threshold', 'absence', 'sloBurn']);
const UNSIMULATED: ReadonlySet<string> = new Set(['anomaly']);
const SPAN_DAYS: Readonly<Record<BacktestSpan, number>> = { '1d': 1, '7d': 7, '30d': 30 };
const SPANS: readonly BacktestSpan[] = ['1d', '7d', '30d'];
const WIDEST_FIRST: readonly BacktestSpan[] = ['30d', '7d', '1d'];

/** The backtest window of `span` ending at `nowMs` floored to the interval. */
export function spanWindow(span: BacktestSpan, nowMs: number, intervalMs: number): BacktestWindow {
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
export function boundsOf(d: RuleDraft): BacktestEdit['bounds'] {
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

export function useRuleBacktest(i: RuleBacktestInput): RuleBacktest {
  const { draft, head, update, unit, preview, defaultSpan, fetchUnsupported } = i;
  const uid = head?.uid ?? null;
  // A saved rule of a kind or condition the core cannot simulate (anomaly, SLO burn #684,
  // composite…): the draft shows it as a threshold, so the head says so. A draft whose condition the
  // core does not simulate yet (SLO burn until #684 part 2, `coreRuleOf`) is one too.
  const unsupported =
    (head !== null &&
      (!SIMULATED_KINDS.has(head.spec.kind) || UNSIMULATED.has(head.spec.condition.type))) ||
    coreRuleOf(draft) === 'unsupported';
  const api = useApi();
  const clock = useClock();
  const [openedAt] = useState(() => clock.now());
  const intervalMs = durationMs(draft.interval) ?? 60_000;
  const tooMany = SPANS.filter(
    (s) => tickCount(spanWindow(s, openedAt, intervalMs), intervalMs) > MAX_TICKS,
  );
  // The span the caller chose; until then the default (the widest that fits the interval).
  const [chosen, setSpan] = useState<BacktestSpan | null>(
    defaultSpan === 'widest' ? null : defaultSpan,
  );
  const span = chosen ?? WIDEST_FIRST.find((s) => !tooMany.includes(s)) ?? '1d';
  const window = spanWindow(span, openedAt, intervalMs);
  const enabled = preview !== null && (fetchUnsupported || !unsupported);
  const run = useBacktestData(draft, draft.ownerTeam, uid, window, {
    ...(preview === undefined || preview === null ? {} : { preview }),
    enabled,
  });
  const engine = useBacktestSim(run.data, run.figuresContext);
  const live = useLiveSim(engine);
  // The engine's status only: a re-render when it fails, none per result.
  const engineStatus = useSyncExternalStore(
    useCallback((cb: () => void) => engine?.subscribe(cb) ?? (() => undefined), [engine]),
    () => engine?.status ?? 'loading',
  );
  const firedBoard = i.fired?.board ?? null;
  const fired = useQuery({
    queryKey: ['backtestFired', firedBoard, uid, window.fromMs, window.toMs],
    queryFn: ({ signal }) => api.getBoardAlertOverlays(firedBoard ?? '', window, undefined, signal),
    enabled: uid !== null && firedBoard !== null,
    retry: false,
    staleTime: 60_000,
  });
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
    uid === null || firedBoard === null
      ? undefined
      : fired.isError
        ? ('failed' as const)
        : (fired.data?.rules.find((r) => r.uid === uid)?.spans ?? []);
  const notice = unsupported
    ? ta('alerts.backtest.unsupported')
    : preview === null
      ? ta('alerts.backtest.needsRun')
      : draft.ownerTeam === ''
        ? ta('alerts.backtest.needsTeam')
        : backtestNotice(run, engineStatus === 'error');
  return {
    window,
    span,
    setSpan,
    tooMany,
    run,
    live,
    edits,
    ...(firedSpans === undefined ? {} : { fired: firedSpans }),
    notice,
    unsupported,
  };
}
