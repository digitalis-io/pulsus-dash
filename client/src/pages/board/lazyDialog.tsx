/**
 * An on-demand dialog (#752 review r1): the panel editor, the widget editor and the panel's alert
 * dialogs are dynamic entries. Until a dialog's chunk arrives, its modal shell shows at once, with
 * the dialog's title, the focus inside it, "Loading editor…" and Cancel (Escape and a click outside
 * cancel too). A cancel ends the request as it is asked, before the shell's exit animation plays,
 * so a chunk that arrives during the exit or later opens nothing; the slot then unmounts. The
 * arrived dialog renders in a transition (#111, PRF-005), as `BoardPage` opens an editor, and a
 * close asked while that render is pending still wins. A failed import shows its notice in the
 * same shell, with Retry and Close; the board's draft is in the page, so the notice says the
 * changes are kept while the page is open, and Close returns to the board, where they still save.
 *
 * A `DialogLoader` is the shared chunk loader (`app/chunkLoader.ts`): one import per page, the
 * loaded component kept (a later open renders it directly, with no shell), a failure forgotten so
 * Retry imports again, first requesting the stylesheets whose requests failed.
 */
import { startTransition, useEffect, useRef, useState, type ComponentType, type JSX } from 'react';
import { chunkLoader, type ChunkLoader } from '../../app/chunkLoader';
import { t } from '../../i18n/t';
import { Button } from '../../kit/Button';
import { cx } from '../../kit/cx';
import { ModalDialog, type ModalDialogProps } from '../../kit/Dialog';
import styles from './LazyDialog.module.css';

/** The loader of an on-demand dialog: the shared chunk loader of its component (`chunkLoader`). */
export type DialogLoader<P extends object> = ChunkLoader<ComponentType<P>>;

export function dialogLoader<P extends object>(
  importer: () => Promise<ComponentType<P>>,
): DialogLoader<P> {
  return chunkLoader(importer);
}

type Phase<P extends object> =
  | { readonly kind: 'loading' }
  | { readonly kind: 'failed' }
  | { readonly kind: 'ready'; readonly Component: ComponentType<P> };

export interface LazyDialogProps<P extends object> {
  readonly loader: DialogLoader<P>;
  /** The loaded dialog's props. */
  readonly props: P;
  /** The shell's title: the loaded dialog's, where it is known. */
  readonly title: string;
  readonly size?: ModalDialogProps['size'];
  readonly origin?: () => Element | null;
  /** The failure notice. */
  readonly failed: string;
  /** Cancel, Escape, a click outside or Close: the request ends and the board shows again. */
  readonly onClose: () => void;
}

/** The dialog once its chunk is in; until then, or after a failure, its shell. */
export function LazyDialog<P extends object>(p: LazyDialogProps<P>): JSX.Element {
  const { loader } = p;
  const [phase, setPhase] = useState<Phase<P>>(() => {
    const c = loader.loaded();
    return c === null ? { kind: 'loading' } : { kind: 'ready', Component: c };
  });
  const loading = phase.kind === 'loading';
  // Set the moment a close is asked (Cancel, Escape, a click outside, Close), before the shell's
  // exit plays: an import that resolves during the exit renders nothing (#752 review r2). `closing`
  // also holds back an arrived dialog whose transition is still pending (review r3).
  const cancelled = useRef(false);
  const [closing, setClosing] = useState(false);
  useEffect(() => {
    if (!loading) return undefined;
    let live = true;
    loader.load().then(
      (Component) => {
        if (live && !cancelled.current) {
          startTransition(() => {
            setPhase({ kind: 'ready', Component });
          });
        }
      },
      () => {
        if (live && !cancelled.current) setPhase({ kind: 'failed' });
      },
    );
    return () => {
      live = false;
    };
  }, [loader, loading]);
  if (phase.kind === 'ready' && !closing) {
    const { Component } = phase;
    return <Component {...p.props} />;
  }
  // Loading, or arrived while a close plays out: the shell's pending view.
  const waiting = phase.kind !== 'failed';
  return (
    <ModalDialog
      title={p.title}
      isOpen
      busy={waiting}
      {...(p.size === undefined ? {} : { size: p.size })}
      {...(p.origin === undefined ? {} : { origin: p.origin })}
      onCloseRequest={() => {
        cancelled.current = true;
        setClosing(true);
        return true;
      }}
      onOpenChange={(open) => {
        if (!open) p.onClose();
      }}
    >
      <div className={cx(styles['body'])} data-lazy-dialog={phase.kind}>
        {waiting ? (
          <p className={cx(styles['message'])}>{t('lazy.loading')}</p>
        ) : (
          <p role="alert" className={cx(styles['notice'])}>
            {p.failed}
          </p>
        )}
        <div className={cx(styles['footer'])}>
          {!waiting && (
            <Button
              variant="primary"
              onPress={() => {
                setPhase({ kind: 'loading' });
              }}
            >
              {t('lazy.retry')}
            </Button>
          )}
          <Button slot="close">{t(waiting ? 'lazy.cancel' : 'lazy.close')}</Button>
        </div>
      </div>
    </ModalDialog>
  );
}
