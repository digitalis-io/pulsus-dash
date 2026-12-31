/**
 * The page header (D9, IA-016, VL-017): breadcrumb, title and star toggle on the left (the title
 * truncates first); time range picker, refresh control and user menu on the right. On a phone the
 * menu's button comes first.
 */
import { useQuery } from '@tanstack/react-query';
import { useParams } from 'react-router';
import { useApi } from '../app/providers';
import { useChunk } from '../app/useChunk';
import { Breadcrumb } from './Breadcrumb';
import { usePageTitleValue } from './PageTitle';
import { PhoneMenu } from './PhoneMenu';
import { RefreshControl } from './RefreshControl';
import { silenceMarkLoader } from './silenceMark';
import { StarToggle } from './StarToggle';
import { TimeRangePicker } from './TimeRangePicker';
import { UserMenu } from './UserMenu';
import { useShellRoute } from './useShellRoute';
import styles from './Header.module.css';
import { t } from '../i18n/t';
import { Button } from '../kit/Button';
import { cx } from '../kit/cx';

function BoardStar({ tenant, uid }: { tenant: string; uid: string }) {
  const api = useApi();
  const board = useQuery({
    queryKey: ['board', tenant, uid],
    queryFn: ({ signal }) => api.getBoard(tenant, uid, signal),
  });
  return board.isSuccess ? <StarToggle tenant={tenant} uid={uid} /> : null;
}

function Silenced() {
  const chunk = useChunk(silenceMarkLoader);
  if (chunk.kind === 'ready') return <chunk.value />;
  if (chunk.kind === 'loading') return null;
  // A page mustn't look as if nothing were silenced.
  return <Button onPress={chunk.retry}>{t('silences.unknown')}</Button>;
}

export function Header() {
  const title = usePageTitleValue();
  const { routeId, tenant, uid } = useShellRoute();
  // One trace has a time of its own: a range or a refresh would do nothing there.
  const isTrace = useParams()['*']?.startsWith('trace/') === true && routeId === 'traces';
  return (
    <header className={cx(styles['header'])}>
      <div className={cx(styles['left'])}>
        <PhoneMenu />
        <Breadcrumb routeId={routeId} tenant={tenant} />
        <h1 className={cx(styles['title'])} title={title}>
          {title}
        </h1>
        {routeId === 'board' && uid !== undefined && <BoardStar tenant={tenant} uid={uid} />}
        <Silenced />
      </div>
      <div className={cx(styles['right'])}>
        {!isTrace && (
          <div className={cx(styles['timeGroup'])}>
            <TimeRangePicker />
            <RefreshControl />
          </div>
        )}
        <UserMenu />
      </div>
    </header>
  );
}
