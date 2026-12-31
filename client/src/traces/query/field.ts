import type { TraceScope } from '../../api/traces';

/** What a step, or its request, has by definition. */
export type Intrinsic =
  | 'name'
  | 'kind'
  | 'status'
  | 'statusMessage'
  | 'duration'
  | 'trace:duration'
  | 'trace:id'
  | 'span:id'
  | 'span:parentID'
  | 'rootName';

/** `any`: written without a scope, so on the step or else on its resource. */
export type Field =
  { readonly scope: TraceScope | 'any'; readonly key: string } | { readonly intrinsic: Intrinsic };

export const fieldText = (f: Field): string | null => `${JSON.stringify(f)}?`;
export const readField = (text: string): Field | null => ({ scope: 'any', key: `${text}?` });
