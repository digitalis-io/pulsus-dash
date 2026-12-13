/**
 * The rule's backtest, shared by the panel's alert drawer and the rule editor (#627 §3.3). Stub.
 */
import type { AlertOverlaySpan, AlertRule, PreviewDraft } from '../api/types';
import type { BacktestEdit, BacktestSpan } from '../pages/board/BacktestChart';
import type { LiveSim } from '../pages/board/backtestLive';
import type { BacktestDataRun, BacktestWindow } from './backtest';
import type { RuleDraft } from './draft';

export type FiredSource = { readonly board: string } | null;

export interface RuleBacktestInput {
  readonly draft: RuleDraft;
  readonly head: AlertRule | null;
  readonly update: (patch: Partial<RuleDraft>) => void;
  readonly unit: string | undefined;
  readonly fired: FiredSource;
  readonly preview?: PreviewDraft | null;
  readonly defaultSpan: BacktestSpan | 'widest';
  readonly fetchUnsupported: boolean;
}

export interface RuleBacktest {
  readonly window: BacktestWindow;
  readonly span: BacktestSpan;
  readonly setSpan: (s: BacktestSpan) => void;
  readonly tooMany: readonly BacktestSpan[];
  readonly run: BacktestDataRun;
  readonly live: LiveSim | null;
  readonly edits: readonly BacktestEdit[];
  readonly fired?: readonly AlertOverlaySpan[] | 'failed';
  readonly notice: string | null;
  readonly unsupported: boolean;
}

const DAY_MS = 86_400_000;
const SPAN_DAYS: Readonly<Record<BacktestSpan, number>> = { '1d': 1, '7d': 7, '30d': 30 };

export function spanWindow(span: BacktestSpan, nowMs: number, intervalMs: number): BacktestWindow {
  const toMs = Math.floor(nowMs / intervalMs) * intervalMs;
  return { fromMs: toMs - SPAN_DAYS[span] * DAY_MS, toMs };
}

export function boundsOf(_d: RuleDraft): BacktestEdit['bounds'] {
  return [];
}

export function useRuleBacktest(i: RuleBacktestInput): RuleBacktest {
  return {
    window: spanWindow('7d', 0, 60_000),
    span: '7d',
    setSpan: () => undefined,
    tooMany: [],
    run: {
      status: 'idle',
      data: null,
      error: null,
      context: null,
      figuresContext: {
        history: { available: false },
        routing: null,
        ruleLabels: {},
        notify: i.draft.notify,
      },
      rule: null,
      problem: null,
    },
    live: null,
    edits: [],
    notice: null,
    unsupported: false,
  };
}
