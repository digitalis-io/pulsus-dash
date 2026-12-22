/** Someone else saved, and the change made here no longer fits (#764 §4.4). Nothing was written. */
import type { JSX } from 'react';
import type { NotificationPolicy, PolicyRoute } from '../../../api/types';
import type { Change } from '../../../alerts/routing/change';
import { membersOf, TIMINGS } from '../../../alerts/routing/form';
import { matchersText, onePer, whoOf, type Point } from '../../../alerts/routing/text';
import { tr } from '../../../alerts/routing/t';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { ModalDialog } from '../../../kit/Dialog';
import base from '../contacts/Contacts.module.css';
import styles from './Routing.module.css';

export interface Conflict {
  readonly why: 'gone' | 'changed';
  readonly theirs: PolicyRoute | null;
  readonly current: NotificationPolicy;
}

export function ConflictDialog(p: {
  readonly change: Exclude<Change, { kind: 'import' }>;
  readonly conflict: Conflict;
  readonly point: (uid: string | null) => Point;
  /** Drops the change. */
  readonly onDrop: () => void;
  /** Goes on with the change, now made on the version stored. */
  readonly onKeep: () => void;
}): JSX.Element {
  const { change: c } = p;
  const { why, theirs, current } = p.conflict;
  const gone = why === 'gone';
  const only = gone || c.kind === 'move';
  const box = (title: 'theirs' | 'yours', r: PolicyRoute): JSX.Element => (
    <section className={cx(styles['impact'])}>
      <h3 className={cx(base['sideTitle'])}>{tr(`conflict.${title}`)}</h3>
      <ul className={cx(styles['list'])}>
        {r.name && <li>{r.name}</li>}
        {r.matchers !== undefined && <li>{matchersText(r.matchers)}</li>}
        {r.receiver !== undefined && <li>→ {p.point(r.receiver).name}</li>}
        {r.groupBy !== undefined && <li>{onePer(r.groupBy)}</li>}
        {TIMINGS.map((k) => r[k] && <li key={k}>{`${tr(`form.${k}`)} ${r[k]}`}</li>)}
        {r.continue === true && <li>{tr('continues')}</li>}
        {r.routes?.map((x, i) => (
          <li key={i}>↳ {matchersText(x.matchers)}</li>
        ))}
      </ul>
    </section>
  );
  return (
    <ModalDialog
      title={tr('conflict', { name: whoOf(current), n: current.version })}
      icon="git-branch"
      isOpen
      isDismissable={false}
      onOpenChange={() => undefined}
    >
      <p className={cx(base['dialogText'])}>{tr(`conflict.${gone ? 'gone' : c.kind}`)}</p>
      {theirs !== null && c.kind !== 'move' && box('theirs', theirs)}
      {'form' in c && box('yours', membersOf(c.form, c.kind === 'edit' && c.route === null))}
      <div className={cx(base['dialogActions'])}>
        <Button variant={only ? 'primary' : 'secondary'} onPress={p.onDrop}>
          {tr(
            `conflict.${gone ? 'discard' : only ? 'ok' : c.kind === 'delete' ? 'keepRoute' : 'useTheirs'}`,
          )}
        </Button>
        {!only && (
          <Button variant="primary" onPress={p.onKeep}>
            {tr(`conflict.${c.kind === 'delete' ? 'deleteAnyway' : 'keepMine'}`)}
          </Button>
        )}
      </div>
    </ModalDialog>
  );
}
