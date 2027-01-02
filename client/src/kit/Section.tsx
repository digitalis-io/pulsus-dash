/**
 * A section's surface (owner decision 2026-12-03): a tray in an identity hue, with its title strip: the arrow where it can be
 * folded, a swatch, the title, a number beside it and what can be done at the right. `BoardSection` has a board's panels in
 * it; on the query pages it has a list to choose from (`isFilled`), which scrolls in the height that the page gives.
 */
import { useId, type HTMLAttributes, type JSX, type ReactNode, type Ref } from 'react';
import { Button } from './Button';
import { cx } from './cx';
import { Icon } from './Icon';
import styles from './Section.module.css';

/** The number of curated section hues (`section-hue-1`…`section-hue-6` in the tokens). */
export const SECTION_HUES = 6;
/** 1 to `SECTION_HUES`; `none`: neutral, for what is over. */
export type SectionHue = number | 'none';

export interface SectionProps extends Omit<
  HTMLAttributes<HTMLElement>,
  'title' | 'className' | 'children' | 'onToggle'
> {
  readonly ref?: Ref<HTMLElement>;
  readonly hue: SectionHue;
  readonly title: ReactNode;
  readonly heading?: 'h2' | 'h3';
  /** Beside the title. */
  readonly count?: ReactNode;
  /** A small button about what `count` says, right behind it. */
  readonly undo?: ReactNode;
  /** At the right of the strip. */
  readonly actions?: ReactNode;
  /**
   * What is new since: said at the right of the strip, as a status. Given, also as `false` while there is none, the strip stays
   * in sight in every browser. Where there is no room for both it takes the place of the title, so nothing below moves.
   */
  readonly news?: ReactNode;
  readonly isFolded?: boolean;
  /** Folds and unfolds it; absent: it has no arrow. */
  readonly onToggle?: () => void;
  readonly isToggleDisabled?: boolean;
  /** Its content fills its height and scrolls by itself. */
  readonly isFilled?: boolean;
  /** … with room around it, as a chart has. */
  readonly isPadded?: boolean;
  /** Below the strip, also of a folded one: what must be seen of it in any case. */
  readonly always?: ReactNode;
  /** That says nothing now: it takes no room, and is there all the same, so that it is heard when it does. */
  readonly isQuiet?: boolean;
  /** On a narrow page the actions go under the title, whole, where they have no room beside it. */
  readonly isWrapped?: boolean;
  /** In a narrow head the title gives way, not the actions. What is in it has to end in an ellipsis. */
  readonly isTitleCut?: boolean;
  /** A field over the title and the actions. */
  readonly over?: ReactNode;
  readonly children?: ReactNode;
}

export function Section({
  hue,
  title,
  heading: H = 'h2',
  count,
  undo,
  actions,
  news,
  isFolded = false,
  onToggle,
  isToggleDisabled = false,
  isFilled = false,
  isPadded = false,
  isWrapped = false,
  isTitleCut = false,
  over,
  always,
  isQuiet = false,
  children,
  ...rest
}: SectionProps): JSX.Element {
  const id = useId();
  const hasAlways = always != null && always !== false;
  const isSlim = isFolded && (!hasAlways || isQuiet);
  const isNews = news != null && news !== false;
  const swatch = <span aria-hidden="true" className={cx(styles['sectionSwatch'])} />;
  return (
    <section
      {...(rest['aria-label'] === undefined ? { 'aria-labelledby': `${id}-heading` } : {})}
      {...rest}
      data-collapsed={isSlim ? '' : undefined}
      data-folded={isFolded ? '' : undefined}
      data-filled={isFilled ? '' : undefined}
      data-padded={isPadded ? '' : undefined}
      data-wrapped={isWrapped ? '' : undefined}
      data-title-cut={isTitleCut ? '' : undefined}
      data-news={news === undefined ? undefined : isNews ? 'some' : 'none'}
      data-hue={hue}
      className={cx(styles['section'])}
    >
      <div className={cx(styles['sectionHeader'])}>
        <div className={cx(styles['sectionBar'])}>
          <H id={`${id}-heading`} className={cx(styles['sectionTitle'])}>
            {onToggle === undefined ? (
              <span className={cx(styles['sectionToggle'], styles['sectionName'])}>
                {swatch}
                {title}
              </span>
            ) : (
              <Button
                variant="ghost"
                aria-expanded={!isFolded}
                aria-controls={`${id}-grid`}
                isDisabled={isToggleDisabled}
                onPress={onToggle}
                className={cx(styles['sectionToggle'])}
              >
                <span className={cx(styles['sectionChevron'])}>
                  <Icon name="chevron-right" />
                </span>
                {swatch}
                {title}
              </Button>
            )}
          </H>
          {count != null && count !== '' && (
            <span className={cx(styles['sectionCount'])}>{count}</span>
          )}
          {undo != null && <div className={cx(styles['sectionUndo'])}>{undo}</div>}
          {actions != null && actions !== false && (
            <div className={cx(styles['sectionActions'])}>{actions}</div>
          )}
          {news !== undefined && (
            <div role="status" className={cx(styles['sectionNews'])}>
              {news}
            </div>
          )}
          {over != null && over !== false && (
            <div className={cx(styles['sectionOver'])}>{over}</div>
          )}
        </div>
      </div>
      {(!isFolded || hasAlways) && (
        <div
          id={`${id}-grid`}
          className={cx(styles['sectionBody'])}
          data-quiet={isSlim ? '' : undefined}
        >
          {always}
          {!isFolded && children}
        </div>
      )}
    </section>
  );
}
