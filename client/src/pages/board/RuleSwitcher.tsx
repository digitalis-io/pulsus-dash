import type { JSX } from 'react';

export interface RuleSwitcherProps {
  readonly panelId: string;
  readonly current: string | null;
  readonly title: string;
  readonly dirty: boolean;
  readonly frozen: boolean;
}

export function RuleSwitcher(_p: RuleSwitcherProps): JSX.Element | null {
  return null;
}
