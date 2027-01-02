/**
 * The Rules room's import dialog (#682 §4.5, ALR-103, T11-020). Choosing a `.yaml` file (at most
 * 16 MiB, checked before any request) runs a dry run and previews each document: its uid, title,
 * action (New, Update, Restore, Unchanged or Refused, as a chip that names it), why it was refused,
 * its errors and its links to no live board (saved unlinked). Import commits the previewed file
 * with the dry run's digest, enabled when nothing is refused and something would be written; it
 * closes the dialog and refreshes the rule list. A commit the server no longer matches (409) is
 * previewed again with a note; a refused commit (422) shows the server's report.
 */
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type JSX } from 'react';
import { FileTrigger } from 'react-aria-components';
import {
  ImportChangedError,
  ImportRefusedError,
  ImportSyntaxError,
  ImportTooBroadError,
  type RuleImportItem,
  type RuleImportReport,
} from '../../api/types';
import { useApi } from '../../app/providers';
import { ta } from '../../alerts/t';
import { Button } from '../../kit/Button';
import { cx } from '../../kit/cx';
import { ModalDialog } from '../../kit/Dialog';
import { StateEncoding } from '../../theme/stateEncoding';
import styles from './ImportDialog.module.css';

/** The largest file the import takes (the route's own limit, T06-021). */
export const IMPORT_MAX_BYTES = 16 * 1024 * 1024;

export interface ImportDialogProps {
  readonly isOpen: boolean;
  readonly onOpenChange: (open: boolean) => void;
  /** After a commit: the number of rules it wrote (created, updated and restored). */
  readonly onImported: (n: number) => void;
}

type Phase = 'idle' | 'checking' | 'committing';

/** The rules a report writes: created, updated and restored. */
function writes(r: RuleImportReport): number {
  return r.counts.create + r.counts.update + r.counts.restore;
}

/** The text of an import error. */
function importMessage(e: unknown): string {
  if (e instanceof ImportTooBroadError) {
    return e.reason === 'import.tooMany'
      ? ta('alerts.import.tooMany', { count: e.count, max: e.max })
      : ta('alerts.import.tooLarge');
  }
  if (e instanceof ImportSyntaxError) {
    return ta('alerts.import.syntax', { document: e.document + 1, line: e.line });
  }
  if (e instanceof ImportChangedError) return ta('alerts.import.changed');
  return ta('alerts.import.failed');
}

/** Reads a chosen file as text. */
function readText(file: File): Promise<string> {
  if (typeof file.text === 'function') return file.text();
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => {
      resolve(typeof r.result === 'string' ? r.result : '');
    };
    r.onerror = () => {
      reject(r.error ?? new Error('the file could not be read'));
    };
    r.readAsText(file);
  });
}

const ACTION_CLASS: Readonly<Record<RuleImportItem['action'], string | undefined>> = {
  create: styles['create'],
  update: styles['update'],
  restore: styles['restore'],
  unchanged: styles['unchanged'],
  refused: styles['refused'],
};

function ItemRow({ item }: { readonly item: RuleImportItem }): JSX.Element {
  const errors = item.errors ?? [];
  const missing = item.boardMissing ?? [];
  return (
    <li className={cx(styles['item'])} data-import-item={item.index}>
      <span
        className={cx(
          styles['chip'],
          ACTION_CLASS[item.action],
          item.action === 'refused'
            ? StateEncoding.failing.className
            : item.action === 'create'
              ? StateEncoding.ok.className
              : undefined,
        )}
        data-import-action={item.action}
      >
        {ta(`alerts.import.action.${item.action}`)}
      </span>
      <span className={cx(styles['name'])}>
        <span className={cx(styles['title'])}>
          {item.title === undefined || item.title === ''
            ? ta('alerts.import.untitled')
            : item.title}
        </span>
        <code className={cx(styles['uid'])}>{item.uid ?? ''}</code>
      </span>
      {item.reason !== undefined && (
        <span className={cx(styles['reason'])}>{ta(`alerts.import.reason.${item.reason}`)}</span>
      )}
      {errors.length > 0 && (
        <ul className={cx(styles['errors'])}>
          {errors.map((e) => (
            <li key={`${e.pointer} ${e.message_key}`}>
              <code>{e.pointer === '' ? '/' : e.pointer}</code> {e.message_key}
            </li>
          ))}
        </ul>
      )}
      {missing.length > 0 && (
        <p className={cx(styles['missing'])}>
          <span className={cx(styles['missingTag'], StateEncoding.watch.className)}>
            {ta('alerts.import.boardMissing')}
          </span>
          {missing.map((m) => (
            <code key={`${m.board}/${m.panel}`}>
              {m.board}/{m.panel}
            </code>
          ))}
        </p>
      )}
    </li>
  );
}

