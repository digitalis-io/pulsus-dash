/**
 * The marks of an alert's state and severity (product 07 Tables 3.2 and 3.3), without their names: what
 * a page shares with the board's linked rules without loading the strings of those.
 */
import type { OverlayRuleState } from '../api/types';

export const STATE_GLYPH: Readonly<Record<OverlayRuleState, string>> = {
  firing: '●',
  error: '✖',
  nodata: '⊘',
  pending: '◔',
  silenced: '● 🔇',
  maintenance: '🛠',
  paused: '⏸',
  normal: '○',
};

/** SEV1 failing, SEV2 and SEV3 degraded, SEV4 watch (Table 3.3). */
export function severityHealth(sev: string): 'failing' | 'degraded' | 'watch' {
  return sev === 'SEV1' ? 'failing' : sev === 'SEV4' ? 'watch' : 'degraded';
}
