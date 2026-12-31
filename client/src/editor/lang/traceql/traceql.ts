/**
 * TraceQL as a `QueryLanguage` (T09 §5.1, ADR-0018): highlighting, and the diagnostics of a run shared with the other
 * languages (the server gives positions in the text as typed, ADR-0021 §3). The shape claims nothing: whether a query is
 * a search or gives numbers over time is the answer's `kind`. Nothing here decides whether a query is valid (T09-002).
 */
import { positionDiagnostics } from '../diagnostics';
import { UNKNOWN_SHAPE, type QueryLanguage } from '../types';
import { traceqlExtensions } from './extensions';

export const traceql: QueryLanguage = {
  lang: 'traceql',
  editor: traceqlExtensions,
  shape: () => UNKNOWN_SHAPE,
  diagnosticsOf: positionDiagnostics,
  // ⌘K detection (INT-038) is not built yet: TraceQL claims no prefix.
  detect: () => 0,
};
