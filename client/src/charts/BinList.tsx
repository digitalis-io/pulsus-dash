/**
 * A histogram's mirror listbox (ADR-0043, T21-015; the bar chart's `BarList` pattern, ADR-0029):
 * visually hidden, one option per bin in value order with its range and count ("1 – 4: 4 values,
 * 66.7 %"; "empty bin" at 0). It is the frame's key target: the engine moves the focus outline on
 * its keys (←/→ bins, ↑/↓ drawn groups, Home/End, Shift+←/→ the brush, Enter/Space), and
 * `aria-activedescendant` names the option of a keyboard hover. `data-escape-ladder` lets Escape
 * reach the T25 ladder (brush → selection → Inspector, T25-007).
 */
import { forwardRef, useMemo } from 'react';
import type { HistogramFrame, HistogramSpec } from '../engine/api';
import { formatValue, type Unit } from '../i18n/format';
import { t } from '../i18n/t';
import { cx } from '../kit/cx';
import { binLabels, binRangeText } from '../vis/transforms/histogram';
import styles from './ChartFrame.module.css';

const NONE: Unit = { kind: 'none' };
const PERCENT: Unit = { kind: 'percentunit' };

export interface BinListProps {
  id: string;
  spec: HistogramSpec;
  frame: HistogramFrame;
  /** The bin of a keyboard hover; null otherwise. */
  active: number | null;
}

/** Each bin's option text: its range and its panel count and share, or "empty bin". */
export function binOptionTexts(f: HistogramFrame, unit: Unit): string[] {
  const k = f.edges.length - 1;
  const labels = binLabels(f.edges, unit);
  const drawable = f.coverage.drawable;
  const out: string[] = [];
  for (let i = 0; i < k; i++) {
    let n = 0;
    for (let g = 0; g < f.groups.length; g++) n += f.counts[g * k + i] ?? 0;
    const range = binRangeText(f, labels, i);
    out.push(
      n === 0
        ? t('hist.option.empty', { range })
        : t('hist.option', {
            range,
            count: formatValue(n, NONE),
            share: formatValue(drawable > 0 ? n / drawable : 0, PERCENT),
          }),
    );
  }
  return out;
}

export const BinList = forwardRef<HTMLDivElement, BinListProps>(function BinList(
  { id, spec, frame, active },
  ref,
) {
  const texts = useMemo(() => binOptionTexts(frame, spec.unit), [frame, spec.unit]);
  return (
    <div
      ref={ref}
      id={id}
      role="listbox"
      tabIndex={0}
      aria-label={t('hist.list.label', { title: spec.title, count: texts.length })}
      {...(active === null || texts[active] === undefined
        ? {}
        : { 'aria-activedescendant': `${id}-${String(active)}` })}
      className={cx(styles['srOnly'])}
      data-escape-ladder=""
      data-bin-list=""
    >
      {texts.map((text, i) => (
        <div
          key={i}
          id={`${id}-${String(i)}`}
          role="option"
          aria-selected={active === i}
          data-bin={i}
        >
          {text}
        </div>
      ))}
    </div>
  );
});
