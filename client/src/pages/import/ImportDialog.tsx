/**
 * Import dashboards (#888 part B; SRF-025, IA-029): files are dropped, chosen or pasted; a list of them stands
 * beside what becomes of the chosen one; then they are imported with progress, and can be taken back until the
 * dialog closes. Loaded on demand from `BoardDialogs`, for every place where a board can be made.
 */
import { useQueryClient } from '@tanstack/react-query';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type JSX,
} from 'react';
import { useNavigate } from 'react-router';
import { PERSONAL_FOLDER } from '../../api/types';
import { useApi } from '../../app/providers';
import { invalidateBoardLists } from '../../boards/queries';
import { ImporterClient } from '../../import/importerClient';
import { asker, sender, type UndoStep } from '../../import/run';
import { Button } from '../../kit/Button';
import { Checkbox } from '../../kit/Checkbox';
import { cx } from '../../kit/cx';
import { ModalDialog } from '../../kit/Dialog';
import { Icon } from '../../kit/Icon';
import { inTextField } from '../../kit/inTextField';
import { Select } from '../../kit/Select';
import { useFileDrop } from '../../kit/useFileDrop';
import { useUnsaved } from '../../state/unsaved';
import { NotPrivate } from '../../shell/NotPrivate';
import { BOARD_LINK_STATE, useBoardTree } from '../../shell/SidebarBoards';
import {
  buildModel,
  chosen,
  folderOptions,
  parentAt,
  stands,
  type Chosen,
} from '../../shell/tree/model';
import { countText } from '../../shell/tree/text';
import { contextSearchString } from '../../state/contextSearch';
import { useClock, useTimeContext } from '../../state/useTimeContext';
import styles from './ImportDialog.module.css';
import { ImportDetail } from './ImportDetail';
import { ImportList, Summary } from './ImportList';
import { ImportRun, type Problem, type Snapshot } from './importRun';
import { count, failureText, ti } from './text';
import { TONE } from './VerdictMark';

export interface ImportDialogProps {
  readonly tenant: string;
  /** The folder it was opened from. */
  readonly from: Chosen;
  /** Files that were dropped before it opened. */
  readonly files?: readonly File[];
  readonly onClose: () => void;
}

/** A large board takes the server a while. The time that a request waits for a sign-in (#60) doesn't count. */
const TIMEOUT_MS = 180_000;
/** A variable's values are asked for before anything is shown: what takes longer is asked again at the import. */
const ASK_MS = 20_000;
/** Boards that are a guess are named up to so many before they are deleted. */
const GUESSES = 10;
/** The reasons to keep something are named for so many. */
const STAYS = 4;

function useImportRun({ tenant, from }: ImportDialogProps): ImportRun {
  const api = useApi();
  const queryClient = useQueryClient();
  const clock = useClock();
  const [run] = useState(() => {
    const within = (ms: number) =>
      sender((url, init) => api.raw(new Request(url, init), ms), location.origin, {});
    return new ImportRun(
      {
        send: within(TIMEOUT_MS),
        client: new ImporterClient((time) =>
          asker(within(ASK_MS), tenant, () => clock.now(), time),
        ),
        changed: (boards) => {
          for (const uid of boards)
            void queryClient.invalidateQueries({ queryKey: ['board', tenant, uid] });
          void queryClient.invalidateQueries({ queryKey: ['boardImport'] });
          void invalidateBoardLists(queryClient);
        },
      },
      from.uid,
    );
  });
  useEffect(
    () => () => {
      run.end();
    },
    [run],
  );
  return run;
}

/** Files that are dropped anywhere, or pasted outside a field, are added. Without this a browser would open them. */
function useFilesFromOutside(add: (files: readonly File[]) => void): {
  readonly over: boolean;
  readonly pasteText: (text: string) => void;
} {
  const [over, setOver] = useState(false);
  useFileDrop(add, true, setOver);
  const pasted = useRef(0);
  const pasteText = useCallback(
    (text: string): void => {
      if (text.trim() === '') return;
      add([new File([text], ti('pasted', { n: ++pasted.current }))]);
    },
    [add],
  );
  useEffect(() => {
    const onPaste = (e: ClipboardEvent): void => {
      if (inTextField(e.target) || e.clipboardData === null) return;
      e.preventDefault();
      if (e.clipboardData.files.length > 0) add([...e.clipboardData.files]);
      else pasteText(e.clipboardData.getData('text/plain'));
    };
    document.addEventListener('paste', onPaste);
    return () => {
      document.removeEventListener('paste', onPaste);
    };
  }, [add, pasteText]);
  return { over, pasteText };
}

