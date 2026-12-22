import type { components } from '../../api/gen/schema';

export type Week = components['schemas']['ContactPointWeek'];
export type Failure = components['schemas']['DeliveryFailure'];

export interface Hour {
  readonly delivered: number;
  readonly failed: number;
  readonly unsent?: number;
}

export type HealthMark =
  'lastFailed' | 'everyTry' | 'someTries' | 'someUnsent' | 'healthy' | 'unknown';

export const healthMark = (_hour: Hour | null, _marked: boolean): HealthMark | null => null;
export const hourText = (_hour: Hour): string => '';
export const weekText = (_week: Week, _nowMs: number, _tz: string): string => '';
export const failureText = (_f: Failure): string => '';
export const markedKinds = (
  _integrations: readonly { readonly uid: string; readonly kind: string }[],
  _lastFailed: readonly string[],
): string[] => [];
