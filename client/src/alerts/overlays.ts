/** Stub (#526 part B, tests first). */
import type { AlertOverlaySpan, AlertRuleOverlay } from '../api/types';
import type { PanelOutcome } from '../boards/panelRun';
import type { AlertPaint, ThresholdState } from '../engine/api';
import type { PanelRule } from './boardAlerts';

export interface AlertLineModel {
  readonly rule: string;
  readonly health: ThresholdState;
  readonly op: 'above' | 'below' | 'inside' | 'outside';
  readonly values: readonly number[];
  readonly chip: string;
}

export interface LaneSpan {
  readonly fromMs: number;
  readonly toMs: number | null;
  readonly clipped: boolean;
  readonly state: AlertOverlaySpan['state'];
  readonly rule: string;
  readonly title: string;
  readonly health: ThresholdState;
  readonly src: {
    readonly fromMs: number;
    readonly toMs: number | null;
    readonly clipped: boolean;
  };
  readonly n: number | null;
}

export interface AlertLaneModel {
  readonly id: string;
  readonly folded: number;
  readonly foldTitles: readonly string[];
  readonly spans: readonly LaneSpan[];
  readonly marks: readonly { readonly atMs: number; readonly kind: 'onset' | 'resolved' }[];
}

export interface PanelAlertModel {
  readonly lines: readonly AlertLineModel[];
  readonly moreLines: number;
  readonly lanes: readonly AlertLaneModel[];
  readonly problemKeys: readonly string[];
  readonly truncated: boolean;
  readonly underlay: AlertPaint;
}

export function ruleRef(_rule: AlertRuleOverlay): string | null {
  return null;
}

export function foldLane(_rules: readonly PanelRule[]): AlertLaneModel {
  return { id: 'fold', folded: 0, foldTitles: [], spans: [], marks: [] };
}

export function alertModel(
  _rules: readonly PanelRule[],
  _fmt: (v: number) => string,
  _outcome: PanelOutcome | null,
): PanelAlertModel | null {
  return null;
}
