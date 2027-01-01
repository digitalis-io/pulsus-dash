/** What the find page asks for a query, and what a press makes of it. Not built yet. */
import type { TraceAttribute } from '../../../api/traces';
import type { TraceSelected } from '../../../state/tracesParams';
import type { Reading } from '../../../traces/query/read';
import type { Value } from '../../../traces/query/value';

export const START = '';
export const asked = (q: string): string => q;
export const uncounted = (_r: Reading): 'two-steps' | 'by-hand' | null => null;
export const isOfRequests = (_r: Reading): boolean => false;
export const pictureText = (r: Reading): string => r.text;
export const searchText = (r: Reading, _sel: TraceSelected | null): string => r.text;
export const listText = (r: Reading, _by: TraceAttribute): string => r.text;
export const answersText = (_list: string, _by: TraceAttribute): string | null => null;
export const chosenOf = (_r: Reading, _by: TraceAttribute): Value | null | undefined => undefined;
export const pressed = (
  r: Reading,
  _by: TraceAttribute,
  _value: Value | null,
  _sel: TraceSelected | null,
): string => r.text;
export const roundly = (s: { min: number; max: number }) => s;
export const cleaned = (text: string): string => text;
