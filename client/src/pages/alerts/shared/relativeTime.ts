import { formatDate, formatTime } from '../../../i18n/format';

/** "2 min ago" for a recent time, else the date and time. */
export function relativeTime(ms: number, nowMs: number, timeZone: string): string {
  const s = Math.round((nowMs - ms) / 1000);
  const rtf = new Intl.RelativeTimeFormat('en-GB', { numeric: 'auto', style: 'short' });
  if (s < 60) return rtf.format(-Math.max(s, 0), 'second');
  if (s < 3600) return rtf.format(-Math.floor(s / 60), 'minute');
  if (s < 86_400) return rtf.format(-Math.floor(s / 3600), 'hour');
  return `${formatDate(ms, timeZone)}, ${formatTime(ms, timeZone)}`;
}
