/** What an import made of a board, from the board's menu (#888 part B): the report that the server keeps with it. */
import { useQuery } from '@tanstack/react-query';
import type { JSX } from 'react';
import type { BoardRef } from '../../api/types';
import { useApi } from '../../app/providers';
import { useBoardImport } from '../../boards/useBoardImport';
import { formatDate, formatTime } from '../../i18n/format';
import { Button } from '../../kit/Button';
import { cx } from '../../kit/cx';
import { ModalDialog } from '../../kit/Dialog';
import { useTimeZone } from '../../state/timeZone';
import styles from './ImportDialog.module.css';
import { ImportReport } from './ImportReport';
import { ti } from './text';

export interface BoardReportDialogProps {
  readonly tenant: string;
  readonly board: BoardRef;
  readonly onClose: () => void;
}

export function BoardReportDialog({ tenant, board, onClose }: BoardReportDialogProps): JSX.Element {
  const api = useApi();
  const zone = useTimeZone();
  const record = useBoardImport(board.uid);
  const head = useQuery({
    queryKey: ['board', tenant, board.uid],
    queryFn: ({ signal }) => api.getBoard(tenant, board.uid, signal),
  });
  const at = Date.parse(record.data?.created_at ?? '');
  return (
    <ModalDialog
      title={ti('reportTitle')}
      icon="import"
      size="editor"
      isOpen
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <section
        // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- it scrolls
        tabIndex={0}
        aria-label={board.title}
        className={cx(styles['detail'])}
      >
        <h3 className={cx(styles['name'])}>{board.title}</h3>
        {record.data != null && head.data !== undefined ? (
          <>
            <p className={cx(styles['origin'])}>
              {ti('reportOf', {
                file: record.data.name,
                when: `${formatDate(at, zone)}, ${formatTime(at, zone)}`,
              })}{' '}
              {head.data.version !== record.data.version && ti('reportOld')}
            </p>
            <ImportReport report={record.data.report} spec={head.data.spec} />
          </>
        ) : (
          <p role="status" className={cx(styles['origin'])}>
            {ti(
              record.isError || head.isError || record.data === null
                ? 'reportFailed'
                : 'reportLoading',
            )}
          </p>
        )}
      </section>
      <div className={cx(styles['foot'])}>
        <div className={cx(styles['actions'], styles['atEnd'])}>
          <Button slot="close">{ti('close')}</Button>
        </div>
      </div>
    </ModalDialog>
  );
}
