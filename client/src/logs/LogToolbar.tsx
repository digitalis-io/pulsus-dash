/**
 * The log list's toolbar (plan #66 Part B §3.7; #288, T26-010, T26-025): Filter lines with its
 * count, the order, Wrap lines and the Display menu (with Context lines, #373), in that order. With
 * the patterns route (T26-040, #376) Show (Lines, Patterns) comes first; Patterns replaces the rest
 * with Baseline and Sort (T26-048, T26-051).
 */
import type { JSX, ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { PatternBaseline } from '../api/types';
import { t, type MessageId } from '../i18n/t';
import { Checkbox } from '../kit/Checkbox';
import { cx } from '../kit/cx';
import { SegmentedControl } from '../kit/SegmentedControl';
import { Select } from '../kit/Select';
import { LogDisplayMenu, type LogDisplayMenuProps } from './LogDisplayMenu';
import { LogFilterField } from './LogFilterField';
import { PatternDisplayMenu, type Choice } from './PatternDisplayMenu';
import {
  PATTERN_BASELINE_LABEL,
  PATTERN_BASELINES,
  PATTERN_SORTS,
  type LogMode,
  type PatternSort,
} from './patternMode';
import styles from './LogStream.module.css';

const SORT_LABEL: Readonly<Record<PatternSort, MessageId>> = {
  care: 'logs.patterns.sort.care',
  count: 'logs.patterns.sort.count',
  az: 'logs.patterns.sort.az',
};

/** Show and, in Patterns, Baseline and Sort (T26-040, T26-048, T26-051). */
export interface LogToolbarPatterns {
  readonly mode: LogMode;
  readonly onModeChange: (m: LogMode) => void;
  readonly baseline: PatternBaseline;
  readonly onBaselineChange: (b: PatternBaseline) => void;
  readonly sort: PatternSort;
  readonly onSortChange: (s: PatternSort) => void;
}

export interface LogToolbarProps {
  readonly filterText: string;
  readonly onFilterText: (text: string) => void;
  /** "12 of 3,400", or null without a filter. */
  readonly count: string | null;
  readonly scanning: boolean;
  readonly direction: 'backward' | 'forward';
  readonly onDirectionChange: (d: 'backward' | 'forward') => void;
  readonly wrap: boolean;
  readonly onWrapChange: (wrap: boolean) => void;
  readonly display: LogDisplayMenuProps;
  /** On a phone: two rows, with the order and Wrap lines in the Display menu; Patterns has one, with Baseline and Sort in it. */
  readonly compact?: boolean;
  /** What the page says of the lines, in the same row. */
  readonly status?: ReactNode;
  /** Absent: no Show control (no patterns route), the stream is Lines. */
  readonly patterns?: LogToolbarPatterns;
}

function ShowControl({ p }: { p: LogToolbarPatterns }): JSX.Element {
  return (
    <SegmentedControl
      label={t('logs.show')}
      options={[
        { id: 'lines', label: t('logs.show.lines') },
        { id: 'patterns', label: t('logs.show.patterns') },
      ]}
      value={p.mode}
      onChange={p.onModeChange}
    />
  );
}

function InlineSelect<T extends string>({ c }: { readonly c: Choice<T> }): JSX.Element {
  return (
    <div className={cx(styles['inlineSelect'])}>
      <Select label={t(c.title)} value={c.value} options={c.options} onChange={c.onChange} />
    </div>
  );
}

export function LogToolbar({
  place,
  ...p
}: LogToolbarProps & { readonly place?: HTMLElement | null }): JSX.Element {
  const tools = <Tools {...p} isInHead={place != null} />;
  return place == null ? tools : createPortal(tools, place);
}

function Tools(p: LogToolbarProps & { readonly isInHead: boolean }): JSX.Element {
  const pt = p.patterns;
  if (pt?.mode === 'patterns') {
    const baseline: Choice<PatternBaseline> = {
      title: 'logs.patterns.baseline',
      value: pt.baseline,
      options: PATTERN_BASELINES.map((id) => ({ id, label: t(PATTERN_BASELINE_LABEL[id]) })),
      onChange: pt.onBaselineChange,
    };
    const sort: Choice<PatternSort> = {
      title: 'logs.patterns.sort',
      value: pt.sort,
      options: PATTERN_SORTS.map((id) => ({ id, label: t(SORT_LABEL[id]) })),
      onChange: pt.onSortChange,
    };
    if (p.compact === true) {
      return (
        <div className={cx(styles['toolbar'])} data-log-tools="" data-compact="one">
          <ShowControl p={pt} />
          <PatternDisplayMenu baseline={baseline} sort={sort} />
        </div>
      );
    }
    return (
      <div
        className={cx(styles['toolbar'])}
        data-log-tools=""
        data-in-head={p.isInHead ? '' : undefined}
      >
        <ShowControl p={pt} />
        {p.status}
        <InlineSelect c={baseline} />
        <InlineSelect c={sort} />
      </div>
    );
  }
  const find = (
    <LogFilterField
      value={p.filterText}
      onChange={p.onFilterText}
      count={p.count}
      scanning={p.scanning}
    />
  );
  if (p.compact === true) {
    const { direction, onDirectionChange, wrap, onWrapChange } = p;
    return (
      <div className={cx(styles['toolbar'])} data-log-tools="" data-compact="">
        {pt !== undefined && <ShowControl p={pt} />}
        <LogDisplayMenu
          {...p.display}
          lines={{ direction, onDirectionChange, wrap, onWrapChange }}
        />
        {find}
      </div>
    );
  }
  return (
    <div
      className={cx(styles['toolbar'])}
      data-log-tools=""
      data-in-head={p.isInHead ? '' : undefined}
    >
      {pt !== undefined && <ShowControl p={pt} />}
      {p.status}
      {find}
      <SegmentedControl
        label={t('logs.order')}
        options={[
          { id: 'backward', label: t('logs.order.backward') },
          { id: 'forward', label: t('logs.order.forward') },
        ]}
        value={p.direction}
        onChange={p.onDirectionChange}
      />
      <Checkbox isSelected={p.wrap} onChange={p.onWrapChange}>
        {t('logs.wrap')}
      </Checkbox>
      <LogDisplayMenu {...p.display} />
    </div>
  );
}
