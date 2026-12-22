/**
 * Someone else saved this contact point (#763 §4.4): what they changed, and whose version stays.
 * Saving mine keeps what the form does not own (message templates, unknown settings) from theirs.
 */
import type { JSX } from 'react';
import type { ContactPoint } from '../../../api/types';
import { changesOf, removedBy, type ContactDraft } from '../../../alerts/contacts/draft';
import { tc } from '../../../alerts/contacts/t';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { ModalDialog } from '../../../kit/Dialog';
import styles from './Contacts.module.css';

export function ConflictDialog(p: {
  readonly draft: ContactDraft;
  readonly current: ContactPoint;
  readonly busy: boolean;
  readonly onLoad: () => void;
  readonly onSaveMine: () => void;
  readonly onClose: () => void;
}): JSX.Element {
  const { base } = p.draft;
  const changes = base === null ? [] : changesOf(base, p.current);
  const removes = removedBy(p.draft, p.current);
  return (
    <ModalDialog
      title={tc('contacts.conflict.title')}
      icon="git-branch"
      isOpen
      onOpenChange={(open) => {
        if (!open) p.onClose();
      }}
    >
      <p className={cx(styles['dialogText'])}>
        {tc(base === null ? 'contacts.conflict.landed' : 'contacts.conflict.body', {
          n: p.current.version,
        })}
      </p>
      {base !== null && (
        <ul className={cx(styles['changes'])}>
          {(changes.length === 0 ? [tc('contacts.conflict.nothing')] : changes).map((c) => (
            <li key={c}>{c}</li>
          ))}
        </ul>
      )}
      {removes.length > 0 && (
        <p className={cx(styles['dialogText'], styles['strong'])}>
          {tc('contacts.conflict.removes', { names: removes.join(', ') })}
        </p>
      )}
      <div className={cx(styles['dialogActions'])}>
        <Button variant="ghost" onPress={p.onClose}>
          {tc('contacts.conflict.keepEditing')}
        </Button>
        <Button isDisabled={p.busy} onPress={p.onLoad}>
          {tc('contacts.conflict.load')}
        </Button>
        <Button variant="primary" isDisabled={p.busy} onPress={p.onSaveMine}>
          {tc('contacts.conflict.mine', { n: p.current.version + 1 })}
        </Button>
      </div>
    </ModalDialog>
  );
}
