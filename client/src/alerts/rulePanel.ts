/**
 * The rule editor's backtest chart panel (#627 §3.4): a synthetic line panel; only its vis and
 * title are read.
 */
import type { DataPanelSpec } from '../api/types';

export function rulePanel(title: string): DataPanelSpec {
  return { id: 'rule', title, grid: { x: 0, y: 0, w: 1, h: 1 }, vis: { kind: 'stat' } };
}
