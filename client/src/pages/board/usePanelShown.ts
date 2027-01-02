/** What is shown of a panel's series: as it is saved, or what was chosen here since, on this page alone (VIZ-153). */
import { useState } from 'react';
import type { Shown } from '../../boards/shown';

export function usePanelShown(): readonly [Shown, (v: Shown) => void] {
  const [chosen, setChosen] = useState<Shown>('all');
  return [chosen, setChosen];
}
