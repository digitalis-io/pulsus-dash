/**
 * The skeleton of the query pages (SRF-093): over all what is asked, with the actions, and the query's text; at the left the
 * lists to pick from, as sections one below the other; at the right the chart over its results. Widths, gaps and order are
 * the same on every page; only the chart's height is its own. With little room the lists are a sheet, which a button opens.
 */
import { useEffect, type JSX, type ReactNode, type Ref } from 'react';
import { Dialog, Heading, Modal, ModalOverlay } from 'react-aria-components';
import { useNarrow } from '../../../explore/query/useNarrow';
import { tw } from '../../../i18n/messages.queryFrame';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { Icon } from '../../../kit/Icon';
import { IconButton } from '../../../kit/IconButton';
import { ContextSummary } from '../../../shell/ContextSummary';
import styles from './frame.module.css';
import { PageSwitch, type QueryPage } from './PageSwitch';
import { QueryBar, type QueryActionsProps } from './QueryActions';

export interface ExplorerLayoutProps {
  readonly page: QueryPage;
  /** The filters that a board gave along. */
  readonly given?: ReactNode;
  /** The name of what is asked, for who doesn't see it. */
  readonly title: string;
  /** What is asked, in controls. */
  readonly asked: ReactNode;
  readonly actions: QueryActionsProps;
  /** The text, and what is said of it. */
  readonly query: ReactNode;
  /** The lists to pick from, each a `Section`; null: this query has none. */
  readonly pick: {
    readonly label: string;
    readonly lists: ReactNode;
    /** As a sheet, whether it is open. */
    readonly isOpen: boolean;
    readonly onOpenChange: (isOpen: boolean) => void;
  } | null;
  /** Another one draws charts and results anew. */
  readonly of: string;
  /** In place of chart and results, as high as it is. */
  readonly whole?: ReactNode;
  readonly chart?: ReactNode;
  /** The chart is what the page is about: it has most of the height. */
  readonly isLarge?: boolean;
  readonly rightRef?: Ref<HTMLDivElement>;
  /** The results. */
  readonly children?: ReactNode;
  /** What stands nowhere: dialogs, live regions. */
  readonly beside?: ReactNode;
}

export function ExplorerLayout({ rightRef, ...p }: ExplorerLayoutProps): JSX.Element {
  const narrow = useNarrow();
  const { pick } = p;
  const isWhole = p.whole != null && p.whole !== false;
  return (
    <div
      className={cx(styles['page'])}
      data-query-page={p.page}
      data-free={isWhole ? '' : undefined}
    >
      <PageSwitch page={p.page} />
      {/* The header says it too. */}
      <div className={cx(styles['srOnly'])}>
        <ContextSummary />
      </div>
      {p.given}
      <section className={cx(styles['query'])} aria-label={p.title} data-query="">
        <QueryBar
          {...p.actions}
          before={
            narrow &&
            pick !== null && (
              <Button
                variant="ghost"
                data-fields-button=""
                onPress={() => {
                  pick.onOpenChange(true);
                }}
              >
                <Icon name="sliders-horizontal" />
                {pick.label}
              </Button>
            )
          }
        >
          {p.asked}
        </QueryBar>
        {p.query}
      </section>
      <div key={p.of} className={cx(styles['parts'])}>
        {pick !== null && !narrow && (
          <aside className={cx(styles['left'])} aria-label={pick.label}>
            {pick.lists}
          </aside>
        )}
        {pick !== null && narrow && (
          <Sheet title={pick.label} isOpen={pick.isOpen} onOpenChange={pick.onOpenChange}>
            {pick.lists}
          </Sheet>
        )}
        <div
          ref={rightRef}
          className={cx(styles['right'])}
          data-large={p.isLarge === true ? '' : undefined}
          data-explorer-results=""
        >
          {isWhole ? (
            p.whole
          ) : (
            <>
              {p.chart}
              {p.children}
            </>
          )}
        </div>
      </div>
      {p.beside}
    </div>
  );
}

/** From the bottom, where there is no room beside the results. */
function Sheet({
  title,
  isOpen,
  onOpenChange,
  children,
}: {
  readonly title: string;
  readonly isOpen: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly children: ReactNode;
}): JSX.Element {
  // A press can take its own button away. Until the focus is back in the sheet, Esc would reach nobody.
  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && document.activeElement === document.body) onOpenChange(false);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [isOpen, onOpenChange]);
  return (
    <ModalOverlay
      isOpen={isOpen}
      onOpenChange={onOpenChange}
      isDismissable
      className={cx(styles['overlay'])}
    >
      <Modal className={cx(styles['sheet'])}>
        <Dialog className={cx(styles['dialog'])} data-sheet="">
          <header className={cx(styles['sheetHead'])}>
            <Heading slot="title" level={2}>
              {title}
            </Heading>
            <IconButton slot="close" icon="x" aria-label={tw('close')} />
          </header>
          <div className={cx(styles['sheetBody'])}>{children}</div>
        </Dialog>
      </Modal>
    </ModalOverlay>
  );
}
