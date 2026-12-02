/** Stub (plan #411 §3.2). */
import { useState } from 'react';
import type { DataPanelSpec } from '../../api/types';

export function usePreviewVis(
  vis: DataPanelSpec['vis'],
  _typing: { readonly current: boolean },
): DataPanelSpec['vis'] {
  return useState(vis)[0];
}
