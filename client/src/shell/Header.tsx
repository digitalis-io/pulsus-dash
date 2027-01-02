/**
 * The page header (D9, IA-016, VL-017): breadcrumb, title and star toggle on the left (the title
 * truncates first) or what the page puts in its place; time range picker, refresh control and user menu on the right. On a phone the
 * menu's button comes first.
 */
import { useQuery } from '@tanstack/react-query';
import { useState, useSyncExternalStore } from 'react';
import { useParams } from 'react-router';
import { chunkLoader } from '../app/chunkLoader';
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
import { useQuiet } from './useQuiet';
import { useShellRoute } from './useShellRoute';
import styles from './Header.module.css';
import { t } from '../i18n/start';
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

/** The board's folders and the button to move or copy it: loaded once the board has its data. */
export const boardPlaceLoader = chunkLoader(() => import('./tree/BoardPlace'));
const loadPlace = (): void => {
  boardPlaceLoader.load().catch(() => undefined);
};

function Silenced() {
  const chunk = useChunk(silenceMarkLoader);
  if (chunk.kind === 'ready') return <chunk.value />;
  if (chunk.kind === 'loading') return null;
  // A page mustn't look as if nothing were silenced.
  return <Button onPress={chunk.retry}>{t('silences.unknown')}</Button>;
}

export function Header() {
  const { title, setPlace } = usePageTitleValue();
  const { routeId, tenant, uid } = useShellRoute();
  const place = useSyncExternalStore(boardPlaceLoader.subscribe, boardPlaceLoader.loaded);
  const inHistory = routeId === 'boardHistory';
  const board = routeId === 'board' || inHistory ? uid : undefined;
  // The history has no panels to wait for.
  const waitsFor = inHistory ? null : (board ?? null);
  useQuiet(board !== undefined && place === null, tenant, waitsFor, loadPlace);
  const [left, setLeft] = useState<HTMLElement | null>(null);
  // One trace has a time of its own: a range or a refresh would do nothing there.
  const isTrace = useParams()['*']?.startsWith('trace/') === true && routeId === 'traces';
  return (
    <header className={cx(styles['header'])}>
      <div className={cx(styles['line'])}>
        <div ref={setLeft} className={cx(styles['left'])}>
          <PhoneMenu />
          <Breadcrumb
            routeId={routeId}
            tenant={tenant}
            folders={
              place &&
              board !== undefined && (
                <place.FolderCrumbs tenant={tenant} uid={board} bar={left} below={inHistory} />
              )
            }
          />
          <h1 className={cx(styles['title'])} title={title}>
            {title}
          </h1>
          <div ref={setPlace} className={cx(styles['place'])} />
          {board !== undefined && !inHistory && <BoardStar tenant={tenant} uid={board} />}
          {place && board !== undefined && !inHistory && (
            <place.FolderButton key={board} tenant={tenant} uid={board} />
          )}
        </div>
        {/* Beside the name's part, whose width says how much of the way there fits. */}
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
