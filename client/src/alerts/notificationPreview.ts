/** The notification preview's model (#709 §3.5): not yet implemented. */
import type { BacktestData } from './core/simulate';
import type { Figures } from './core/figures';
import type {
  AlertNotificationPage,
  AlertNotificationPreview,
  AlertNotificationPreviewRequest,
  AlertRule,
  IntegrationRef,
  PreviewDraft,
} from '../api/types';

export type PreviewFiringChoice =
  | {
      readonly kind: 'backtest';
      readonly labels: Readonly<Record<string, string>>;
      readonly startMs: number;
      readonly endMs: number | null;
    }
  | {
      readonly kind: 'job';
      readonly job: string;
      readonly atMs: number;
      readonly contactPoint: string;
      readonly integrationKind: string;
    };

export interface RuleMeta {
  readonly ownerTeam: string;
  readonly title: string;
  readonly severity: string;
  readonly labels: Readonly<Record<string, string>>;
  readonly annotations: Readonly<Record<string, string>>;
  readonly notify: boolean;
}

export function backtestFirings(_f: Figures, _d: BacktestData): PreviewFiringChoice[] {
  return [];
}

export function pastFirings(_page: AlertNotificationPage): PreviewFiringChoice[] {
  return [];
}

export function previewRequest(
  _head: AlertRule | null,
  _dirty: boolean,
  _draft: PreviewDraft | null,
  _meta: RuleMeta,
  _f: PreviewFiringChoice,
  _contactPoint: string | null,
  _integration?: IntegrationRef,
): AlertNotificationPreviewRequest | null {
  return null;
}

export interface PreviewRun {
  readonly data: AlertNotificationPreview | null;
  readonly loading: boolean;
  readonly error: unknown;
}
