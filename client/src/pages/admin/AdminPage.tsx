/** Admin: placeholders for data sources and identity (#59), and with sign-in on the way to the users (#60); the way to the audit log (#992). */
import { t } from '../../i18n/t';
import { Card } from '../../kit/Card';
import { Link } from 'react-router';
import { useSession } from '../../app/providers';
import { tu } from '../../i18n/messages.users';
import { usePageTitle } from '../../shell/PageTitle';
import { useShellRoute } from '../../shell/useShellRoute';
import { contextSearchString } from '../../state/contextSearch';
import { useTimeContext } from '../../state/useTimeContext';
import { useToAudit } from '../shared/useToAudit';
import styles from '../pages.module.css';
import { cx } from '../../kit/cx';

export function AdminPage() {
  usePageTitle(t('admin.title'));
  const { canSignOut } = useSession();
  const { tenant } = useShellRoute();
  const audit = useToAudit();
  const { search } = useTimeContext();
  return (
    <div className={cx(styles['cards'])}>
      <Card title={t('admin.dataSources')}>
        <p className={cx(styles['muted'])}>{t('admin.noDataSources')}</p>
      </Card>
      {canSignOut ? (
        <Card title={tu('users.title')}>
          <p className={cx(styles['muted'])}>{tu('users.card')}</p>
          <Link
            to={{ pathname: `/t/${tenant}/admin/users`, search: contextSearchString(search) }}
            className={cx(styles['link'])}
          >
            {tu('users.manage')}
          </Link>
        </Card>
      ) : (
        <Card title={t('admin.identity')}>
          <p className={cx(styles['muted'])}>{t('admin.noIdentity')}</p>
        </Card>
      )}
      {audit !== null && (
        <Card title={t('nav.audit')}>
          <p className={cx(styles['muted'])}>{t('admin.audit')}</p>
          <Link to={audit.to()} className={cx(styles['link'])}>
            {t('admin.audit.open')}
          </Link>
        </Card>
      )}
    </div>
  );
}
