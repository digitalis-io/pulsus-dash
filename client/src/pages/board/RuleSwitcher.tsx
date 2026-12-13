/**
 * The alert window's rule switcher (#673 §4.3; issue AC 7): a select of the panel's linked rules
 * (and a new alert). A clean draft switches at once (`open` the other rule's window); a dirty one
 * asks "Discard changes to ‹title›?" first. Disabled while a save's answer is unknown. Shown when
 * the panel has a linked rule.
 */
import { useState, type JSX } from 'react';
import { useAlertAuthoring } from '../../alerts/authoring';
import { usePanelAlerts } from '../../alerts/boardAlerts';
import { ta } from '../../alerts/t';
import { Button } from '../../kit/Button';
import { cx } from '../../kit/cx';
import { ModalDialog } from '../../kit/Dialog';
import { Select } from '../../kit/Select';
import styles from './AlertAuthoring.module.css';

export interface RuleSwitcherProps {
  readonly panelId: string;
  /** The rule in the window; null for a new one. */
  readonly current: string | null;
  /** The window's rule title, for the question. */
  readonly title: string;
  readonly dirty: boolean;
  readonly frozen: boolean;
}

const NEW = '__new';

export function RuleSwitcher(p: RuleSwitcherProps): JSX.Element | null {
  const rules = usePanelAlerts(p.panelId);
  const authoring = useAlertAuthoring();
  const [ask, setAsk] = useState<string | null>(null);
  if (authoring === null || rules.length === 0) return null;
  const go = (id: string): void => {
    authoring.open(
      id === NEW
        ? { kind: 'create', panelId: p.panelId }
        : { kind: 'edit', panelId: p.panelId, uid: id },
    );
  };
  return (
    <div className={cx(styles['switcher'])} data-rule-switcher="">
      <Select
        label={ta('alerts.switch.label')}
        value={p.current ?? NEW}
        isDisabled={p.frozen}
        options={[
          ...rules.map((r) => ({ id: r.rule.uid, label: r.rule.title })),
          { id: NEW, label: ta('alerts.switch.new') },
        ]}
        onChange={(id) => {
          if (id === (p.current ?? NEW)) return;
          if (p.dirty) setAsk(id);
          else go(id);
        }}
      />
      <ModalDialog
        title={ta('alerts.switch.discardTitle', { title: p.title })}
        isOpen={ask !== null}
        isDismissable
        onOpenChange={(open) => {
          if (!open) setAsk(null);
        }}
      >
        <p className={cx(styles['message'])}>{ta('alerts.switch.discardBody')}</p>
        <div className={cx(styles['footer'])}>
          <Button variant="ghost" slot="close">
            {ta('alerts.switch.keep')}
          </Button>
          <Button
            variant="primary"
            onPress={() => {
              const id = ask;
              setAsk(null);
              if (id !== null) go(id);
            }}
          >
            {ta('alerts.switch.discard')}
          </Button>
        </div>
      </ModalDialog>
    </div>
  );
}
