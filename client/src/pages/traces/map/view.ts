/** Whether the map stood when it was left, kept for this screen. */
import { safeStorage } from '../../../theme/theme';

const KEY = 'pulsus-dash.mapView';

export function keptView(): boolean {
  try {
    return safeStorage()?.getItem(KEY) === '3d';
  } catch {
    return false;
  }
}

export function keepView(stands: boolean): void {
  try {
    safeStorage()?.setItem(KEY, stands ? '3d' : '2d');
  } catch {
    // Blocked: the address has it.
  }
}
