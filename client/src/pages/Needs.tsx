/** A page for some roles (#60): anybody else who opens its address reads which role it needs. */
import type { ComponentType } from 'react';
import { useCan, type Permission } from '../app/can';
import { t, type MessageId } from '../i18n/start';
import { cx } from '../kit/cx';
import { EmptyState } from '../kit/EmptyState';
import { usePageTitle } from '../shell/PageTitle';
import styles from './pages.module.css';

type RoleName = Extract<MessageId, `role.${string}`>;

function Denied({ title, role }: { readonly title: MessageId; readonly role: RoleName }) {
  usePageTitle(t(title));
  return (
    <EmptyState title={t('needs.title', { role: t(role) })}>
      <p className={cx(styles['muted'])}>{t('needs.ask')}</p>
    </EmptyState>
  );
}

/** `Page` for who holds `permission`; `role` is the least that does. */
export function needs(
  permission: Permission,
  role: RoleName,
  title: MessageId,
  Page: ComponentType,
): ComponentType {
  return function Needs() {
    return useCan(permission) ? <Page /> : <Denied title={title} role={role} />;
  };
}
