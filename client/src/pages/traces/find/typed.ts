/** What is typed into the box of the find page. Not built yet. */
import type { TraceKeyAttribute } from '../../../api/traces';
import type { Condition } from '../../../traces/query/read';

export type Typed =
  | { readonly to: 'trace'; readonly id: string }
  | { readonly to: 'query'; readonly text: string }
  | { readonly to: 'conditions'; readonly conditions: readonly Condition[] };

export const typedAs = (text: string, _tags: readonly TraceKeyAttribute[]): Typed | null => ({
  to: 'query',
  text,
});
