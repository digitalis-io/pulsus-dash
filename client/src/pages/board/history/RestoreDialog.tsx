/**
 * Restoring an earlier version of a board (SRF-023): says what becomes of the board and which alert rules lose their panel,
 * before anything happens. If somebody saves meanwhile, it says so and shows what a restore changes then.
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type JSX, type ReactNode } from 'react';
import {
  isUnanswered,
  type BoardRestorePreview,
  type BoardVersionInfo,
  type RestoredRule,
} from '../../../api/boardHistory';
import { BoardConflictError, isApiError, type SaveResult } from '../../../api/types';
import { useApi } from '../../../app/providers';
import { fieldMessage } from '../../../boards/fieldMessages';
import { invalidateMoved } from '../../../boards/queries';
import { formatDate, formatHourMinute } from '../../../i18n/format';
import { cx } from '../../../kit/cx';
import { LoadFailed } from '../../../kit/LoadFailed';
import { TextField } from '../../../kit/TextField';
import { ChangeDialog, Failure } from '../../../shell/tree/ChangeDialog';
import dialog from '../../../shell/tree/TreeDialogs.module.css';
import { RuleStateMark } from '../../alerts/RuleStateMark';
import { NOTE_MAX } from '../noteMax';
import type { When } from '../../shared/history/changeText';
import { Fact } from '../../shared/history/Parts';
import styles from '../../shared/history/Rows.module.css';
import { tbh } from '../../shared/history/text';
import { restoreSentences } from './restoreText';

/** The live board as it was last read: a restore goes over this one and no other. */
export interface Head {
  readonly version: number;
  readonly etag: string;
}

export interface RestoreDialogProps {
  readonly tenant: string;
  readonly uid: string;
  readonly version: BoardVersionInfo;
  readonly head: Head;
  /** The id of who asks. */
  readonly self: string;
  readonly when: When;
  readonly onClose: () => void;
  /** No answer came: it may be restored. */
  readonly onUnsure: () => void;
  /** `before`: the version that was live. */
  readonly onDone: (r: SaveResult, before: number) => void;
}

/** Why nothing can be restored, or null: it may work another time. */
function whyNot(e: unknown): string | null {
  if (isApiError(e, 'notFound')) return tbh('restore.missing');
  if (isApiError(e, 'forbidden')) return tbh('restore.forbidden');
  if (isApiError(e, 'invalid')) return tbh('restore.invalidBoard');
  if (!isApiError(e, 'conflict')) return null;
  const { reason, why, version } = e.detail.hint ?? {};
  if (reason !== 'version_unreadable') return null;
  const id = why === 'newer' || why === 'invalid' ? why : 'gone';
  return tbh(`restore.${id}`, { n: Number(version) });
}

const count = (n: number, id: 'rules.lost' | 'rules.differ'): string[] =>
  n === 0 ? [] : [n === 1 ? tbh(`${id}.one`) : tbh(id, { n })];

const lostFirst = (a: RestoredRule, b: RestoredRule): number =>
  Number(a.after === 'drifted') - Number(b.after === 'drifted');

function Rules({ items, hidden }: BoardRestorePreview['rules']): JSX.Element | null {
  if (items.length === 0) return hidden ? <Say>{`${tbh('rules.hidden')}.`}</Say> : null;
  const lost = items.filter((r) => r.after === 'unlinked').length;
  const all = [...count(lost, 'rules.lost'), ...count(items.length - lost, 'rules.differ')];
  const what = all.join('. ');
  const text = ({ title: rule, after, reason, panelTitle }: RestoredRule): string =>
    tbh(after === 'drifted' ? 'rule.drifted' : `rule.${reason ?? 'panelRemoved'}`, {
      rule,
      panel: panelTitle === '' ? tbh('untitled') : panelTitle,
    });
  return (
    <>
      <Say>
        <strong>{hidden ? tbh('rules.more', { what }) : `${what}.`}</strong> {tbh('rules.go')}
      </Say>
      <ul className={cx(styles['list'])} aria-label={what}>
        {[...items].sort(lostFirst).map((r) => (
          <li key={`${r.uid} ${r.panel}`} className={cx(styles['fact'])}>
            <RuleStateMark state={r.state} />
            <span className={cx(styles['text'])}>{text(r)}</span>
          </li>
        ))}
      </ul>
    </>
  );
}

const Say = (p: { readonly children: ReactNode }) => (
  <p className={cx(dialog['body'])}>{p.children}</p>
);

