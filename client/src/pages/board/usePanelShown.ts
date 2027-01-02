/** What is shown of a panel's series: as it is saved, or what was chosen here since, on this page alone (VIZ-153). */
import { useState } from 'react';
import type { DataPanelSpec } from '../../api/types';
import type { Shown } from '../../boards/shown';

export function usePanelShown({
  vis,
}: Pick<DataPanelSpec, 'vis'>): readonly [Shown, (v: Shown) => void] {
  const saved = vis.shown ?? 'all';
  const [chosen, setChosen] = useState<{ readonly over: Shown; readonly shown: Shown } | null>(
    null,
  );
  // Until the panel is saved with another one.
  const isOf = chosen?.over === saved;
  return [
    isOf ? chosen.shown : saved,
    (shown) => {
      setChosen({ over: saved, shown });
    },
  ];
}