export function ImportDialog(p: ImportDialogProps): JSX.Element {
  const { tenant, from, files, onClose } = p;
  const run = useImportRun(p);
  const s = useSyncExternalStore(run.subscribe, run.snapshot);
  const tree = useBoardTree(tenant).data;
  const model = useMemo(
    () => buildModel(tree ?? { folders: [], boards: [], truncated: false }),
    [tree],
  );
  const navigate = useNavigate();
  const { search } = useTimeContext();
  const [asked, setAsked] = useState(from);
  const [current, setCurrent] = useState<number | null>(null);
  /** On a narrow window the report is a step of its own. */
  const [step, setStep] = useState<'list' | 'report'>('list');
  const [leaving, setLeaving] = useState(false);
  const [hint, setHint] = useState('');
  const picker = useRef<HTMLInputElement>(null);
  const detail = useRef<HTMLElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const toList = (): void => {
    requestAnimationFrame(() => {
      if (list.current !== null) list.current.focus();
      else document.querySelector<HTMLElement>('[data-import-choose]')?.focus();
    });
  };
  const primary = useRef<HTMLButtonElement>(null);

  const add = useCallback(
    (more: readonly File[]): void => {
      setHint('');
      setLeaving(false);
      run.add(more);
    },
    [run],
  );
  const { over, pasteText } = useFilesFromOutside(add);
  const given = useRef(files ?? []);
  useEffect(() => {
    run.add(given.current);
    given.current = [];
  }, [run]);

  // The folder is gone: the top level of its area instead.
  const area = tree === undefined || stands(model, asked) ? undefined : parentAt(model, asked.area);
  const folder = area === undefined ? asked : chosen(area);
  useEffect(() => {
    run.into(folder.uid);
  }, [run, folder.uid]);

  // The page is not reloaded at the end of a session, and the browser asks before it leaves.
  useUnsaved(s.todo > 0 || s.phase !== 'idle' || s.canUndo);

  const row = s.rows.find((r) => r.id === current) ?? s.rows[0];
  const busy = s.phase !== 'idle';
  const paste = (): void => {
    // The browser may ask first, or not allow it at all.
    const read = navigator.clipboard as Clipboard | undefined;
    const refused = (): void => {
      setHint(ti('pasteHint'));
    };
    if (read === undefined) refused();
    else read.readText().then(pasteText, refused);
  };
  const link = (uid: string) => ({
    pathname: `/t/${tenant}/board/${uid}`,
    search: contextSearchString(search),
  });

  // The buttons change with what goes on: the focus stays in the dialog's foot.
  useEffect(() => {
    if (document.activeElement === document.body) primary.current?.focus();
  }, [s.phase, s.plan, leaving]);

  const mayClose = (): boolean => {
    if (s.phase === 'running') run.halt();
    if (busy) return false;
    if (leaving || s.todo === 0) return true;
    run.keep();
    setLeaving(true);
    return false;
  };

  const addButtons = (
    <>
      <Button
        data-import-choose=""
        isDisabled={busy}
        onPress={() => {
          picker.current?.click();
        }}
      >
        {ti('choose')}
      </Button>
      <Button isDisabled={busy} onPress={paste}>
        {ti('paste')}
      </Button>
    </>
  );
  const options = folderOptions(model.areas);
  return (
    <ModalDialog
      title={ti('title')}
      icon="import"
      size="sheet"
      isOpen
      onCloseRequest={mayClose}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <input
        ref={picker}
        type="file"
        accept=".json,application/json"
        multiple
        hidden
        onChange={(e) => {
          add([...(e.currentTarget.files ?? [])]);
          // The same file can be chosen again.
          e.currentTarget.value = '';
        }}
      />
      <div className={cx(styles['bar'])}>
        <div className={cx(styles['into'])}>
          <Select
            label={ti('into')}
            value={folder.uid}
            options={options}
            isDisabled={busy}
            onChange={(uid) => {
              const to = parentAt(model, uid);
              if (to !== undefined) setAsked(chosen(to));
            }}
          />
        </div>
        <Checkbox
          isSelected={s.folders}
          isDisabled={busy}
          onChange={(on) => {
            run.withFolders(on);
          }}
        >
          {ti('sourceFolders')}
        </Checkbox>
        {s.rows.length > 0 && (
          <div className={cx(styles['addButtons'])} role="group" aria-label={ti('add')}>
            {addButtons}
          </div>
        )}
      </div>
      {folder.area === PERSONAL_FOLDER && !model.private && <NotPrivate />}
      {hint !== '' && (
        <p role="status" className={cx(styles['hint'])}>
          {hint}
        </p>
      )}
      {s.rows.length === 0 ? (
        <div className={cx(styles['drop'])} data-over={over ? '' : undefined}>
          <DropPicture />
          <p className={cx(styles['dropTitle'])}>{ti(over ? 'dropNow' : 'dropTitle')}</p>
          <p className={cx(styles['dropDetail'])}>{ti('dropDetail')}</p>
          <div className={cx(styles['dropButtons'])}>{addButtons}</div>
          <p className={cx(styles['dropDetail'])}>{ti('first')}</p>
        </div>
      ) : (
        <>
          <Summary rows={s.rows} />
          <div className={cx(styles['body'])} data-step={step} data-over={over ? '' : undefined}>
            <ImportList
              ref={list}
              rows={s.rows}
              current={row?.id ?? null}
              busy={busy}
              onCurrent={setCurrent}
              onTick={(id, on) => {
                run.tick(id, on);
              }}
              onTickAll={(on) => {
                run.tickAll(on);
              }}
              onRemove={(id) => {
                run.remove(id);
                toList();
              }}
              onOpen={() => {
                setStep('report');
                // On a narrow window the list goes, and the focus with it.
                requestAnimationFrame(() => {
                  if (list.current?.getClientRects().length === 0) detail.current?.focus();
                });
              }}
              onEnter={() => {
                setStep('report');
                requestAnimationFrame(() => detail.current?.focus());
              }}
            />
            {row !== undefined && (
              <ImportDetail
                key={row.id}
                ref={detail}
                row={row}
                run={run}
                busy={busy}
                href={link}
                onBack={() => {
                  setStep('list');
                  toList();
                }}
                onRemove={() => {
                  run.remove(row.id);
                  setStep('list');
                  toList();
                }}
              />
            )}
          </div>
        </>
      )}
      <Foot
        s={s}
        run={run}
        leaving={leaving}
        primary={primary}
        onStay={() => {
          setLeaving(false);
        }}
        onOpen={(uid) => {
          onClose();
          void navigate(link(uid), { state: BOARD_LINK_STATE });
        }}
      />
    </ModalDialog>
  );
}

