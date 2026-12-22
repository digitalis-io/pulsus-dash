/**
 * Deleting a contact point (#763 §4.7, ALR-063): what uses it is read as the dialog opens and shown
 * before anything can be deleted. One that routes use needs the user's word, and the digest of the
 * lists they saw goes with the request, so a change in between shows the new lists instead.
 */
import { useQuery } from '@tanstack/react-query';
import { useState, type JSX } from 'react';
import {
  ContactConflictError,
  ContactUsedByError,
  isApiError,
  type ContactPoint,
  type ContactPointUsedBy,
} from '../../../api/types';
import { tc } from '../../../alerts/contacts/t';
import { useApi } from '../../../app/providers';
import { Button } from '../../../kit/Button';
import { Checkbox } from '../../../kit/Checkbox';
import { cx } from '../../../kit/cx';
import { ModalDialog } from '../../../kit/Dialog';
import { UsedByList } from '../shared/UsedByList';
import styles from './Contacts.module.css';

/** Why it cannot be deleted from this dialog; null: the user may try again. */
function blockedBy(e: unknown): string | null {
  if (e instanceof ContactConflictError) return tc('contacts.delete.stale');
  if (e instanceof ContactUsedByError) {
    return e.reason === 'org_wide_required' ? tc('contacts.delete.orgWide') : null;
  }
  if (isApiError(e, 'forbidden')) return tc('contacts.editor.forbidden');
  const reason = isApiError(e) ? e.detail.hint?.['reason'] : undefined;
  if (reason === 'contact_point_in_use') return tc('contacts.delete.inUse');
  if (reason === 'contact_point_managed') return tc('contacts.delete.managed');
  return null;
}

export function DeleteContactPoint(p: {
  readonly point: ContactPoint;
  readonly tenant: string;
  readonly search: string;
  readonly onDeleted: () => void;
  readonly onClose: () => void;
}): JSX.Element {
  const api = useApi();
  const { uid, name, etag } = p.point;
  // Its own key: read now, whatever the page has.
  const read = useQuery({
    queryKey: ['contactPointUsedBy', uid, 'delete'],
    queryFn: ({ signal }) => api.contactPointUsedBy(uid, signal),
    retry: false,
    staleTime: 0,
    gcTime: 0,
  });
  /** The newer lists a refused delete came back with. */
  const [changed, setChanged] = useState<ContactPointUsedBy | null>(null);
  const [understood, setUnderstood] = useState(false);
  const [busy, setBusy] = useState(false);
  const [blocked, setBlocked] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const usedBy = changed ?? read.data;
  const used = usedBy !== undefined && usedBy.routes.length > 0;
  const unreadable = changed === null && read.isError;
  const refused = blocked !== null || (usedBy !== undefined && !usedBy.deletable);

  const remove = async (u: ContactPointUsedBy): Promise<void> => {
    setBusy(true);
    setFailed(null);
    try {
      await api.deleteContactPoint(uid, etag, used ? u.digest : undefined);
      p.onDeleted();
    } catch (e) {
      const why = blockedBy(e);
      if (e instanceof ContactUsedByError) {
        setChanged(e.usedBy);
        setUnderstood(false);
      }
      setBlocked(why);
      if (why === null && !(e instanceof ContactUsedByError)) {
        const message = e instanceof Error ? e.message : String(e);
        setFailed(tc('contacts.delete.failed', { message }));
      }
      setBusy(false);
    }
  };

  let body: JSX.Element;
  if (unreadable) {
    body = (
      <p role="alert" className={cx(styles['dialogText'])}>
        {tc('contacts.delete.readFailed')}
      </p>
    );
  } else if (usedBy === undefined) {
    body = (
      <p className={cx(styles['dialogText'])} aria-busy="true">
        {tc('contacts.delete.loading')}
      </p>
    );
  } else {
    body = (
      <>
        {changed !== null && blocked === null && (
          <p role="alert" className={cx(styles['dialogText'], styles['strong'])}>
            {tc('contacts.delete.changed')}
          </p>
        )}
        {(used || !refused) && (
          <p className={cx(styles['dialogText'])}>
            {tc(used ? 'contacts.delete.used' : 'contacts.delete.plain')}
          </p>
        )}
        {used && <UsedByList usedBy={usedBy} limit={100} tenant={p.tenant} search={p.search} />}
        {usedBy.routes.some((r) => r.viaDefault) && (
          <p className={cx(styles['dialogText'])}>{tc('contacts.delete.viaDefault')}</p>
        )}
        {refused && (
          <p role="alert" className={cx(styles['dialogText'], styles['strong'])}>
            {blocked ?? tc(used ? 'contacts.delete.blocked' : 'contacts.delete.earlier')}
          </p>
        )}
        {used && !refused && (
          <Checkbox isSelected={understood} onChange={setUnderstood}>
            {tc('contacts.delete.understand')}
          </Checkbox>
        )}
        {failed !== null && (
          <p role="alert" className={cx(styles['fieldError'])}>
            {failed}
          </p>
        )}
      </>
    );
  }
  return (
    <ModalDialog
      title={tc('contacts.delete.title', { name })}
      icon="trash-2"
      isOpen
      onOpenChange={(open) => {
        if (!open) p.onClose();
      }}
    >
      {body}
      <div className={cx(styles['dialogActions'])}>
        <Button onPress={p.onClose}>
          {tc(refused ? 'contacts.delete.close' : 'contacts.delete.cancel')}
        </Button>
        {unreadable && (
          <Button variant="primary" onPress={() => void read.refetch()}>
            {tc('contacts.list.retry')}
          </Button>
        )}
        {usedBy !== undefined && !unreadable && !refused && (
          <Button
            // The kit's disabled primary has no legible label: it turns primary when it can act.
            variant={busy || (used && !understood) ? 'secondary' : 'primary'}
            isDisabled={busy || (used && !understood)}
            onPress={() => void remove(usedBy)}
          >
            {tc('contacts.delete.confirm')}
          </Button>
        )}
      </div>
    </ModalDialog>
  );
}
