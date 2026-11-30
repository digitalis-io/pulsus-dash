/**
 * The panel header's title row: the title, the unit subtitle, a stat's state tag (#282 Part 2a
 * §4.4) and the notices. The title gets the space first: when it would be cut, the tag shrinks to
 * its glyph (its word and a grid's problem counts stay for assistive technology only), and the
 * title is cut only when it does not fit even then, with its full text as a tooltip. A wider
 * header brings the word back once it fits again.
 */
import { useCallback, useLayoutEffect, useRef, useState, type JSX, type ReactNode } from 'react';
import { t } from '../../i18n/t';
import { cx } from '../../kit/cx';
import { StateGlyph } from '../../kit/StateGlyph';
import type { State } from '../../theme/stateEncoding';
import styles from './Board.module.css';

export interface PanelTitlesProps {
  /** `h3` on the board, `p` in the editor's preview. */
  readonly heading: 'h3' | 'p';
  readonly id?: string;
  readonly title: string;
  readonly untitled: boolean;
  readonly unit: string | null;
  /** The stat's worst state; null: no tag. */
  readonly state: State | null;
  /** A grid's problem counts after the tag (T22-023 (b)). */
  readonly issues: string | null;
  /** Extra attributes of the title (the preview's `data-preview-title`). */
  readonly titleData?: Readonly<Record<`data-${string}`, string>>;
  readonly children?: ReactNode;
}

/** Whether the row's tag is compact, and whether the title is cut, from its measures. */
interface Fit {
  readonly compact: boolean;
  readonly cut: boolean;
}

function gapOf(el: HTMLElement): number {
  const g = Number.parseFloat(getComputedStyle(el).columnGap);
  return Number.isFinite(g) ? g : 0;
}

export function PanelTitles(p: PanelTitlesProps): JSX.Element {
  const rowRef = useRef<HTMLDivElement>(null);
  const titleRef = useRef<HTMLHeadingElement & HTMLParagraphElement>(null);
  const chipRef = useRef<HTMLSpanElement>(null);
  /** The tag's width with its word, measured before it shrank. */
  const fullChip = useRef(0);
  const [fit, setFit] = useState<Fit>({ compact: false, cut: false });

  const measure = useCallback(() => {
    const row = rowRef.current;
    const h = titleRef.current;
    if (row === null || h === null) return;
    const chip = chipRef.current;
    setFit((was) => {
      const over = h.scrollWidth - h.clientWidth;
      let compact = was.compact;
      if (chip === null) compact = false;
      else if (!compact && over > 0) {
        fullChip.current = chip.offsetWidth;
        compact = true;
      } else if (compact) {
        const kids = [...row.children] as HTMLElement[];
        const used = kids.reduce((s, k) => s + k.offsetWidth, 0) + gapOf(row) * (kids.length - 1);
        const free = row.clientWidth - used;
        if (over + (fullChip.current - chip.offsetWidth) <= free) compact = false;
      }
      const cut = compact === was.compact ? over > 0 : was.cut;
      return compact === was.compact && cut === was.cut ? was : { compact, cut };
    });
  }, []);

  // After every render (a new title, unit or tag) and on every resize of the row.
  useLayoutEffect(measure);
  useLayoutEffect(() => {
    const row = rowRef.current;
    if (row === null || typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(measure);
    ro.observe(row);
    return () => {
      ro.disconnect();
    };
  }, [measure]);

  const H = p.heading;
  return (
    <div ref={rowRef} className={cx(styles['titles'])} data-panel-titles="">
      <H
        ref={titleRef}
        {...(p.id === undefined ? {} : { id: p.id })}
        className={cx(styles['title'], p.untitled ? styles['untitled'] : undefined)}
        data-panel-title=""
        {...(fit.cut ? { title: p.title } : {})}
        {...p.titleData}
      >
        {p.title}
      </H>
      {p.unit !== null && (
        <p className={cx(styles['unit'])} data-panel-unit="">
          {t('panel.unit', { unit: p.unit })}
        </p>
      )}
      {p.state !== null && (
        <span
          ref={chipRef}
          className={cx(styles['statChip'])}
          data-stat-chip=""
          data-state={p.state}
          {...(fit.compact ? { 'data-compact': '' } : {})}
        >
          <StateGlyph state={p.state} variant="tag" compact={fit.compact} />
          {p.issues !== null && !fit.compact && (
            <span className={cx(styles['statIssuesText'])} data-stat-issues="">
              {p.issues}
            </span>
          )}
        </span>
      )}
      {p.children}
    </div>
  );
}
