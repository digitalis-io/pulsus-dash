/** The length of a time range in words: "1d 2h 5m 10s" (IA-020). */
import { t, type MessageId } from './start';

const UNITS: readonly (readonly [ms: number, id: MessageId])[] = [
  [86_400_000, 'time.span.d'],
  [3_600_000, 'time.span.h'],
  [60_000, 'time.span.m'],
  [1_000, 'time.span.s'],
];

/**
 * Days (of 24 hours), hours, minutes and seconds, without the parts that are zero. The length is
 * rounded to the second; under a second it is in milliseconds.
 */
export function formatSpan(fromMs: number, toMs: number): string {
  const ms = Math.max(0, Math.round(toMs - fromMs));
  if (ms < 1_000) return t('time.span.ms', { n: ms });
  let rest = Math.round(ms / 1_000) * 1_000;
  const parts: string[] = [];
  for (const [size, id] of UNITS) {
    const n = Math.floor(rest / size);
    rest -= n * size;
    if (n > 0) parts.push(t(id, { n }));
  }
  return parts.join(' ');
}
