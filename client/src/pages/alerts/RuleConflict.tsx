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
  | { readonly kind: 'checking'; readonly found: readonly AlertRuleSummary[] }
  | {
      readonly kind: 'incomplete';
      readonly found: readonly AlertRuleSummary[];
      readonly cursor: string;
    }
  | { readonly kind: 'done'; readonly found: readonly AlertRuleSummary[] }
  | { readonly kind: 'failed' };

/** Pages one Check or Continue reads before it stops and offers Continue. */
export const CHECK_PAGES = 50;

/**
 * A create whose outcome is unknown (§4.3): the draft is kept and nothing is retried. Check Rules
 * list searches the first 100 code points of the title, following `nextCursor` until it is
 * exhausted or the items predate the attempt by more than 60 s, and lists the rules whose title is
 * exactly the draft's. One check reads at most `pageLimit` pages: past that the search is
 * incomplete, Continue reads on from the cursor, and Create anyway waits until it finishes
 * (review r1 #7). While a create is in flight (`busy`) nothing searches: its answer is not in
 * yet (review r4 R4-1).
 */
export function UncertainCreate(p: {
  readonly title: string;
  readonly attemptAt: number;
  readonly tenant: string;
  readonly search: string;
  readonly busy: boolean;
  readonly onCreateAnyway: () => void;
  readonly pageLimit?: number;
}): JSX.Element {
  const api = useApi();
  const limit = p.pageLimit ?? CHECK_PAGES;
  const [check, setCheck] = useState<Check>({ kind: 'idle' });
  const run = async (from: string | null, before: readonly AlertRuleSummary[]): Promise<void> => {
    setCheck({ kind: 'checking', found: before });
    const q = titleQuery(p.title);
    const since = p.attemptAt - SKEW_MS;
    const found: AlertRuleSummary[] = [...before];
    try {
      let cursor: string | null = from;
      for (let page = 0; page < limit; page++) {
        const r = await api.listAlertRules(cursor === null ? { q } : { q, cursor });
        let older = false;
        for (const item of r.items) {
          const at = Date.parse(item.updatedAt);
          if (at < since) older = true;
          else if (item.title === p.title) found.push(item);
        }
        cursor = r.nextCursor;
        if (cursor === null || older) {
          setCheck({ kind: 'done', found });
          return;
        }
      }
      setCheck({ kind: 'incomplete', found, cursor: cursor ?? '' });
    } catch {
      setCheck({ kind: 'failed' });
    }
  };
  const found = check.kind === 'done' || check.kind === 'incomplete' ? check.found : [];
  const searching = check.kind === 'checking' || check.kind === 'incomplete';
  return (
    <div role="alert" className={cx(styles['uncertain'])} data-uncertain-create="">
      <h2 className={cx(styles['summaryTitle'])}>{ta('alerts.uncertain.title')}</h2>
      <p className={cx(styles['summaryIntro'])}>{ta('alerts.uncertain.body')}</p>
      {check.kind === 'checking' && <p role="status">{ta('alerts.uncertain.checking')}</p>}
      {check.kind === 'failed' && <p>{ta('alerts.uncertain.checkFailed')}</p>}
      {check.kind === 'incomplete' && <p role="status">{ta('alerts.uncertain.incomplete')}</p>}
      {check.kind === 'done' && found.length === 0 && <p>{ta('alerts.uncertain.notFound')}</p>}
      {found.length > 0 && (
        <ul className={cx(styles['summaryList'])}>
          {found.map((r) => (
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
        {check.kind === 'incomplete' ? (
          <Button isDisabled={p.busy} onPress={() => void run(check.cursor, check.found)}>
            {ta('alerts.uncertain.continue')}
          </Button>
        ) : (
          <Button
            isDisabled={p.busy || check.kind === 'checking'}
            onPress={() => void run(null, [])}
          >
            {ta('alerts.uncertain.check')}
          </Button>
        )}
        <Button isDisabled={p.busy || searching} onPress={p.onCreateAnyway}>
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
