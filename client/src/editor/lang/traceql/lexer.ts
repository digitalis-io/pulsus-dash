export type TraceTokenKind =
  | 'space'
  | 'ident'
  | 'variable'
  | 'string'
  | 'number'
  | 'duration'
  | 'op'
  | 'lbrace'
  | 'rbrace'
  | 'lparen'
  | 'rparen'
  | 'comma'
  | 'error';

export interface TraceToken {
  readonly kind: TraceTokenKind;
  /** UTF-16 index of the first character. */
  readonly from: number;
  /** UTF-16 index after the last character. */
  readonly to: number;
  /** A string's closing quote is present; true for every other token. */
  readonly closed: boolean;
}

export const lexTraceQL = (_text: string): TraceToken[] => [
  { kind: 'error', from: 0, to: 0, closed: true },
];