/** A board that comes together: panels over a tray. */
function DropPicture(): JSX.Element {
  return (
    <span className={cx(styles['picture'])} aria-hidden="true">
      <span />
      <span />
      <span />
      <span />
      <span />
    </span>
  );
}

function problemText(p: Problem): string {
  switch (p.kind) {
    case 'tooMany':
      return ti('tooMany');
    case 'lookup':
      return ti('lookupFailed', { why: failureText(p.error) });
    default:
      return failureText(p.error);
  }
}

const things = (steps: readonly UndoStep[]): string => {
  const n = (what: UndoStep['what']): number =>
    steps.filter((s) => s.what === what && s.action === 'delete').length;
  return countText(n('board'), n('folder'));
};

/** What an Undo leaves, and why; and by name what it takes though it is a guess. */
function Stays({
  steps,
  asked = false,
}: {
  steps: readonly UndoStep[];
  asked?: boolean;
}): JSX.Element | null {
  const stay = steps.filter((s) => s.action === 'keep');
  const guess = steps.filter((s) => s.code === 'unsure');
  return (
    <>
      {asked && guess.length > 0 && (
        <p className={cx(styles['stays'])}>
          {ti('undoUnsure', {
            names:
              guess
                .slice(0, GUESSES)
                .map((s) => s.title)
                .join(', ') +
              (guess.length > GUESSES ? ` ${ti('morePanels', { n: guess.length - GUESSES })}` : ''),
          })}
        </p>
      )}
      {stay.length > 0 && (
        <ul className={cx(styles['stays'])} aria-label={ti('undoStays')}>
          {stay.slice(0, STAYS).map((s) => (
            <li key={`${s.what} ${s.uid}`}>{`${s.title}: ${ti(`why.${s.code ?? 'refused'}`)}`}</li>
          ))}
          {stay.length > STAYS && <li>{`+ ${String(stay.length - STAYS)}`}</li>}
        </ul>
      )}
    </>
  );
}

/** What happened, in the foot: "13 imported, 1 failed". */
function result(s: Snapshot): string {
  const n = (...of: readonly string[]): number =>
    s.rows.filter((r) => r.outcome !== null && of.includes(r.outcome.result)).length;
  const say = [
    ['end.did', n('created', 'replaced')],
    ['end.failed', n('failed')],
    ['end.left', n('left', 'unchanged')],
  ] as const;
  return say
    .filter(([, k]) => k > 0)
    .map(([id, k]) => ti(id, { n: k }))
    .join(', ');
}

