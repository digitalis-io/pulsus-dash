/**
 * The log lines of the #377 tests (plan §5): Q, fixture P's seven lines (T26 §10), as pages of a
 * `LogBuffer` over the 12:00–13:00 window of the patterns transcripts.
 */
import type { LogFrame } from '../data/logFrame';
import { LogBuffer } from '../logs/logBuffer';
import { logFrame } from './logFrames';

/** 2026-11-19 12:00–13:00 UTC. */
export const FROM_MS = 1795089600000;
export const TO_MS = 1795093200000;
export const WINDOW = { fromMs: FROM_MS, toMs: TO_MS } as const;

export const Q: readonly string[] = [
  'timeout calling payments after 1500ms',
  'GET /api/v1/users 200 12ms',
  'user=alice logged in',
  'status=500 path="/a"',
  '(retry 3)',
  'a:b:c1',
  'x'.repeat(70),
];
/** Q's templates, in Q's order. */
export const Q_TEMPLATES: readonly string[] = [
  'timeout calling payments after <_>',
  'GET <_> <_> <_>',
  'user=alice logged in',
  'status=<_> path="/a"',
  '(retry <_>)',
  'a:<_>',
  '<_>',
];
export const P1 = 'timeout calling payments after <_>';

/** `HH:MM:SS` on the window's day, in ms. */
export function at(hh: number, mm: number, ss = 0): number {
  return Date.UTC(2026, 10, 19, hh, mm, ss);
}

/** A frame of `lines`, the first at `startMs`, one second apart. */
export function linesFrame(lines: readonly string[], startMs: number): LogFrame {
  return logFrame(
    lines.map((line, i) => ({
      ts: BigInt(startMs + i * 1000) * 1_000_000n,
      level: 'info' as const,
      line,
    })),
  );
}

/** Accepts `frame` as page `k` (cursor `c<k+1>`, null when `last`). */
export function acceptPage(b: LogBuffer, k: number, frame: LogFrame, last = false): string {
  return b.accept(k, { frame, cursor: last ? null : `c${String(k + 1)}` }, null);
}
