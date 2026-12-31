/** When a silence holds. The shapes only: the tests beside it fail until it is written. */
import type { SilenceRepeat, SilenceSchedule, SilenceWindow } from '../../api/silences';

export type OnDay =
  | { readonly kind: 'day'; readonly date: number }
  | { readonly kind: 'last' }
  | { readonly kind: 'nth'; readonly week: number | 'last'; readonly weekday: number };
export interface Repeating {
  readonly unit: SilenceRepeat['unit'];
  readonly every: number;
  readonly weekdays: readonly number[];
  readonly on: OnDay;
  readonly from: number;
  readonly to: number;
  readonly first: number;
  readonly last: number;
}
export interface When {
  readonly zone: string;
  readonly start: number | null;
  readonly end: { readonly lasts: number } | { readonly at: number };
  readonly repeat: Repeating | null;
}
const same = (w: When, ..._: readonly unknown[]): When => w;
export const newWhen = (zone: string): When => ({
  zone,
  start: null,
  end: { lasts: 0 },
  repeat: null,
});
export const fromSchedule = (_: SilenceSchedule, zone: string): When => newWhen(zone);
export const toSchedule = (_: When): SilenceSchedule => ({});
export const windowsIn = (..._: readonly unknown[]): SilenceWindow[] => [];
export const nextWindow = (..._: readonly unknown[]): SilenceWindow | null => null;
export const startOf = (_: When, now: number): number => now;
export const endOf = startOf;
export const morningAfter = (ms: number, _: string): number => ms;
export const lengthOf = (_: When, __: number): string | null => null;
export const daysOfMonth = (_: Repeating): OnDay[] => [];
export const again = same;
export const fromNow = same;
export const moved = same;
export const resized = same;
export const withEnd = same;
export const withEvery = same;
export const withLast = same;
export const withLength = same;
export const withOnDay = same;
export const withStart = same;
export const withUnit = same;
export const withWeekday = same;