function Foot({
  s,
  run,
  leaving,
  primary,
  onStay,
  onOpen,
}: {
  s: Snapshot;
  run: ImportRun;
  leaving: boolean;
  primary: React.RefObject<HTMLButtonElement | null>;
  onStay: () => void;
  onOpen: (uid: string) => void;
}): JSX.Element {
  const { phase, plan, undone, problem, todo } = s;
  const made = s.rows.flatMap((r) =>
    r.outcome?.result === 'created' || r.outcome?.result === 'replaced' ? [r.outcome] : [],
  );
  const failed = s.rows.filter((r) => r.ticked && r.outcome?.result === 'failed').length;
  const only = s.rows.length === 1 ? made[0]?.uid : undefined;
  let left: JSX.Element;
  let right: JSX.Element;
  if (phase === 'running' || phase === 'stopping') {
    left = (
      <div className={cx(styles['progress'])}>
        <progress value={s.done} max={s.total} aria-label={ti('importing')} />
        <span aria-hidden="true">
          {phase === 'stopping' ? ti('stopping') : ti('progress', { done: s.done, total: s.total })}
        </span>
      </div>
    );
    right = (
      <Button
        ref={primary}
        isDisabled={phase === 'stopping'}
        onPress={() => {
          run.halt();
        }}
      >
        {ti('stop')}
      </Button>
    );
  } else if (phase === 'asking' || phase === 'undoing') {
    left = <p>{ti(phase === 'asking' ? 'undoAsking' : 'undoing')}</p>;
    right = <Button isDisabled>{ti('undo')}</Button>;
  } else if (plan !== null) {
    const what = things(plan);
    left = (
      <div>
        <strong>{ti('undoAsk')}</strong>{' '}
        {what === '' ? ti('undoNothing') : ti('undoGoes', { what })}
        <Stays steps={plan} asked />
      </div>
    );
    right = (
      <>
        <Button
          ref={primary}
          onPress={() => {
            run.keep();
          }}
        >
          {ti('undoKeep')}
        </Button>
        {what !== '' && (
          <Button variant="primary" onPress={() => void run.undo()}>
            {ti('undoGo')}
          </Button>
        )}
      </>
    );
  } else if (leaving && todo > 0) {
    left = <p>{count(todo, 'unsavedOne', 'unsaved')}</p>;
    right = (
      <>
        <Button ref={primary} onPress={onStay}>
          {ti('goOn')}
        </Button>
        <Button slot="close" variant="primary">
          {ti('close')}
        </Button>
      </>
    );
  } else {
    const did = result(s);
    const what = undone === null ? '' : things(undone);
    left = (
      <div>
        {undone !== null ? (
          <>
            {what === '' ? ti('undoneNothing') : ti('undone', { what })}
            <Stays steps={undone} />
          </>
        ) : did !== '' ? (
          did
        ) : (
          <span className={cx(styles['quiet'])}>{ti('never')}</span>
        )}
      </div>
    );
    right = (
      <>
        {s.canUndo && <Button onPress={() => void run.askUndo()}>{ti('undo')}</Button>}
        {(todo > 0 || made.length === 0) && (
          <Button slot="close">{ti(made.length === 0 ? 'cancel' : 'done')}</Button>
        )}
        {todo === 0 && made.length > 0 ? (
          only === undefined ? (
            <Button ref={primary} slot="close" variant="primary">
              {ti('done')}
            </Button>
          ) : (
            <>
              <Button slot="close">{ti('done')}</Button>
              <Button
                ref={primary}
                variant="primary"
                onPress={() => {
                  onOpen(only);
                }}
              >
                {ti('openBoard')}
              </Button>
            </>
          )
        ) : (
          <Button
            ref={primary}
            variant="primary"
            isDisabled={todo === 0}
            onPress={() => void run.start()}
          >
            {todo === 0
              ? ti('goNone')
              : failed === todo
                ? ti('retry', { n: todo })
                : count(todo, 'goOne', 'go')}
          </Button>
        )}
      </>
    );
  }
  return (
    <div className={cx(styles['foot'])}>
      {problem !== null && (
        <div role="alert" className={cx(styles['problem'], TONE.missing)}>
          <Icon name="info" />
          <span>{problemText(problem)}</span>
          {problem.kind === 'lookup' && (
            <Button variant="ghost" onPress={() => void run.check()}>
              {ti('tryAgain')}
            </Button>
          )}
        </div>
      )}
      <div className={cx(styles['footRow'])}>
        {/* Always there, so that each change of it is read; the count of a run isn't. */}
        <div className={cx(styles['footText'])} role="status">
          {(phase === 'running' || phase === 'stopping') && (
            <span className={cx(styles['heard'])}>
              {phase === 'stopping' ? ti('stopping') : count(s.total, 'startedOne', 'started')}
            </span>
          )}
          {left}
        </div>
        <div className={cx(styles['actions'])}>{right}</div>
      </div>
    </div>
  );
}
