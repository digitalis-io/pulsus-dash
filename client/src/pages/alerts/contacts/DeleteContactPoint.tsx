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
import { incidentNames } from '../../../alerts/contacts/kinds';
import { tc } from '../../../alerts/contacts/t';
import { useApi } from '../../../app/providers';
import { Button } from '../../../kit/Button';
import { Checkbox } from '../../../kit/Checkbox';
import { cx } from '../../../kit/cx';
import { ModalDialog } from '../../../kit/Dialog';
import { UsedByList } from '../shared/UsedByList';
import styles from './Contacts.module.css';

/** What names a contact point: policy versions and open notifications. */
interface Refs {
  readonly versions: readonly number[];
  readonly groups: number;
}

/** What holds it back stays while nothing sends (#771). */
const isOff = (e: unknown): boolean => isApiError(e) && e.detail.hint?.['sendingOff'] === true;

/**
 * What must end before it can be deleted, given the version saved last (`head`; undefined: it could
 * not be read): `current`, a route of that version; alerts that still follow an earlier one; open
 * notifications (`groups`; undefined: how many of them name it is not known). `off`: sending is off, so
 * the last two wait until it is turned on.
 */
function waitsFor(
  versions: readonly number[],
  groups: number | undefined,
  head: number | undefined,
  current: string,
  off: boolean,
): string {
  const old = Math.max(...versions);
  const lines = [
    ...(versions.length === 0
      ? []
      : head === undefined
        ? [tc('contacts.delete.unknown')]
        : [
            old < head
              ? tc(off ? 'contacts.delete.oldVersionOff' : 'contacts.delete.oldVersion', {
                  old,
                  n: head,
                })
              : current,
          ]),
    ...(groups === undefined && versions.length > 0 ? [tc('contacts.delete.maybeGroups')] : []),
    ...(groups === 1 ? [tc('contacts.delete.group')] : []),
    ...(groups !== undefined && groups > 1 ? [tc('contacts.delete.groups', { n: groups })] : []),
    ...(off && groups !== undefined && groups > 0 ? [tc('contacts.delete.groupsOff')] : []),
  ];
  if (lines.length > 0) return lines.join(' ');
  return tc(
    head === undefined || groups === undefined
      ? 'contacts.delete.unknown'
      : 'contacts.delete.earlier',
  );
}

/** Why it cannot be deleted from this dialog; null: the user may try again. */
function blockedBy(e: unknown, head: number | undefined): string | null {
  if (e instanceof ContactConflictError) return tc('contacts.delete.stale');
  if (e instanceof ContactUsedByError) {
    return e.reason === 'org_wide_required' ? tc('contacts.delete.orgWide') : null;
  }
  if (isApiError(e, 'forbidden')) return tc('contacts.editor.forbidden');
  const reason = isApiError(e) ? e.detail.hint?.['reason'] : undefined;
  if (reason === 'contact_point_in_use') {
    const refs = isApiError(e) ? (e.detail.hint?.['refs'] as Refs | undefined) : undefined;
    const text = tc('contacts.delete.inUse');
    return refs === undefined ? text : waitsFor(refs.versions, refs.groups, head, text, isOff(e));
  }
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
    queryFn: ({ signal }) => api.contactPointUsedBy(uid, signal, 'delete'),
    retry: false,
    staleTime: 0,
    gcTime: 0,
  });
  // Its version tells a route in use from one that alerts only still follow.
  const policy = useQuery({
    queryKey: ['policyVersion', uid],
    queryFn: ({ signal }) => api.getPolicy(signal),
    retry: false,
    staleTime: 0,
    gcTime: 0,
  });
  const head = policy.data?.version;
  /** The newer lists a refused delete came back with. */
  const [changed, setChanged] = useState<ContactPointUsedBy | null>(null);
  const [understood, setUnderstood] = useState(false);
  const [busy, setBusy] = useState(false);
  const [blocked, setBlocked] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  /** Whose incidents and alerts stay open without this contact point. */
  const left = incidentNames(p.point.integrations);
  const usedBy = changed ?? read.data;
  const used = usedBy !== undefined && usedBy.routes.length > 0;
  const unreadable = changed === null && read.isError;
  const refused = blocked !== null || (usedBy !== undefined && !usedBy.deletable);

  /** The delete's answer was lost: whether it landed is read from the contact point itself. */
  const lookAgain = async (): Promise<void> => {
    try {
      await api.getContactPoint(uid);
      setFailed(tc('contacts.delete.still'));
    } catch (e) {
      if (isApiError(e, 'notFound')) {
        p.onDeleted();
        return;
      }
      setFailed(tc('contacts.delete.lost'));
    }
    setBusy(false);
  };

  const remove = async (u: ContactPointUsedBy): Promise<void> => {
    setBusy(true);
    setFailed(null);
    try {
      await api.deleteContactPoint(uid, etag, used ? u.digest : undefined);
      p.onDeleted();
    } catch (e) {
      if (isApiError(e, 'network')) {
        await lookAgain();
        return;
      }
      // Gone already, by an earlier delete whose answer was lost or by someone else.
      if (isApiError(e, 'notFound')) {
        p.onDeleted();
        return;
      }
      const why = blockedBy(e, head);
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

  // For the default contact point the count holds those sent by its role too, which hold nothing back.
  const byRole = p.point.isDefault || usedBy?.routes.some((r) => r.viaDefault) === true;
  const groups = byRole && usedBy?.groups !== 0 ? undefined : usedBy?.groups;
  // Only a route that names it holds it back, not one that goes by the default.
  const naming = usedBy?.routes.filter((r) => r.explicit).flatMap((r) => r.versions.map(Number));
  let body: JSX.Element;
  if (unreadable) {
    body = (
      <p role="alert" className={cx(styles['dialogText'])}>
        {tc('contacts.delete.readFailed')}
      </p>
    );
  } else if (usedBy === undefined || (refused && blocked === null && policy.isPending)) {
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
        {(['isFallback', 'isHeartbeat'] as const)
          .filter((r) => p.point[r])
          .map((r) => (
            <p key={r} className={cx(styles['dialogText'])}>
              {tc(`contacts.delete.${r}`)}
            </p>
          ))}
        {usedBy.routes.some((r) => r.viaDefault) && (
          <p className={cx(styles['dialogText'])}>{tc('contacts.delete.viaDefault')}</p>
        )}
        {!refused && left !== '' && (
          <p className={cx(styles['dialogText'])}>
            {tc('contacts.incidents.left', { name: left })}
          </p>
        )}
        {refused && (
          <p role="alert" className={cx(styles['dialogText'], styles['strong'])}>
            {blocked ??
              waitsFor(
                naming ?? [],
                groups,
                head,
                tc('contacts.delete.blocked'),
                usedBy.sendingOff === true,
              )}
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
      onCloseRequest={() => !busy}
      onOpenChange={(open) => {
        if (!open) p.onClose();
      }}
    >
      {body}
      <div className={cx(styles['dialogActions'])}>
        <Button isDisabled={busy} onPress={p.onClose}>
          {tc(refused ? 'contacts.delete.close' : 'contacts.delete.cancel')}
        </Button>
        {unreadable && (
          <Button variant="primary" onPress={() => void read.refetch()}>
            {tc('contacts.list.retry')}
          </Button>
        )}
        {usedBy !== undefined && !unreadable && !refused && (
          <Button
            variant="primary"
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
