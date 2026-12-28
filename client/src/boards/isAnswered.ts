import type { PanelRun } from './usePanelRun';

/** `run` shows an answer to what it asks now, and all of it (#888): only that can say "No data". */
export function isAnswered(run: Pick<PanelRun, 'outcome' | 'moved'>): boolean {
  return run.outcome !== null && run.outcome.partial !== true && run.moved !== true;
}
