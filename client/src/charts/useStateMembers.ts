/**
 * A state timeline panel's member lists (T25-011, T21 §5): one `StateMembers` per frame, registered
 * with the Inspector host under the panel id, so "+k more" resolves `(panelId, runId)` to this
 * panel's complete lists only (F17). Stable while the panel id is.
 */
import { useEffect, useState } from 'react';
import { useInspector } from '../inspector/host';
import { StateMembers } from './stateTarget';

export function useStateMembers(panelId: string | undefined): StateMembers {
  const api = useInspector();
  // Run ids carry the panel id: one store serves the frame for its life.
  const [members] = useState(() => new StateMembers());
  useEffect(() => {
    if (api === null || panelId === undefined) return undefined;
    return api.registerMembers(panelId, (runId) => members.resolve(runId));
  }, [api, panelId, members]);
  return members;
}
