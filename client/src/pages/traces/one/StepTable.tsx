/** The steps of a trace as a table, as they called each other (T23-042): the same as the lanes, in words. */
import { useMemo, type JSX } from 'react';
import { PanelTable, type TableView } from '../../../charts/PanelTable';
import { count, to } from '../../../i18n/messages.tracesOne';
import { cx } from '../../../kit/cx';
import type { Scene } from '../../../traces/draw/scene';
import { moment, took } from '../../../traces/draw/took';
import { FAILED } from '../../../traces/read/protocol';
import { oddities } from './StepTip';
import { attributeWords, isName, ownWords, placeOfStep, stepName } from './words';
import styles from './OnePage.module.css';

/** A row says its words when it is shown: of 100,000 few are. */
class Row {
  readonly drawn = true;
  readonly key: string;

  constructor(
    private readonly scene: Scene,
    private readonly i: number,
  ) {
    this.key = String(i);
  }

  get cells(): readonly string[] {
    const { scene, i } = this;
    const { cols, facts } = scene;
    const start = cols.start[i] ?? 0;
    const held = facts.held[i] ?? 0;
    const state = [...(cols.status[i] === FAILED ? [to('tip.failed')] : []), ...oddities(scene, i)];
    const place = placeOfStep(scene, i);
    return [
      stepName(scene, i),
      ...(place === null ? [] : [place]),
      moment(start, cols.length / 1000),
      took((cols.end[i] ?? 0) - start),
      ownWords(facts.own[i]),
      held > 0 ? took(held) : '',
      state.join('. '),
    ];
  }
}

export function StepTable(p: {
  readonly scene: Scene;
  readonly selected: number;
  readonly onStep: (i: number) => void;
  readonly onClose: () => void;
}): JSX.Element {
  const { scene, selected } = p;
  const rows = useMemo<TableView>(
    () => ({
      columns: [
        to('table.step'),
        ...(isName(scene.facts.by) ? [] : [attributeWords(scene.facts.by)]),
        to('table.began'),
        to('table.took'),
        to('table.own'),
        to('table.held'),
        to('table.state'),
      ],
      rows: Array.from({ length: scene.cols.n }, (_, i) => new Row(scene, i)),
    }),
    [scene],
  );
  const chosen = useMemo(() => new Set([String(selected)]), [selected]);
  return (
    <div className={cx(styles['stage'], styles['table'])} data-trace-table="">
      <div>
        <PanelTable
          rows={rows}
          title={to('table.title')}
          caption={to('table.caption', { n: count(scene.cols.n) })}
          closeLabel={to('table.close')}
          selected={chosen}
          onRow={(key) => {
            p.onStep(Number(key));
          }}
          onClose={p.onClose}
        />
      </div>
    </div>
  );
}
