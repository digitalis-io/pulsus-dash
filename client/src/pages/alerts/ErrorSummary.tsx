/**
 * The rule editor's error summary (#528 §4.4, §4.5): one `alert`, focused after a refused save,
 * that lists every problem. A problem with a target (§4.4) is a button that focuses its field; one
 * without (bound variables, filters, the fan-out, the whole spec) is text. The inline message of a
 * targeted field comes from the same list (`errorsByTarget`). `notes` are refusals of the whole rule
 * with no field (#672: a rule managed from its source), listed first as text.
 */
import { forwardRef, useId, type JSX } from 'react';
import type { FieldError } from '../../api/types';
import type { RuleDraft } from '../../alerts/draft';
import { errorMessage, errorTarget, type ErrorTarget } from '../../alerts/fieldErrors';
import { ta, type AlertsMessageId } from '../../alerts/t';
import { Button } from '../../kit/Button';
import { cx } from '../../kit/cx';
import styles from './Alerts.module.css';

/** The `data-target` of a target's element. */
export function targetKey(tg: ErrorTarget): string {
  switch (tg.kind) {
    case 'field':
      return `field:${tg.field}`;
    case 'query':
      return `query:${String(tg.index)}`;
    case 'condition':
      return `condition:${tg.field}`;
    case 'row':
      return `row:${tg.list}:${String(tg.row)}`;
    case 'rows':
      return `rows:${tg.list}`;
    case 'link':
      return `link:${String(tg.index)}`;
    default:
      return tg.kind;
  }
}

const FIELD_LABEL: Readonly<Record<string, AlertsMessageId>> = {
  title: 'alerts.details.name',
  ownerTeam: 'alerts.details.owner',
  interval: 'alerts.condition.interval',
  for: 'alerts.condition.for',
  keepFiringFor: 'alerts.condition.keepFiringFor',
  severity: 'alerts.details.severity',
  noData: 'alerts.condition.noDataPolicy',
  error: 'alerts.condition.errorPolicy',
};

const CONDITION_LABEL: Readonly<Record<string, AlertsMessageId>> = {
  value: 'alerts.condition.value',
  low: 'alerts.condition.low',
  high: 'alerts.condition.high',
  by: 'alerts.condition.by',
  byMode: 'alerts.condition.byMode',
  over: 'alerts.condition.over',
  ref: 'alerts.condition.ref',
  op: 'alerts.condition.op',
  type: 'alerts.condition.type',
  objective: 'alerts.burn.objective',
  windows: 'alerts.burn.windows',
};

/** An SLO burn pair's cell, `windows.<i>.<long|short|factor>`, as its field is labelled. */
function burnCellLabel(field: string): string | null {
  const m = /^windows\.(\d+)\.(long|short|factor)$/.exec(field);
  if (m === null) return null;
  const cell =
    m[2] === 'short'
      ? 'alerts.burn.short'
      : m[2] === 'factor'
        ? 'alerts.burn.factor'
        : 'alerts.burn.long';
  return ta(cell, { n: Number(m[1]) + 1 });
}

/** The visible name of a target, as its field is labelled. */
export function targetLabel(tg: ErrorTarget, d: RuleDraft): string {
  switch (tg.kind) {
    case 'field':
      return ta(FIELD_LABEL[tg.field] ?? 'alerts.details.name');
    case 'tenant':
      return ta('alerts.queries.tenant');
    case 'query': {
      const q = d.queries[tg.index];
      if (q === undefined) return ta('alerts.queries.title');
      return ta(q.kind === 'expression' ? 'alerts.queries.expression' : 'alerts.queries.query', {
        ref: q.ref,
      });
    }
    case 'queries':
      return ta('alerts.queries.title');
    case 'condition':
      return burnCellLabel(tg.field) ?? ta(CONDITION_LABEL[tg.field] ?? 'alerts.condition.title');
    case 'conditionCard':
      return ta('alerts.condition.title');
    case 'row': {
      const n = tg.row + 1;
      if (tg.list === 'labels') return ta('alerts.rows.labelName', { n });
      return ta('alerts.rows.annotationName', { n });
    }
    case 'rows':
      return ta(tg.list === 'labels' ? 'alerts.rows.labels' : 'alerts.rows.annotations');
    case 'link':
      return ta('alerts.boards.link', { n: tg.index + 1 });
    case 'links':
      return ta('alerts.boards.title');
  }
}

/** The first message of each target. */
export function errorsByTarget(errors: readonly FieldError[], d: RuleDraft): Map<string, string> {
  const out = new Map<string, string>();
  for (const e of errors) {
    const tg = errorTarget(e.pointer, d);
    if (tg === null) continue;
    const k = targetKey(tg);
    if (!out.has(k)) out.set(k, errorMessage(e.messageKey));
  }
  return out;
}

/** Focuses the element of `key` inside `root`: itself when focusable, else its first control. */
export function focusTarget(root: HTMLElement | null, key: string): void {
  const el = root?.querySelector<HTMLElement>(`[data-target="${key}"]`) ?? null;
  if (el === null) return;
  const usable = (x: HTMLElement): boolean =>
    x.tabIndex >= 0 && !x.matches(':disabled') && x.closest('[aria-hidden="true"]') === null;
  const controls = [el, ...el.querySelectorAll<HTMLElement>('input, textarea, button, [tabindex]')];
  (controls.find(usable) ?? el).focus();
}

export interface ErrorSummaryProps {
  readonly errors: readonly FieldError[];
  readonly draft: RuleDraft;
  readonly onGo: (key: string) => void;
  readonly notes?: readonly string[];
}

export const ErrorSummary = forwardRef<HTMLDivElement, ErrorSummaryProps>(function ErrorSummary(
  { errors, draft, onGo, notes = [] },
  ref,
): JSX.Element {
  const id = useId();
  const n = notes.length + errors.length;
  return (
    <div
      ref={ref}
      role="alert"
      aria-labelledby={id}
      tabIndex={-1}
      className={cx(styles['summary'])}
      data-error-summary=""
    >
      <h2 id={id} className={cx(styles['summaryTitle'])}>
        {n === 1 ? ta('alerts.summary.one') : ta('alerts.summary.many', { n })}
      </h2>
      <p className={cx(styles['summaryIntro'])}>{ta('alerts.summary.intro')}</p>
      <ul className={cx(styles['summaryList'])}>
        {notes.map((note) => (
          <li key={`note|${note}`} className={cx(styles['summaryText'])}>
            {note}
          </li>
        ))}
        {errors.map((e, i) => {
          const tg = errorTarget(e.pointer, draft);
          const msg = errorMessage(e.messageKey);
          const key = `${e.pointer}|${e.messageKey}|${String(i)}`;
          if (tg === null) {
            return (
              <li key={key} className={cx(styles['summaryText'])}>
                {msg}
              </li>
            );
          }
          return (
            <li key={key}>
              <Button
                variant="ghost"
                className={cx(styles['summaryLink'])}
                onPress={() => {
                  onGo(targetKey(tg));
                }}
              >
                {`${targetLabel(tg, draft)}: ${msg}`}
              </Button>
            </li>
          );
        })}
      </ul>
    </div>
  );
});
