/**
 * The issue chip of T22-023 (VIZ-102; #414), shared by every T22 kind: `■ 3 failing · ◉ 1
 * degraded · ◐ 2 watch`, worst first, zero counts left out, each glyph in its state's text colour.
 * It is a button that goes to the first worst mark or row (the kind focuses it and scrolls to it).
 * A table or bar gauge adds `Show issues only`, a toggle the kind applies as a session filter.
 * Without thresholds (null counts) or with nothing non-OK, nothing renders. In forced colours the
 * chip is `CanvasText` and keeps its glyphs.
 */
import type { JSX } from 'react';
import type { ThresholdState } from '../engine/api';
import { t } from '../i18n/t';
import { Button } from '../kit/Button';
import { cx } from '../kit/cx';
import { StateEncoding } from '../theme/stateEncoding';
import { issueLabel, issueParts, worstIssue, type IssueCounts } from '../vis/issues';
import styles from './IssueChip.module.css';

export interface IssueChipProps {
  readonly counts: IssueCounts | null;
  /** Go to the first mark or row of `state` (the worst with a count). */
  readonly onFocusWorst: (state: ThresholdState) => void;
  /** With `onIssuesOnly`: the `Show issues only` toggle (a table, a bar gauge). */
  readonly issuesOnly?: boolean;
  readonly onIssuesOnly?: (on: boolean) => void;
}

export function IssueChip({
  counts,
  onFocusWorst,
  issuesOnly = false,
  onIssuesOnly,
}: IssueChipProps): JSX.Element | null {
  const parts = issueParts(counts);
  const worst = worstIssue(counts);
  if (worst === null) return null;
  return (
    <div className={cx(styles['root'])} data-issue-chip="">
      <Button
        variant="ghost"
        className={cx(styles['chip'])}
        aria-label={t('issues.goTo', {
          counts: issueLabel(counts),
          state: t(`issues.state.${worst}`),
        })}
        onPress={() => {
          onFocusWorst(worst);
        }}
      >
        {parts.map((p, i) => (
          <span key={p.state} className={cx(styles['part'])}>
            {i > 0 && (
              <span className={cx(styles['sep'])} aria-hidden="true">
                {' · '}
              </span>
            )}
            <span
              className={cx(styles['glyph'], StateEncoding[p.state].className)}
              aria-hidden="true"
            >
              {p.glyph}
            </span>{' '}
            {t('issues.part', { n: p.n, state: t(`issues.state.${p.state}`) })}
          </span>
        ))}
      </Button>
      {onIssuesOnly !== undefined && (
        <Button
          variant="ghost"
          className={cx(styles['toggle'])}
          aria-pressed={issuesOnly}
          onPress={() => {
            onIssuesOnly(!issuesOnly);
          }}
        >
          {t('issues.only')}
        </Button>
      )}
    </div>
  );
}
