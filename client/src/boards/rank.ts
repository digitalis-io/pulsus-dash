/**
 * Stable top-k on the client (#543; SRF-079, T07-032, ADR-0070). A PromQL `topk`/`bottomk` on a
 * range chart selects one set over the visible range on the server: the client sends `rank` (the
 * statistic) when the panel's kind draws a range, its rank is not `step` and its text may hold a
 * top-k (`mayRank`, permissive: the server decides, and says why it did not in `planned.rank`).
 * The note (`rankNotes`) names the set, or why the query ran per step.
 */
import type { VisOptions } from '../api/types';
import type { PlannedRank, RankStat } from '../data/decode';
import { t } from '../i18n/t';

export type { PlannedRank, RankStat };

/** A query's saved `rankBy` (board spec v28): a statistic, or `step` (PromQL's own, per step). */
export type RankBy = RankStat | 'step';

/** The choices, in the editor's order; mean is the default. */
export const RANK_BY: readonly RankBy[] = ['mean', 'max', 'p95', 'last', 'step'];

/** The kinds that draw a range and rank (a stat, a table and the category kinds never do). */
export const RANKED_KINDS = ['auto', 'line', 'bars', 'heatmap', 'stateTimeline'] as const;

/** A note's entry for one ref: the server's rank, or a source an expression uses (§4.2). */
export type RankEntryRank =
  PlannedRank | { readonly applied: false; readonly reason: 'expression'; readonly expr: string };

export interface RankEntry {
  readonly ref: string;
  readonly rank: RankEntryRank;
}

/** A character of an identifier: a token is never next to one. */
const IDENT = /[A-Za-z0-9_:]/;
const TOKENS = ['topk', 'bottomk'];

/**
 * Whether `text` may hold a top-k: a `topk` or `bottomk` token (any case) outside `"…"`, `'…'` and
 * `` `…` `` strings and `#` comments, whatever its syntax (grouped before or after, nested).
 */
export function mayRank(text: string): boolean {
  let i = 0;
  while (i < text.length) {
    const c = text.charAt(i);
    if (c === '"' || c === "'" || c === '`') {
      let j = i + 1;
      while (j < text.length && text.charAt(j) !== c) {
        j += c !== '`' && text.charAt(j) === '\\' ? 2 : 1;
      }
      i = j + 1;
      continue;
    }
    if (c === '#') {
      const end = text.indexOf('\n', i);
      if (end === -1) return false;
      i = end + 1;
      continue;
    }
    if (IDENT.test(c)) {
      let j = i + 1;
      while (j < text.length && IDENT.test(text.charAt(j))) j++;
      if (TOKENS.includes(text.slice(i, j).toLowerCase())) return true;
      i = j;
      continue;
    }
    i++;
  }
  return false;
}

/** Whether `kind` draws a range and ranks. */
export function rankedKind(kind: string): boolean {
  return (RANKED_KINDS as readonly string[]).includes(kind);
}

/** The `rank` a run sends: the statistic (mean by default), or null to run per step. */
export function rankToSend(
  kind: string,
  rankBy: RankBy | undefined,
  text: string,
  _options?: VisOptions,
): RankStat | null {
  const by = rankBy ?? 'mean';
  return rankedKind(kind) && by !== 'step' && mayRank(text) ? by : null;
}

/** The note of one plan's rank: the set kept, or why the query ran per step. */
export function rankNote(r: PlannedRank): string {
  if (r.applied) {
    return t(r.op === 'topk' ? 'rank.note.top' : 'rank.note.bottom', {
      k: r.k,
      perGroup: r.grouped ? t('rank.note.perGroup') : '',
      stat: t(`rank.stat.${r.by}`),
    });
  }
  switch (r.reason) {
    case 'k':
      return t('rank.note.k');
    case 'shape':
      return t('rank.note.shape');
    case 'too_many':
      return t('rank.note.tooMany', { n: r.series ?? 0 });
  }
}

/**
 * The note's spans, one per entry in ref order: `"{ref}: "` before each when there is more than
 * one, and before an expression's source (it names a ref of a multi-query panel).
 */
export function rankNotes(refs: readonly RankEntry[]): string[] {
  return refs.map(({ ref, rank }) => {
    if (!rank.applied && rank.reason === 'expression') {
      return `${ref}: ${t('rank.note.expression', { expr: rank.expr })}`;
    }
    const text = rankNote(rank);
    return refs.length > 1 ? `${ref}: ${text}` : text;
  });
}
