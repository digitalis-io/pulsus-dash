/**
 * The panel editor's stat options (#292): Query type, Range (a range query reduced to the value,
 * with its sparkline; the default) or Instant (one instant query at the end of the time range, no
 * sparkline). Instant is stored as `options.queryType`; Range removes the key, and the `options`
 * member when nothing else is left.
 */
import type { JSX } from 'react';
import type { DataPanelSpec, VisOptions } from '../../api/types';
import { t } from '../../i18n/t';
import { cx } from '../../kit/cx';
import { SegmentedControl } from '../../kit/SegmentedControl';
import styles from './Board.module.css';

type Vis = DataPanelSpec['vis'];
type QueryType = NonNullable<VisOptions['queryType']>;

/** `vis` with `queryType` set, or removed (then `options` when it is left empty). */
function withQueryType(vis: Vis, q: QueryType): Vis {
  const { options, ...rest } = vis;
  const kept = Object.entries(options ?? {}).filter(([k]) => k !== 'queryType');
  const next: VisOptions = Object.fromEntries(q === 'range' ? kept : [...kept, ['queryType', q]]);
  return Object.keys(next).length === 0 ? rest : { ...rest, options: next };
}

export function StatOptionsField({
  vis,
  errorAt,
  readOnly,
  onVis,
}: {
  readonly vis: Vis;
  /** The error under `…/vis/options/<key>`, or null. */
  readonly errorAt: (key: string) => string | null;
  readonly readOnly: boolean;
  readonly onVis: (next: Vis) => void;
}): JSX.Element {
  const q: QueryType = vis.options?.queryType ?? 'range';
  const error = errorAt('queryType');
  return (
    <div className={cx(styles['unitField'])} data-stat-options="">
      <SegmentedControl<QueryType>
        label={t('editor.stat.queryType')}
        options={[
          { id: 'range', label: t('editor.stat.queryType.range') },
          { id: 'instant', label: t('editor.stat.queryType.instant') },
        ]}
        value={q}
        onChange={(next) => {
          onVis(withQueryType(vis, next));
        }}
        isDisabled={readOnly}
      />
      <p className={cx(styles['unitHint'])}>
        {t(
          q === 'instant'
            ? 'editor.stat.queryType.hint.instant'
            : 'editor.stat.queryType.hint.range',
        )}
      </p>
      {error !== null && <p className={cx(styles['optionsError'])}>{error}</p>}
    </div>
  );
}
