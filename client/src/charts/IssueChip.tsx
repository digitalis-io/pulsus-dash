/** The T22-023 issue chip (#414): a stub until the implementation. */
import type { JSX } from 'react';
import type { ThresholdState } from '../engine/api';
import type { IssueCounts } from '../vis/issues';

export interface IssueChipProps {
  readonly counts: IssueCounts | null;
  readonly onFocusWorst: (state: ThresholdState) => void;
  readonly issuesOnly?: boolean;
  readonly onIssuesOnly?: (on: boolean) => void;
}
export function IssueChip(p: IssueChipProps): JSX.Element | null {
  void p;
  return <span>stub</span>;
}
