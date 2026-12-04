/**
 * The rule editor's recovery screens (#528 §4.1, §4.3): the conflict dialog of a stale save (load
 * theirs, or save mine on their version), the outcome-unknown notice of a create whose answer was
 * lost (check the Rules list by title, or create anyway; never retried by itself) and the delete
 * confirmation.
 */
import { useState, type JSX } from 'react';
import { Link } from 'react-router';
import type { AlertRule, AlertRuleSummary } from '../../api/types';
import { useApi } from '../../app/providers';
import { ta } from '../../alerts/t';
import { Button } from '../../kit/Button';
import { cx } from '../../kit/cx';
import { ModalDialog } from '../../kit/Dialog';
import styles from './Alerts.module.css';

export function ConflictDialog(p: {
  readonly current: AlertRule;
  readonly busy: boolean;
  readonly onLoad: () => void;
  readonly onSaveMine: () => void;
  readonly onClose: () => void;
}): JSX.Element {
  return (
    <ModalDialog
      title={ta('alerts.conflict.title')}
      icon="info"
      isOpen
      isDismissable={false}
      onOpenChange={(open) => {
        if (!open) p.onClose();
      }}
    >
      <p className={cx(styles['dialogText'])}>
        {ta('alerts.conflict.body', { n: p.current.version, who: p.current.updatedBy.name })}
      </p>
      <div className={cx(styles['dialogActions'])}>
        <Button onPress={p.onLoad}>{ta('alerts.conflict.load')}</Button>
        <Button variant="primary" isDisabled={p.busy} onPress={p.onSaveMine}>
          {ta('alerts.conflict.mine', { n: p.current.version + 1 })}
        </Button>
      </div>
    </ModalDialog>
  );
}

/** The first 100 code points of a title: the longest `q` the list route takes. */
export function titleQuery(title: string): string {
  return Array.from(title).slice(0, 100).join('');
}

/** How far before the attempt a matching rule still counts (the server's and the browser's clocks). */
const SKEW_MS = 60_000;

type Check =
  | { readonly kind: 'idle' }
  | { readonly kind: 'checking' }
  | { readonly kind: 'done'; readonly found: readonly AlertRuleSummary[] }
  | { readonly kind: 'failed' };

/**
 * A create whose outcome is unknown (§4.3): the draft is kept and nothing is retried. Check Rules
 * list searches the first 100 code points of the title, following `nextCursor` until the items
 * predate the attempt by more than 60 s, and lists the rules whose title is exactly the draft's.
 */
export function UncertainCreate(p: {
  readonly title: string;
  readonly attemptAt: number;
  readonly tenant: string;
  readonly search: string;
  readonly busy: boolean;
  readonly onCreateAnyway: () => void;
}): JSX.Element {
  const api = useApi();
  const [check, setCheck] = useState<Check>({ kind: 'idle' });
  const run = async (): Promise<void> => {
    setCheck({ kind: 'checking' });
    const q = titleQuery(p.title);
    const since = p.attemptAt - SKEW_MS;
    const found: AlertRuleSummary[] = [];
    try {
      let cursor: string | null = null;
      for (let page = 0; page < 50; page++) {
        const r = await api.listAlertRules(cursor === null ? { q } : { q, cursor });
        let older = false;
        for (const item of r.items) {
          const at = Date.parse(item.updatedAt);
          if (at < since) older = true;
          else if (item.title === p.title) found.push(item);
        }
        cursor = r.nextCursor;
        if (cursor === null || older) break;
      }
      setCheck({ kind: 'done', found });
    } catch {
      setCheck({ kind: 'failed' });
    }
  };
  return (
    <div role="alert" className={cx(styles['uncertain'])} data-uncertain-create="">
      <h2 className={cx(styles['summaryTitle'])}>{ta('alerts.uncertain.title')}</h2>
      <p className={cx(styles['summaryIntro'])}>{ta('alerts.uncertain.body')}</p>
      {check.kind === 'checking' && <p role="status">{ta('alerts.uncertain.checking')}</p>}
      {check.kind === 'failed' && <p>{ta('alerts.uncertain.checkFailed')}</p>}
      {check.kind === 'done' && check.found.length === 0 && (
        <p>{ta('alerts.uncertain.notFound')}</p>
      )}
      {check.kind === 'done' && check.found.length > 0 && (
        <ul className={cx(styles['summaryList'])}>
          {check.found.map((r) => (
            <li key={r.uid}>
              <Link
                to={{ pathname: `/t/${p.tenant}/alerts/rules/${r.uid}`, search: p.search }}
                className={cx(styles['inlineLink'])}
                aria-label={ta('alerts.uncertain.open', { title: r.title })}
              >
                {ta('alerts.uncertain.open', { title: '' }).trim()}
              </Link>{' '}
              <span className={cx(styles['mono'])}>{`${r.uid} · v${String(r.version)}`}</span>
            </li>
          ))}
        </ul>
      )}
      <div className={cx(styles['dialogActions'])}>
        <Button isDisabled={check.kind === 'checking'} onPress={() => void run()}>
          {ta('alerts.uncertain.check')}
        </Button>
        <Button isDisabled={p.busy} onPress={p.onCreateAnyway}>
          {ta('alerts.uncertain.anyway')}
        </Button>
      </div>
    </div>
  );
}

export function DeleteDialog(p: {
  readonly busy: boolean;
  readonly error: string | null;
  readonly onDelete: () => void;
  readonly onClose: () => void;
}): JSX.Element {
  return (
    <ModalDialog
      title={ta('alerts.editor.deleteTitle')}
      icon="info"
      isOpen
      onOpenChange={(open) => {
        if (!open) p.onClose();
      }}
    >
      <p className={cx(styles['dialogText'])}>{ta('alerts.editor.deleteBody')}</p>
      {p.error !== null && (
        <p role="alert" className={cx(styles['cardError'])}>
          {p.error}
        </p>
      )}
      <div className={cx(styles['dialogActions'])}>
        <Button onPress={p.onClose}>{ta('alerts.editor.cancel')}</Button>
        <Button variant="primary" isDisabled={p.busy} onPress={p.onDelete}>
          {ta('alerts.editor.deleteConfirm')}
        </Button>
      </div>
    </ModalDialog>
  );
}

/** "Discard unsaved changes?" before leaving a dirty rule (§4.2). */
export function LeaveGuard(p: {
  readonly onKeep: () => void;
  readonly onDiscard: () => void;
}): JSX.Element {
  return (
    <ModalDialog
      title={ta('alerts.leave.title')}
      icon="info"
      isOpen
      onOpenChange={(open) => {
        if (!open) p.onKeep();
      }}
    >
      <p className={cx(styles['dialogText'])}>{ta('alerts.leave.body')}</p>
      <div className={cx(styles['dialogActions'])}>
        <Button onPress={p.onKeep}>{ta('alerts.leave.keep')}</Button>
        <Button variant="primary" onPress={p.onDiscard}>
          {ta('alerts.leave.discard')}
        </Button>
      </div>
    </ModalDialog>
  );
}
