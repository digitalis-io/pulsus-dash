/**
 * A link state's texts (#674 §3.3; T16 Table 4.17a, ALR-097): what a row, the drawer chip and the
 * rule page's Boards card say of one link. In sync; Not checked (unverified); drifted, a line per
 * side that moved (≠ the panel's query, ≠ the rule's); Unlinked · its reason (`refRemoved` reads
 * "query removed").
 */
import { ta } from '../t';

const REASONS = {
  boardDeleted: 'alerts.link.reason.boardDeleted',
  panelRemoved: 'alerts.link.reason.panelRemoved',
  refRemoved: 'alerts.link.reason.refRemoved',
  boardMissing: 'alerts.link.reason.boardMissing',
} as const;

const isReason = (r: string | undefined): r is keyof typeof REASONS =>
  r !== undefined && Object.hasOwn(REASONS, r);

export function linkStateTexts(s: {
  readonly state: string;
  readonly drift?: string;
  readonly reason?: string;
}): string[] {
  switch (s.state) {
    case 'inSync':
      return [ta('alerts.overlay.link.inSync')];
    case 'drifted': {
      const d = s.drift ?? 'both';
      return [
        ...(d === 'rule' ? [] : [`≠ ${ta('alerts.overlay.link.panel')}`]),
        ...(d === 'panel' ? [] : [`≠ ${ta('alerts.overlay.link.rule')}`]),
      ];
    }
    case 'unlinked':
      return [
        ta('alerts.link.unlinked', {
          reason: ta(REASONS[isReason(s.reason) ? s.reason : 'boardMissing']),
        }),
      ];
    default:
      return [ta('alerts.overlay.link.unverified')];
  }
}
