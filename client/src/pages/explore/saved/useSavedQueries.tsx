/**
 * Saved queries on a query page (SRF-083, T09-022): finding one, saving what the page shows, and the line that says which one is
 * open. Its dialogs load when they are first asked for. What is sent with a change is the state that was opened (`StepNames.now`),
 * never that of what is only read here.
 *
 * Between a press and its answer the page may go on: Back works behind a dialog too. So what is asked for remembers its place
 * (`placeNow`), and an answer changes the page only while that is there. What is known of a saved query itself (its state after a
 * change, that it is gone) holds wherever the page is.
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { useLocation, useNavigate } from 'react-router';
import {
  currentOf,
  type SavedQuery,
  type SavedQueryLang,
  type SavedQuerySpec,
} from '../../../api/savedQueries';
import { isApiError } from '../../../api/types';
import { useCan } from '../../../app/can';
import { useApi } from '../../../app/providers';
import type { StepNames } from '../../../explore/query/useTextQuery';
import type { Own } from '../../../explore/saved/own';
import { addressOf, isAsSaved, specOf } from '../../../explore/saved/spec';
import { tsq } from '../../../i18n/messages.savedQueries';
import { t } from '../../../i18n/t';
import { usePoliteAnnouncer } from '../../../kit/announce';
import { cx } from '../../../kit/cx';
import type { SearchParamPair } from '../../../state/contextSearch';
import { isLater, savedText, type SavedParam } from '../../../state/savedParam';
import { useTimeContext } from '../../../state/useTimeContext';
import { dialogLoader, LazyDialog } from '../../board/lazyDialog';
import { refusalOf } from './refusal';
import styles from './saved.module.css';
import type { SavedQueriesDialogProps } from './SavedQueriesDialog';
import { SavedLine, UnreadLine } from './SavedLine';
import type { SaveQueryDialogProps } from './SaveQueryDialog';

const listLoader = dialogLoader<SavedQueriesDialogProps>(async () => {
  const m = await import('./SavedQueriesDialog');
  return m.SavedQueriesDialog;
});
const saveLoader = dialogLoader<SaveQueryDialogProps>(async () => {
  const m = await import('./SaveQueryDialog');
  return m.SaveQueryDialog;
});

/** Loads a dialog before it is asked for; if that fails, the press tries again. */
export const nearList = (): void => {
  listLoader.load().catch(() => undefined);
};
export const nearSave = (): void => {
  saveLoader.load().catch(() => undefined);
};

/** Whether somebody may save queries for themselves: every role. */
export const useMaySave = (): boolean => true;
/** Whether they may write what everybody sees. */
export const useMayShare = (): boolean => useCan('board.write');

export interface SavedInput {
  readonly lang: SavedQueryLang;
  readonly tenant: string;
  /** Which one the address says the page is of. */
  readonly saved: SavedParam | null;
  readonly names: StepNames;
  /** Runs what is typed, as a step. */
  readonly settle: () => void;
  /** Something is typed that hasn't run. */
  readonly dirty: boolean;
  /** The address, with `whole` in place of what it asks for. */
  readonly pairsOf: (whole: string) => readonly SearchParamPair[];
  /** The name that is offered. */
  readonly nameOf: (spec: SavedQuerySpec) => string;
  /** Said before a query is saved: what the page shows and isn't saved, where one could think it is. */
  readonly leftOut?: string | null;
  /** Before another one opens. */
  readonly onOpen: () => void;
}

export interface SavedQueries {
  readonly listRef: RefObject<HTMLButtonElement | null>;
  readonly saveRef: RefObject<HTMLButtonElement | null>;
  readonly onList: () => void;
  /** Null: this person may save nothing. */
  readonly onSave: (() => void) | null;
  /** Which one is open; null: none is. */
  readonly line: ReactNode;
  readonly dialog: ReactNode;
}

/** The last word about one, until something else is done with it. */
interface Told {
  /** Of which state: another one of it may be open by now. */
  readonly of: SavedParam;
  readonly text: string;
  /** Only as a new one can it be saved now. */
  readonly isLost: boolean;
}

type IsThere = () => boolean;
type What = SaveQueryDialogProps['what'];