export function RestoreDialog(p: RestoreDialogProps) {
  const { tenant, uid, version: v, when } = p;
  const api = useApi();
  const queryClient = useQueryClient();
  const [head, setHead] = useState(p.head);
  /** Who saved since the dialog opened. */
  const [clash, setClash] = useState<string | null>(null);
  /** It was refused as others would see it: what the dialog said is not what a restore does now. */
  const [isOther, setOther] = useState(false);
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const preview = useQuery({
    queryKey: ['boardRestore', tenant, uid, v.version, head.etag],
    queryFn: async ({ signal }) =>
      (await api.boardHistory()).previewRestore(uid, v.version, signal),
    staleTime: Infinity,
    gcTime: 0,
  });
  // What was read before is not what a restore would change now, if that can't be read.
  const data = preview.isError ? undefined : preview.data;
  const impossible = preview.isError ? whyNot(preview.error) : null;

  const send = async (): Promise<void> => {
    if (data === undefined) return;
    setError('');
    const message = note.trim();
    try {
      const history = await api.boardHistory();
      const r = await history.restore(uid, v.version, head.etag, {
        ...(message === '' ? {} : { message }),
        // The dialog has said so.
        ...(data.private ? { showPrivate: true } : {}),
      });
      queryClient.setQueryData(['board', tenant, uid], r.board);
      // Links of alert rules may have changed too.
      void invalidateMoved(queryClient, true);
      p.onDone(r, head.version);
    } catch (e) {
      if (e instanceof BoardConflictError) {
        const { version, etag, updatedBy } = e.current;
        setClash(tbh('restore.clash', { who: updatedBy, n: version }));
        setHead({ version, etag });
      } else if (isApiError(e, 'conflict') && e.detail.hint?.['reason'] === 'private') {
        // The board came to Shared meanwhile: now the preview says who will see it.
        setOther(true);
        void preview.refetch();
      } else if (isApiError(e, 'invalid') && e.fields[0] !== undefined)
        setError(tbh('restore.refused', { why: fieldMessage(e.fields[0].messageKey) }));
      else if (isUnanswered(e)) {
        setError(tbh('restore.unsure'));
        p.onUnsure();
      } else setError(whyNot(e) ?? tbh('restore.failed'));
      throw e;
    }
  };

  const at = Date.parse(v.createdAt);
  const isMine = v.author.id !== undefined && v.author.id === p.self;
  const facts = data === undefined ? [] : restoreSentences(data.changes.items, when);
  const body = data !== undefined && !data.same && (
    <>
      <Say>
        {tbh('restore.body', {
          who: isMine ? tbh('restore.you') : v.author.name,
          day: formatDate(at, when.timeZone),
          time: formatHourMinute(at, when.timeZone),
        })}
      </Say>
      <ul className={cx(styles['list'])} aria-label={tbh('restore.changes')}>
        {facts.map((s, i) => (
          <li key={i}>
            <Fact s={s} />
          </li>
        ))}
        {data.changes.more > 0 && (
          <li className={cx(styles['rest'])}>{tbh('more', { n: data.changes.more })}</li>
        )}
      </ul>
      <Rules {...data.rules} />
    </>
  );
  const isShown = data?.private === true && !data.same;
  const asks = [
    ...(clash === null ? [] : [clash]),
    ...(isShown ? [tbh('restore.private')] : []),
    // It is as private as before, and yet was refused.
    ...(isOther && data !== undefined && !isShown ? [tbh('restore.other')] : []),
  ];
  const primary = isShown
    ? tbh('restore.show')
    : clash !== null
      ? tbh('restore.over', { n: head.version })
      : tbh('restore.go');
  return (
    <ChangeDialog
      title={tbh('restore.title', { n: v.version })}
      icon="history"
      primary={primary}
      question={asks.length === 0 ? null : asks.join(' ')}
      disabled={data === undefined || data.same || preview.isFetching}
      isLoading={preview.isFetching}
      send={send}
      {...(body === false ? {} : { body: { label: tbh('restore.what'), content: body } })}
      onSent={p.onClose}
      onClose={p.onClose}
    >
      {data === undefined ? (
        impossible !== null ? (
          <Failure text={impossible} />
        ) : preview.isError ? (
          <LoadFailed
            load={{
              busy: preview.isFetching,
              again: preview.errorUpdateCount > 1,
              retry: () => void preview.refetch(),
            }}
          >
            {tbh('restore.unread')}
          </LoadFailed>
        ) : (
          <p className={cx(dialog['line'])} role="status">
            {tbh('restore.loading')}
          </p>
        )
      ) : data.same ? (
        <Say>{tbh('restore.same', { n: v.version })}</Say>
      ) : (
        <TextField
          label={tbh('restore.why')}
          value={note}
          onChange={setNote}
          maxLength={NOTE_MAX}
          autoComplete="off"
        />
      )}
      <Failure text={error} />
    </ChangeDialog>
  );
}
