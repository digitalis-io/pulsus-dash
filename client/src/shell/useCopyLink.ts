/**
 * Copies a link (IA-023, #794). A link that is too long to open is not copied. Where the browser refuses
 * the clipboard, as on a page without https, `byHand` is the link, for a field that shows it selected.
 */
import { useCallback, useMemo, useState } from 'react';
import { MAX_REQUEST_TARGET, requestTargetBytes } from '../state/boardParams';

export type CopyStatus = 'idle' | 'copied' | 'failed' | 'tooLong';

export interface CopyLink {
  readonly status: CopyStatus;
  readonly byHand: string | null;
  readonly copy: (url: string) => void;
  readonly reset: () => void;
}

const IDLE = { status: 'idle', byHand: null } as const;

export function useCopyLink(): CopyLink {
  const [state, setState] = useState<Pick<CopyLink, 'status' | 'byHand'>>(IDLE);
  const copy = useCallback((url: string): void => {
    const u = new URL(url);
    if (requestTargetBytes(u.pathname, u.search) > MAX_REQUEST_TARGET) {
      setState({ status: 'tooLong', byHand: null });
      return;
    }
    setState((s) => ({ ...s, byHand: null }));
    // Without https there is no `navigator.clipboard`: the call throws inside the promise.
    Promise.resolve()
      .then(() => navigator.clipboard.writeText(url))
      .then(
        () => {
          setState({ status: 'copied', byHand: null });
        },
        () => {
          setState({ status: 'failed', byHand: url });
        },
      );
  }, []);
  const reset = useCallback(() => {
    setState(IDLE);
  }, []);
  return useMemo(() => ({ ...state, copy, reset }), [state, copy, reset]);
}
