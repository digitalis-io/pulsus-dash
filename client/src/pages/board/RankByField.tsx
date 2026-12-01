/**
 * The panel editor's Rank series by (#543; SRF-079): a PromQL query's stable top-k statistic,
 * shown when its text may hold a top-k and the panel's kind ranks (`mayRank`, `rankedKind`). Mean,
 * the default, writes no key; Per step keeps PromQL's own per-step top-k. Hidden, the saved value
 * is kept.
 */
import type { JSX } from 'react';
import { mayRank, RANK_BY, rankedKind, type RankBy } from '../../boards/rank';
import { t } from '../../i18n/t';
import { Select } from '../../kit/Select';

export interface RankByFieldProps {
  /** The panel's vis kind. */
  readonly kind: string;
  /** The query's text (the draft's). */
  readonly text: string;
  /** The saved rankBy; absent = mean. */
  readonly value: RankBy | undefined;
  readonly readOnly: boolean;
  /** The new rankBy; undefined removes the key (mean). */
  readonly onChange: (rankBy: RankBy | undefined) => void;
  /** The field's name; default `Rank series by`. */
  readonly label?: string;
}

export function RankByField(p: RankByFieldProps): JSX.Element | null {
  if (!rankedKind(p.kind) || !mayRank(p.text)) return null;
  return (
    <Select
      label={p.label ?? t('rank.label')}
      value={p.value ?? 'mean'}
      options={RANK_BY.map((id) => ({ id, label: t(`rank.${id}`) }))}
      onChange={(v) => {
        p.onChange(v === 'mean' ? undefined : v);
      }}
      isDisabled={p.readOnly}
    />
  );
}
