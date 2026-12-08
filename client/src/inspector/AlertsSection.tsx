/**
 * The Inspector's Alerts section (ALR-094, #526 §4.4): the inspected board panel's linked rules in
 * the list's rows. Nothing outside a board panel, for a panel without rules, or after a failed read
 * (fail closed).
 */
import { useId } from 'react';
import { usePanelAlerts } from '../alerts/boardAlerts';
import { t } from '../i18n/t';
import { cx } from '../kit/cx';
import { AlertRuleRows } from '../pages/board/PanelAlerts';
import styles from './Inspector.module.css';

export function AlertsSection({ panelId }: { readonly panelId: string | null }) {
  const rules = usePanelAlerts(panelId ?? '');
  const id = useId();
  if (panelId === null || rules.length === 0) return null;
  return (
    <section className={cx(styles['section'])} data-section="alerts" aria-labelledby={id}>
      <h3 id={id} className={cx(styles['sectionTitle'])}>
        {t('inspector.section.alerts')}
      </h3>
      <AlertRuleRows panelId={panelId} rules={rules} />
    </section>
  );
}
