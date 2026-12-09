/** A create or save whose answer may be lost (#527 §3.5). Stub until the implementation lands. */
export const RETRY_WINDOW_MS = 0;
export const CLOCK_MARGIN_MS = 0;

export type Submission<T> =
  | { readonly phase: 'idle' }
  | {
      readonly phase: 'sending' | 'retrying' | 'pending' | 'unresolved';
      readonly key: string;
      readonly body: T;
      readonly sentMono: number;
      readonly sentWall: number;
    }
  | { readonly phase: 'done'; readonly result: unknown }
  | { readonly phase: 'savedHidden' };

export interface Clocks {
  mono(): number;
  wall(): number;
}

export function useSubmission<T, R>(
  _send: (body: T, key: string) => Promise<R>,
  _clocks?: Clocks,
): {
  readonly state: Submission<T>;
  readonly error: unknown;
  submit(body: T): void;
  retry(): void;
  giveUp(): void;
  discard(): void;
} {
  return {
    state: { phase: 'idle' },
    error: null,
    submit: () => undefined,
    retry: () => undefined,
    giveUp: () => undefined,
    discard: () => undefined,
  };
}
