/**
 * A panel: the card, header and body that a board's panels have (`PanelFrame`, whose styles compose these), around what a page
 * draws itself.
 */
import { useId, type HTMLAttributes, type JSX, type ReactNode, type Ref } from 'react';
import { cx } from './cx';
import styles from './Panel.module.css';

export interface PanelProps extends Omit<
  HTMLAttributes<HTMLElement>,
  'title' | 'about' | 'className' | 'children'
> {
  readonly ref?: Ref<HTMLElement>;
  readonly title: string;
  /** Beside the title, muted: a unit or how many. */
  readonly about?: ReactNode;
  /** At the right, always in sight. */
  readonly tools?: ReactNode;
  readonly children: ReactNode;
}

export function Panel({ title, about, tools, children, ...rest }: PanelProps): JSX.Element {
  const id = useId();
  return (
    <section
      {...(rest['aria-label'] === undefined ? { 'aria-labelledby': id } : {})}
      {...rest}
      className={cx(styles['panel'])}
    >
      <div className={cx(styles['panelHeader'])}>
        <div className={cx(styles['titles'])}>
          <h2 id={id} className={cx(styles['title'])}>
            {title}
          </h2>
          {about != null && about !== false && <span className={cx(styles['unit'])}>{about}</span>}
        </div>
        {tools != null && tools !== false && (
          <div className={cx(styles['tools'])} data-stay="">
            {tools}
          </div>
        )}
      </div>
      <div className={cx(styles['body'])}>{children}</div>
    </section>
  );
}
