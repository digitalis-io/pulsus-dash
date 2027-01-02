/**
 * A YAML file in place of the whole policy (#764 §4.7). The server converts it (a dry run), and the
 * result is one more change of the page, with what it adds, removes and changes. What is saved is
 * that result, as it was shown, not the file again.
 */
import type { JSX } from 'react';
import { FileTrigger } from 'react-aria-components';
import { isApiError, type PolicyTree } from '../../../api/types';
import { tc } from '../../../alerts/contacts/t';
import { idsOf, sameTree, type Change, type PolicyFile } from '../../../alerts/routing/change';
import type { ContactError } from '../../../alerts/contacts/errors';
import { mapErrors } from '../../../alerts/routing/errors';
import type { Point } from '../../../alerts/routing/text';
import { tr } from '../../../alerts/routing/t';
import type { Answer } from '../../../alerts/routing/useAnswer';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { Icon } from '../../../kit/Icon';
import { panelCard } from '../../../kit/panelCard';
import { StateEncoding } from '../../../theme/stateEncoding';
import base from '../contacts/Contacts.module.css';
import styles from './Routing.module.css';

/** The largest file the server takes. */
const MAX_BYTES = 1024 * 1024;

export function ImportButton(p: {
  readonly isDisabled: boolean;
  readonly onFile: (name: string, yaml: string) => void;
  /** Why a file cannot be taken. */
  readonly onRefused: (why: string) => void;
}): JSX.Element {
  return (
    <FileTrigger
      acceptedFileTypes={['.yaml', '.yml', 'application/yaml']}
      onSelect={(files) => {
        const file = files?.[0];
        if (file === undefined) return;
        const { name } = file;
        if (file.size > MAX_BYTES) p.onRefused(tr('import.big', { name }));
        else {
          const r = new FileReader();
          r.onload = () => {
            p.onFile(name, r.result as string);
          };
          r.onerror = () => {
            p.onRefused(tr('import.unread', { name }));
          };
          r.readAsText(file);
        }
      }}
    >
      <Button variant="ghost" isDisabled={p.isDisabled}>
        <Icon name="import" />
        {tr('import')}
      </Button>
    </FileTrigger>
  );
}

/** The place of no route: each error of a file says where it is. */
export const NOWHERE: readonly number[] = [-1];

export function Refusals({ errors }: { readonly errors: readonly ContactError[] }): JSX.Element {
  return (
    <ul className={cx(styles['list'], StateEncoding.failing.className)}>
      {errors.map((e, i) => (
        <li key={i}>{`${e.where}: ${e.text}`}</li>
      ))}
    </ul>
  );
}

/** The file while the server reads it, or why it cannot be imported. */
export function ImportFile(p: {
  readonly file: PolicyFile;
  readonly answer: Pick<Answer<unknown>, 'error' | 'retry'>;
  readonly onClose: () => void;
}): JSX.Element {
  const { error, retry } = p.answer;
  const { name } = p.file;
  const refused = isApiError(error, 'invalid');
  return (
    <div
      role="group"
      tabIndex={-1}
      aria-label={name}
      aria-busy={error === null}
      className={cx(panelCard, styles['pending'])}
      data-panel="import"
    >
      <p className={cx(base['line'])} role="status">
        {tr(refused ? 'import.refused' : error === null ? 'import.reading' : 'unchecked', { name })}
        {error !== null && !refused && (
          <Button className={cx(base['quiet'])} onPress={retry}>
            {tc('contacts.list.retry')}
          </Button>
        )}
      </p>
      {refused && <Refusals errors={mapErrors(error.fields, NOWHERE)} />}
      <div className={cx(base['dialogActions'])}>
        <Button onPress={p.onClose}>{tc('contacts.delete.close')}</Button>
      </div>
    </div>
  );
}

/** What an import changes, before the rules it moves. */
export function ImportChanges(p: {
  readonly change: Extract<Change, { kind: 'import' }>;
  /** The policy stored. */
  readonly stored: PolicyTree;
  readonly point: (uid: string | null) => Point;
}): JSX.Element {
  const { file, tree, diff, ignored } = p.change;
  const count = (d: { added: string[]; removed: string[]; changed: string[] }) => ({
    added: d.added.length,
    removed: d.removed.length,
    changed: d.changed.length,
  });
  const { stored } = p;
  const ids = [stored, tree].map((r) => p.point(r.receiver ?? null));
  // Names are not unique: two contact points of one name go by their uids too.
  const twins = ids[0]?.name === ids[1]?.name && ids[0]?.uid !== ids[1]?.uid;
  const [was, now] = [stored, tree].map(({ receiver }, i) => {
    const { name = '', uid = null } = ids[i] ?? {};
    const who = twins && uid !== null ? `${name} (${uid})` : name;
    if (receiver === undefined && uid === null) return who;
    return `${who}, ${tr(receiver === undefined ? 'root.default' : 'root.chosen')}`;
  });
  const how = (r: PolicyTree) => ({
    ...r,
    routes: [],
    inhibitRules: [],
    receiver: '',
    ownerOfOrigin: false,
  });
  const [before, after] = [idsOf(stored), idsOf(tree)];
  /** Those that stay have another order. */
  const isMoved = (a: string[], b: string[]): boolean =>
    a.filter((x) => b.includes(x)).join() !== b.filter((x) => a.includes(x)).join();
  const mutesOf = ({ inhibitRules = [] }: PolicyTree): string[] =>
    inhibitRules.map((r) => r.id ?? '');
  // The root, which is no route here, has a line of its own.
  const changed = diff.routes.changed.filter((id) => after.includes(id));
  return (
    <div className={cx(base['field'])}>
      <p className={cx(base['dialogText'])}>{tr('import.replaces', { name: file.name })}</p>
      <ul className={cx(styles['list'])}>
        <li>{tr('import.routes', count({ ...diff.routes, changed }))}</li>
        {isMoved(before, after) && <li>{tr('import.order')}</li>}
        {Object.values(diff.inhibitRules).some((x) => x.length > 0) && (
          <li>{tr('import.mutes', count(diff.inhibitRules))}</li>
        )}
        {isMoved(mutesOf(stored), mutesOf(tree)) && <li>{tr('import.mutesOrder')}</li>}
        <li>
          {stored.receiver === tree.receiver
            ? tr('import.rootStays', { now: now ?? '' })
            : tr('import.root', { was: was ?? '', now: now ?? '' })}{' '}
          {!sameTree(how(stored), how(tree)) && tr('import.rootOther')}{' '}
          {(stored.ownerOfOrigin === true) !== (tree.ownerOfOrigin === true) &&
            tr('import.rootOwner')}
        </li>
        {ignored.length > 0 && <li>{tr('import.ignored', { keys: ignored.join(', ') })}</li>}
      </ul>
    </div>
  );
}
