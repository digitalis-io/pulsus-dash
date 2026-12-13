/**
 * The rule editor's backtest chart panel (#627 §3.4): a synthetic line panel titled as the rule,
 * sized as the server's new panel (12 × 8, #579). The chart reads only its vis and title; it has no
 * query (the backtest's data is the rule's).
 */
import type { DataPanelSpec } from '../api/types';

export function rulePanel(title: string): DataPanelSpec {
  return { id: 'rule', title, grid: { x: 0, y: 0, w: 12, h: 8 }, vis: { kind: 'line' } };
}
