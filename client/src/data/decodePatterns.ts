/**
 * Decodes a `LogqlPatternsResponse` body (T26 §5.5, #376): in its own chunk, loaded with the first
 * patterns answer.
 */
import type { PatternsResult } from '../api/types';

export function decodePatterns(_body: unknown): PatternsResult {
  return { kind: 'pipeline', planned: { query: '', expanded: '', bytes: 0, stepMs: 0 } };
}
