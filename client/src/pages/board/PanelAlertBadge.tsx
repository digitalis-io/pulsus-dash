/**
 * The panel header's alert badge (ALR-091, #526 §4.4): the worst linked rule's state glyph and
 * name, the rule count when more than one, in the worst firing severity's health (Error and NoData
 * Unknown, others muted), filled for Firing and Silenced, and ≠ when a link drifted. A button that
 * opens the panel's list; nothing without rules.
 */
import type { PanelRule } from '../../alerts/boardAlerts';
import { panelBadge } from '../../alerts/states';
import { cx } from '../../kit/cx';
import { StateEncoding } from '../../theme/stateEncoding';
import styles from './PanelAlerts.module.css';

export function PanelAlertBadge({
  rules,
  onPress,
}: {
  readonly rules: readonly PanelRule[];
  readonly onPress: () => void;
}) {
  const b = panelBadge(rules);
  if (b === null) return null;
  return (
    <button
      type="button"
      className={cx(
        styles['badge'],
        b.health === 'muted' ? undefined : StateEncoding[b.health].className,
      )}
      aria-label={b.label}
      data-health={b.health}
      data-filled={b.filled ? '' : undefined}
      data-alert-badge={b.state}
      onClick={onPress}
    >
      <span className={cx(styles['badgeText'])}>{b.text}</span>
      {b.drifted && (
        <span className={cx(styles['drift'])} aria-hidden="true">
          ≠
        </span>
      )}
    </button>
  );
}
