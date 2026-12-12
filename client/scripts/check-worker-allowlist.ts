/** Stub (#450 tests first): `ci:worker-allowlist` reports nothing yet. */
import type { Finding } from './lib/report.ts';

export function checkWorkerAllowlist(
  _src: string,
  _cache: string,
  _outDirs: readonly string[],
): Finding[] {
  return [];
}
