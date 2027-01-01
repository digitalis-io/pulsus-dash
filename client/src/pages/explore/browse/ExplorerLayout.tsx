/**
 * The skeleton of the query pages (SRF-093): over all what is asked, with the actions, and the query's text; at the left the
 * lists to pick from, as sections one below the other; at the right the chart over its results. Widths, gaps and order are
 * the same on every page; only the chart's height is its own. With little room the lists are a sheet, which a button opens.
 */
import type { JSX, ReactNode, Ref } from 'react';
import { useNarrow } from '../../../explore/query/useNarrow';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { Icon } from '../../../kit/Icon';
import { ContextSummary } from '../../../shell/ContextSummary';
import styles from './frame.module.css';
import { PageSwitch, type QueryPage } from './PageSwitch';
import { QueryBar, type QueryActionsProps } from './QueryActions';
import { Sheet } from './Sheet';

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
