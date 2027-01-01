/** The TraceQL text field: `QueryEditorHost` with TraceQL's highlighting. It completes nothing: every task has a control. */
import type { JSX } from 'react';
import { traceqlExtensions } from './lang/traceql/extensions';
import { QueryEditorHost, type QueryEditorBaseProps } from './QueryEditorHost';

const NOTHING = { typingDelayMs: 0, slots: 1 } as const;

export const TraceQLEditor = (p: QueryEditorBaseProps): JSX.Element => (
  <QueryEditorHost {...p} language={traceqlExtensions} completion={NOTHING} />
);
