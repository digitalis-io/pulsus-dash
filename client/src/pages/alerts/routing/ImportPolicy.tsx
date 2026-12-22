/**
 * A YAML file in place of the whole policy (#764 §4.7). The server converts it (a dry run), and the
 * result is one more change of the page, with what it adds, removes and changes. What is saved is
 * that result, as it was shown, not the file again.
 */
import type { JSX } from 'react';
import { FileTrigger } from 'react-aria-components';
import { isApiError, type PolicyTree } from '../../../api/types';
import { tc } from '../../../alerts/contacts/t';
import { idsOf, type Change, type PolicyFile } from '../../../alerts/routing/change';
import { mapErrors } from '../../../alerts/routing/errors';
import type { Point } from '../../../alerts/routing/text';
import { tr } from '../../../alerts/routing/t';
import type { Answer } from '../../../alerts/routing/useAnswer';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { StateEncoding } from '../../../theme/stateEncoding';
import base from '../contacts/Contacts.module.css';
import styles from './Routing.module.css';

/** The largest file the server takes. */
const MAX_BYTES = 1024 * 1024;

export function ImportButton(p: {
  readonly isDisabled: boolean;
  /** Null: larger than the server takes. */
  readonly onFile: (name: string, yaml: string | null) => void;
}): JSX.Element {
  return (
    <FileTrigger
      acceptedFileTypes={['.yaml', '.yml', 'application/yaml']}
      onSelect={(files) => {
        const file = files?.[0];
        if (file === undefined) return;
        if (file.size > MAX_BYTES) p.onFile(file.name, null);
        else {
          const r = new FileReader();
          r.onload = () => {
            p.onFile(file.name, r.result as string);
          };
          r.readAsText(file);
        }
      }}
    >
      <Button isDisabled={p.isDisabled}>{tr('import')}</Button>
    </FileTrigger>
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
      className={cx(styles['pending'])}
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
      {refused && (
        <ul className={cx(styles['list'], StateEncoding.failing.className)}>
          {mapErrors(error.fields, []).map((e, i) => (
            <li key={i}>
              {e.where}: {e.text}
            </li>
          ))}
        </ul>
      )}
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
  const root = ({ receiver }: PolicyTree): string => {
    const how = tr(receiver === undefined ? 'root.default' : 'root.chosen');
    const { name, uid } = p.point(receiver ?? null);
    return receiver === undefined && uid === null ? name : `${name}, ${how}`;
  };
  const [was, now] = [root(p.stored), root(tree)];
  const [before, after] = [idsOf(p.stored), idsOf(tree)];
  const kept = (ids: string[], of: string[]): string => ids.filter((x) => of.includes(x)).join();
  // The changed one that is no route is the root, which has a line of its own.
  const changed = diff.routes.changed.filter((id) => after.includes(id));
  const other = changed.length < diff.routes.changed.length;
  return (
    <div className={cx(base['field'])}>
      <p className={cx(base['dialogText'])}>{tr('import.replaces', { name: file.name })}</p>
      <ul className={cx(styles['list'])}>
        <li>{tr('import.routes', count({ ...diff.routes, changed }))}</li>
        {kept(before, after) !== kept(after, before) && <li>{tr('import.order')}</li>}
        {Object.values(diff.inhibitRules).some((x) => x.length > 0) && (
          <li>{tr('import.mutes', count(diff.inhibitRules))}</li>
        )}
        <li>
          {was !== now
            ? tr('import.root', { was, now })
            : tr(other ? 'import.rootOther' : 'import.rootStays', { now })}
        </li>
        {ignored.length > 0 && <li>{tr('import.ignored', { keys: ignored.join(', ') })}</li>}
      </ul>
    </div>
  );
}