/** The import dialog (#682 §4.5). */
export function ImportDialog({ isOpen, onOpenChange, onImported }: ImportDialogProps): JSX.Element {
  const api = useApi();
  const queryClient = useQueryClient();
  const [phase, setPhase] = useState<Phase>('idle');
  const [yaml, setYaml] = useState<string | null>(null);
  const [report, setReport] = useState<RuleImportReport | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  // The dry run in flight, aborted when another starts or the dialog unmounts. A commit is never
  // aborted once sent: the server may already have applied it.
  const inFlight = useRef<AbortController | null>(null);
  // The latest file selection: a read that finishes after a later selection (or after a commit
  // started) is dropped, never previewed.
  const selection = useRef(0);
  // A commit is in flight: no file is read and no dry run starts until it answers.
  const committing = useRef(false);

  // Closing the dialog, or its going away, invalidates a file still being read (its read
  // completes as a stale selection) and aborts the dry run in flight. (The Rules room mounts a
  // fresh dialog each time it opens one, so no state carries over.)
  useEffect(() => {
    const cancel = (): void => {
      selection.current++;
      inFlight.current?.abort();
    };
    if (!isOpen) cancel();
    return cancel;
  }, [isOpen]);

  const begin = (): AbortSignal => {
    inFlight.current?.abort();
    const c = new AbortController();
    inFlight.current = c;
    return c.signal;
  };

  /** Previews text; note is shown above the new preview (a commit that no longer matched). */
  const preview = async (text: string, note: string | null): Promise<void> => {
    const signal = begin();
    setPhase('checking');
    setMessage(note);
    try {
      const r = await api.importAlertRules(text, { dryRun: true }, signal);
      if (signal.aborted) return;
      setReport(r);
    } catch (e) {
      if (signal.aborted) return;
      setReport(null);
      setMessage(importMessage(e));
    } finally {
      if (!signal.aborted) setPhase('idle');
    }
  };

  const choose = async (files: FileList | null): Promise<void> => {
    const file = files?.[0];
    if (file === undefined || committing.current) return;
    const token = ++selection.current;
    // Still the latest selection, with no commit started since (read through a call: the refs
    // change while the file is read).
    const current = (): boolean => token === selection.current && !committing.current;
    inFlight.current?.abort();
    setReport(null);
    setYaml(null);
    setPhase('idle');
    if (file.size > IMPORT_MAX_BYTES) {
      setMessage(ta('alerts.import.tooLarge'));
      return;
    }
    let text: string;
    try {
      text = await readText(file);
    } catch {
      if (current()) setMessage(ta('alerts.import.failed'));
      return;
    }
    if (!current()) return;
    setYaml(text);
    await preview(text, null);
  };

  const commit = async (): Promise<void> => {
    if (yaml === null || report === null || committing.current) return;
    committing.current = true;
    // Any read still pending belongs to an earlier selection.
    selection.current++;
    inFlight.current?.abort();
    inFlight.current = null;
    setPhase('committing');
    setMessage(null);
    try {
      const done = await api.importAlertRules(yaml, { dryRun: false, digest: report.digest });
      committing.current = false;
      void queryClient.invalidateQueries({ queryKey: ['alertRules'] });
      onImported(writes(done));
      onOpenChange(false);
    } catch (e) {
      committing.current = false;
      if (e instanceof ImportChangedError) {
        await preview(yaml, ta('alerts.import.changed'));
        return;
      }
      if (e instanceof ImportRefusedError) setReport(e.report);
      else setMessage(importMessage(e));
      setPhase('idle');
    }
  };

  const canCommit =
    phase === 'idle' &&
    yaml !== null &&
    report !== null &&
    report.committable &&
    writes(report) > 0;

  return (
    <ModalDialog
      title={ta('alerts.import.title')}
      icon="import"
      size="list"
      scrolls
      isOpen={isOpen}
      onOpenChange={onOpenChange}
      isDismissable={phase !== 'committing'}
    >
      <div className={cx(styles['body'])}>
        <div className={cx(styles['choose'])}>
          <FileTrigger
            acceptedFileTypes={['.yaml', '.yml', 'application/yaml']}
            onSelect={(files) => {
              void choose(files);
            }}
          >
            <Button isDisabled={phase === 'committing'}>{ta('alerts.import.choose')}</Button>
          </FileTrigger>
          <p className={cx(styles['note'])}>{ta('alerts.import.paused')}</p>
        </div>
        {message !== null && (
          <p className={cx(styles['message'], StateEncoding.failing.className)} role="alert">
            {message}
          </p>
        )}
        {phase === 'checking' && (
          <p className={cx(styles['note'])} aria-busy="true">
            {ta('alerts.import.checking')}
          </p>
        )}
        {report !== null && (
          <>
            <p className={cx(styles['summary'])} data-import-summary="">
              {ta('alerts.import.summary', { ...report.counts })}
            </p>
            <ul className={cx(styles['items'])} aria-label={ta('alerts.import.title')}>
              {report.items.map((it) => (
                <ItemRow key={it.index} item={it} />
              ))}
            </ul>
          </>
        )}
      </div>
      <div className={cx(styles['footer'])}>
        <Button variant="ghost" slot="close" isDisabled={phase === 'committing'}>
          {ta('alerts.editor.cancel')}
        </Button>
        <Button
          variant="primary"
          isDisabled={!canCommit}
          onPress={() => {
            void commit();
          }}
        >
          {ta('alerts.import.commit')}
        </Button>
      </div>
    </ModalDialog>
  );
}