/** Gives the focus to `find()`, after a dialog's own try, which is in an animation frame. */
function focusLater(find: () => HTMLElement | null): void {
  requestAnimationFrame(() => {
    setTimeout(() => find()?.focus(), 0);
  });
}

/** The same, unless something else has it. */
const focusIfLost = (find: () => HTMLElement | null): void => {
  focusLater(() => (document.activeElement === document.body ? find() : null));
};

export function useSavedQueries(p: SavedInput): SavedQueries {
  const { lang, saved } = p;
  const api = useApi();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const { search, rest } = useTimeContext();
  const maySave = useMaySave();
  const mayShare = useMayShare();
  const { text: live, announce } = usePoliteAnnouncer();
  // An answer may come when the page has gone on: it is about the page as it is then.
  const latest = useRef({ ...p, search, rest });
  useEffect(() => {
    latest.current = { ...p, search, rest };
  });

  const uid = saved?.uid ?? null;
  const read = useQuery({
    queryKey: ['savedQuery', uid],
    enabled: uid !== null,
    retry: (n, e) => n < 1 && !isApiError(e, 'notFound'),
    queryFn: async ({ signal }) => (await api.savedQueries()).get(uid ?? '', signal),
  });
  // One of another language isn't what this page shows.
  const open = uid !== null && read.data?.spec.lang === lang ? read.data : null;
  const [told, setTold] = useState<Told | null>(null);
  const [busy, setBusy] = useState(false);

  const keep = useCallback(
    (q: SavedQuery) => {
      const queryKey = ['savedQuery', q.uid];
      // A read on its way may have it from before.
      void queryClient.cancelQueries({ queryKey });
      queryClient.setQueryData<SavedQuery>(queryKey, (was) =>
        was !== undefined && isLater(was.etag, q.etag) ? was : q,
      );
      void queryClient.invalidateQueries({ queryKey: ['savedQueries'] });
    },
    [queryClient],
  );
  const specNow = (): SavedQuerySpec | null => {
    const { names, pairsOf } = latest.current;
    return specOf[lang](pairsOf(names.typed()));
  };

  /** Remembers where the page is and what it asks for; says later whether it is there still. */
  const placeNow = (): IsThere => {
    const isThere = latest.current.names.here();
    const spec = JSON.stringify(specNow());
    return () => isThere() && JSON.stringify(specNow()) === spec;
  };
  const tell = (text: string, isLost: boolean, of = latest.current.names.now()): void => {
    if (of !== null) setTold({ of, text, isLost });
  };

  /** A change has made another state of `q`: for the page as it is now, and for when one comes back to where it was sent. */
  const became = (q: SavedQuery, sent: string, own: Own): void => {
    latest.current.names.became(q.uid, sent, q.etag);
    own.states.became(q.uid, sent, q.etag);
  };

  // --- the dialogs ---

  const listRef = useRef<HTMLButtonElement>(null);
  const saveRef = useRef<HTMLButtonElement>(null);
  const [dialog, setDialog] = useState<
    'list' | { readonly what: What; readonly isThere: IsThere } | null
  >(null);
  const opener = useRef<HTMLElement | null>(null);
  const close = (): void => {
    setDialog(null);
    focusLater(() => (opener.current?.isConnected === true ? opener.current : saveRef.current));
  };
  const save = (isNew: boolean, from: HTMLElement | null): void => {
    const spec = specNow();
    if (spec === null) {
      tell(tsq('nothing'), false);
      return;
    }
    const now = p.names.now();
    opener.current = from;
    setDialog({
      what: {
        spec,
        name: p.nameOf(spec),
        leftOut: p.leftOut ?? null,
        // Which one is changed, and from which state, is as the dialog opened.
        open: open !== null && now?.uid === open.uid ? { ...open, etag: now.etag } : null,
        isNew,
      },
      isThere: placeNow(),
    });
  };
  const onSaved = (q: SavedQuery, sent: string | null, isThere: IsThere): void => {
    const { names, settle } = latest.current;
    // Before the state after the change is known: the place is that of the press.
    const isStill = isThere();
    keep(q);
    if (sent !== null) became(q, sent, p.names.own);
    if (isStill) {
      setTold(null);
      if (sent === null) names.give(q);
      else settle();
    }
    announce(tsq('said.saved', { title: q.title }));
    close();
  };
  const onOpened = (q: SavedQuery): void => {
    const now = latest.current;
    const to = addressOf(q, now);
    now.onOpen();
    now.names.open(new URLSearchParams(to));
    keep(q);
    setTold(null);
    void navigate(pathname + to);
    announce(tsq('said.opened', { title: q.title }));
    close();
  };

  // --- the line ---

  const onChange = async (from: HTMLElement | null): Promise<void> => {
    const now = p.names.now();
    // The page is on its way to another one.
    if (busy || open === null || now?.uid !== open.uid) return;
    const spec = specNow();
    if (spec === null) {
      tell(tsq('nothing'), false);
      return;
    }
    p.settle();
    // Nobody knows which state this was.
    if (now.etag === null) {
      tell(tsq('stale'), true);
      return;
    }
    setTold(null);
    setBusy(true);
    const isThere = placeNow();
    const { own } = p.names;
    try {
      const { q } = await own.changes.change(
        await api.savedQueries(),
        open.uid,
        now.etag,
        { spec },
        { title: open.title, area: open.area },
      );
      keep(q);
      became(q, now.etag, own);
      announce(tsq('said.saved', { title: q.title }));
      // The button goes with the change, and the focus with it.
      focusIfLost(() => (isThere() && from?.isConnected === false ? saveRef.current : null));
    } catch (e) {
      const current = currentOf(e);
      if (current !== null) keep(current);
      const isLost = current !== null || isApiError(e, 'notFound');
      tell(refusalOf(e, own.changes).text, isLost, now);
    }
    setBusy(false);
  };
  const at = told === null ? null : p.names.now();
  const word = told !== null && savedText(told.of) === savedText(at) ? told : null;
  const mayChange = open !== null && (open.area === 'personal' || mayShare);
  const line =
    open !== null ? (
      <SavedLine
        title={open.title}
        area={open.area}
        isChanged={p.dirty || !isAsSaved(open.spec, rest)}
        told={word?.text ?? null}
        busy={busy}
        onChange={mayChange && word?.isLost !== true ? (from) => void onChange(from) : null}
        onNew={
          maySave
            ? (from) => {
                save(true, from);
              }
            : null
        }
        onOff={() => {
          p.names.forget(open.uid);
          focusLater(() => saveRef.current);
        }}
      />
    ) : uid !== null && read.isPending ? (
      // Its place, so that nothing moves when it is read.
      <div className={cx(styles['line'])} aria-hidden="true" />
    ) : uid !== null && read.data === undefined && !isApiError(read.error, 'notFound') ? (
      <UnreadLine
        busy={read.isFetching}
        onAgain={() => {
          void read.refetch().then(() => {
            focusIfLost(() => saveRef.current);
          });
        }}
        onOff={() => {
          p.names.forget(uid);
          focusLater(() => saveRef.current);
        }}
      />
    ) : null;

  return {
    listRef,
    saveRef,
    onList: () => {
      opener.current = listRef.current;
      setDialog('list');
    },
    onSave: maySave
      ? () => {
          save(false, saveRef.current);
        }
      : null,
    line,
    dialog: (
      <>
        <p aria-live="polite" className={cx(styles['srOnly'])}>
          {live}
        </p>
        {dialog === 'list' ? (
          <LazyDialog
            loader={listLoader}
            title={tsq('list')}
            size="list"
            failed={t('lazy.failed')}
            onClose={close}
            props={{
              lang,
              changes: p.names.own.changes,
              here: placeNow,
              onClose: close,
              onOpen: onOpened,
              onRenamed: (q, sent) => {
                keep(q);
                became(q, sent, p.names.own);
              },
              onSeen: keep,
              onDeleted: (gone) => {
                latest.current.names.forget(gone);
                // Also a read on its way.
                queryClient.removeQueries({ queryKey: ['savedQuery', gone] });
              },
            }}
          />
        ) : (
          dialog !== null && (
            <LazyDialog
              loader={saveLoader}
              title={tsq('save.title')}
              failed={t('lazy.failed')}
              onClose={close}
              props={{
                tenant: p.tenant,
                what: dialog.what,
                changes: p.names.own.changes,
                onClose: close,
                onSaved: (q, sent) => {
                  onSaved(q, sent, dialog.isThere);
                },
              }}
            />
          )
        )}
      </>
    ),
  };
}
