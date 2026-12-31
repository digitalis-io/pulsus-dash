/** What the user last split a trace by, kept in the browser: it splits the next one, too, if it can (SRF-085). */
import { attributeText, type TraceAttribute } from '../../../api/traces';
import { safeStorage } from '../../../theme/theme';
import { isAttribute, readField } from '../../../traces/query/field';

const KEY = 'pulsus-dash.traceSplit';

export function likedSplit(): TraceAttribute | null {
  try {
    const f = readField(safeStorage()?.getItem(KEY) ?? '');
    return f !== null && isAttribute(f) ? f : null;
  } catch {
    return null;
  }
}

export function likeSplit(by: TraceAttribute): void {
  try {
    safeStorage()?.setItem(KEY, attributeText(by));
  } catch {
    // Blocked: it is liked on this page only.
  }
}
