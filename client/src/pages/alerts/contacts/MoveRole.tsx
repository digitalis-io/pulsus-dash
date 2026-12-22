/**
 * Taking a role from the contact point that has it (#764 §4.8). The dialog says what that changes,
 * from the policy stored, and names whom it takes the role from: when someone else has it by then,
 * nothing is moved and the user decides again. A lost answer is looked up in the contact point.
 */
import { useQuery } from '@tanstack/react-query';
import { useState, type JSX } from 'react';
import { Link, type To } from 'react-router';
import {
  isApiError,
  type ContactPoint,
  type ContactPointRole,
  type ContactPointSummary,
} from '../../../api/types';
import type { Role } from '../../../alerts/contacts/draft';
import { mapErrors } from '../../../alerts/contacts/errors';
import { tc } from '../../../alerts/contacts/t';
import { useApi } from '../../../app/providers';
import { t } from '../../../i18n/t';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { ModalDialog } from '../../../kit/Dialog';
import styles from './Contacts.module.css';
import { PROVISIONED } from './SideCards';

const NAME = {
  isDefault: 'default',
  isFallback: 'fallback',
  isHeartbeat: 'heartbeat',
} as const satisfies Record<Role, ContactPointRole>;

type Holder = Pick<ContactPointSummary, 'uid' | 'name'>;

export function MoveRole(p: {
  readonly role: Role;
  /** The contact point as stored. */
  readonly point: ContactPoint;
  readonly holder: Holder;
  readonly items: readonly ContactPointSummary[];
  /** The Routing page. */
  readonly routing: To;
  readonly onMoved: (now: ContactPoint, from: string) => void;
  readonly onClose: () => void;
}): JSX.Element {
  const api = useApi();
  const { role, point } = p;
  const { uid, name } = point;
  /** Whom it is taken from: as shown when the dialog opened, or named by a refusal since. */
  const [from, setFrom] = useState<Holder | null>(p.holder);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const holder = from?.uid ?? '';
  // Read for this dialog, whatever the page has.
  const fresh = { retry: false, gcTime: 0, refetchOnWindowFocus: 'always' as const };
  const isDefault = role === 'isDefault' && from !== null;
  const changes = useQuery({
    ...fresh,
    queryKey: ['moveDefault', holder],
    queryFn: async ({ signal }) => {
      const [{ policy, version, routedVersion }, { routes }] = await Promise.all([
        api.getPolicy(signal),
        api.contactPointUsedBy(holder, signal),
      ]);
      const names = routes
        .filter((r) => r.viaDefault && r.path.length > 1 && r.versions.includes(String(version)))
        .map((r) => (r.name === '' ? tc('contacts.usedBy.unnamed') : r.name));
      // What alerts follow now may be an older version.
      const still =
        routedVersion < version &&
        routes.some((r) => r.viaDefault && r.versions.includes(String(routedVersion)));
      return {
        root: policy.receiver,
        routes: names.join(', '),
        after: still
          ? tc('contacts.move.still', { old: routedVersion, n: version })
          : tc('contacts.move.noAlerts'),
      };
    },
    enabled: isDefault,
  });

  const move = async (h: Holder): Promise<void> => {
    setBusy(true);
    setMessage('');
    try {
      p.onMoved((await api.moveRole(uid, NAME[role], h.uid)).contactPoint, h.name);
      return;
    } catch (e) {
      const hint = isApiError(e) ? e.detail.hint : undefined;
      if (isApiError(e, 'network')) {
        const now = await api.getContactPoint(uid).catch(() => null);
        if (now?.[role] === true) {
          p.onMoved(now, h.name);
          return;
        }
        setMessage(tc('contacts.move.lost'));
      } else if (hint?.['reason'] === 'holder_changed') {
        const now = hint['holder'] as Holder | null;
        // The deployment's own keeps its role: moving it could only be refused.
        const held = now && (await api.getContactPoint(now.uid).catch(() => null));
        const managed = held?.managedBy?.startsWith(PROVISIONED) === true;
        setFrom(managed ? null : now);
        setMessage(
          now === null
            ? tc('contacts.move.nobody')
            : tc(managed ? 'contacts.move.managed' : 'contacts.move.changed', { name: now.name }),
        );
      } else {
        const [refusal] = isApiError(e) ? mapErrors(e.fields, []) : [];
        setMessage(
          refusal?.text ??
            (hint?.['reason'] === 'contact_point_managed'
              ? tc('contacts.delete.managed')
              : isApiError(e, 'forbidden')
                ? tc('contacts.editor.forbidden')
                : isApiError(e, 'notFound')
                  ? tc('contacts.editor.notFound')
                  : tc('contacts.editor.failed', { message: (e as Error).message })),
        );
      }
    }
    setBusy(false);
  };

  const { data } = changes;
  const line = (text: string, more?: JSX.Element): JSX.Element => (
    <p className={cx(styles['dialogText'])}>
      {text} {more}
    </p>
  );
  return (
    <ModalDialog
      title={`${tc('contacts.move.label', { role: tc(`contacts.role.${role}`) })}?`}
      icon="send"
      isOpen
      onCloseRequest={() => !busy}
      onOpenChange={(open) => {
        if (!open) p.onClose();
      }}
    >
      {from !== null &&
        role !== 'isDefault' &&
        line(tc(`contacts.move.${role}`, { from: from.name }))}
      {isDefault && data === undefined && !changes.isError && line(t('app.loading'))}
      {isDefault &&
        changes.isError &&
        line(
          tc('contacts.move.unknown'),
          <Button className={cx(styles['quiet'])} onPress={() => void changes.refetch()}>
            {tc('contacts.list.retry')}
          </Button>,
        )}
      {isDefault &&
        data !== undefined &&
        (data.root === undefined
          ? line(
              `${tc('contacts.move.isDefault', { name, from: from.name })} ${
                data.routes === '' ? '' : tc('contacts.move.routes', { routes: data.routes })
              }`,
            )
          : line(
              `${tc('contacts.move.chosen', {
                name: p.items.find((x) => x.uid === data.root)?.name ?? data.root,
              })} ${data.after}`,
              <Link to={p.routing} className={cx(styles['link'])}>
                {tc('contacts.move.routing')}
              </Link>,
            ))}
      {from !== null && point.integrations.every((i) => i.disabled) && (
        <p className={cx(styles['dialogText'], styles['strong'])}>
          {tc('contacts.move.cannotSend', { name })}
        </p>
      )}
      <p role="alert" className={cx(styles['dialogText'], styles['strong'])}>
        {message}
      </p>
      <div className={cx(styles['dialogActions'])}>
        <Button isDisabled={busy} onPress={p.onClose}>
          {tc(from === null ? 'contacts.delete.close' : 'contacts.delete.cancel')}
        </Button>
        {from !== null && (
          <Button variant="primary" isDisabled={busy} onPress={() => void move(from)}>
            {tc('contacts.move')}
          </Button>
        )}
      </div>
    </ModalDialog>
  );
}
