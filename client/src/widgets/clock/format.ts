/** Stub (tests first, #199). */
import type { ClockCountdown, ClockZone } from '../../api/types';

export interface ZoneRow {
  readonly tz: string;
  readonly label: string;
  readonly time: string;
  readonly date: string;
  readonly offset: string;
  readonly dayDiff: string;
  readonly night: boolean;
  readonly unknown: boolean;
}

export function zoneRow(
  _now: number,
  z: ClockZone,
  _ctx: string,
  _o: { hourCycle: 'auto' | 'h12' | 'h23'; seconds: boolean; date: boolean },
): ZoneRow {
  return {
    tz: z.tz,
    label: '',
    time: '',
    date: '',
    offset: '',
    dayDiff: '',
    night: false,
    unknown: false,
  };
}

export function countdownCore(_r: number): string {
  return '';
}

export function countdownText(
  _to: number,
  _now: number,
  _tz: string,
  _locale: string,
  _hourCycle: 'auto' | 'h12' | 'h23',
): string {
  return '';
}

export function countdownAnnounce(_prevR: number, _r: number): 'crossing' | null {
  return null;
}

export function countdownRow(
  _now: number,
  c: ClockCountdown,
  _tz: string,
  _locale: string,
  _hourCycle: 'auto' | 'h12' | 'h23',
): { readonly label: string; readonly text: string } | null {
  return { label: c.label, text: '' };
}
