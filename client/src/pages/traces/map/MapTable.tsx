/** The map as two tables (T22-013): its boxes, and its calls. They say all that the picture does, joined boxes one by one. */
import { useMemo, useState, type JSX } from 'react';
import type { TraceAttribute } from '../../../api/traces';
import { PanelTable, type TableView } from '../../../charts/PanelTable';
import { count, tm } from '../../../i18n/messages.tracesMap';
import { cx } from '../../../kit/cx';
import { SegmentedControl } from '../../../kit/SegmentedControl';
import { took } from '../../../traces/draw/took';
import { LEAST } from '../needs';
import { byNeed, isBad, type MapBox, type MapData } from './boxes';
import {
  columnWords,
  nameOf,
  percent,
  rateWords,
  stateParts,
  timesWords,
  waitWords,
} from './words';
import { attributeWords } from '../one/words';
import type { Chosen } from './Stage';
import styles from './MapPage.module.css';

const SEP = '\u0000';

/** What the table says of a box. */
export const boxCells = (b: MapBox, by: TraceAttribute): readonly string[] => [
  nameOf(b, by),
  columnWords({ tier: b.tier, andMore: false }),
  rateWords(b.rate),
  `${percent(b.failed)} %`,
  b.usual === null ? '' : `${percent(b.usual.failed)} %`,
  b.p95 === null ? '' : took(b.p95),
  b.times === null ? '' : tm('box.times', { n: timesWords(b.times) }),
  [
    ...stateParts(b),
    b.few || (b.seen !== null && b.seen.count < LEAST) ? tm('state.few') : '',
    b.recorded ? '' : tm('key.outside'),
  ]
    .filter((x) => x !== '')
    .join(', '),
];

export function MapTable(p: {
  readonly data: MapData;
  /** From how many requests it is counted so far; null: from all that are. */
  readonly part: number | null;
  readonly by: TraceAttribute;
  readonly chosen: Chosen;
  readonly onBox: (key: string) => void;
  readonly onLine: (from: string, to: string) => void;
  readonly onClose: () => void;
}): JSX.Element {
  const { data, by, chosen } = p;
  const [what, setWhat] = useState<'boxes' | 'calls'>(chosen.into === null ? 'boxes' : 'calls');
  const names = useMemo(() => new Map(data.boxes.map((b) => [b.key, nameOf(b, by)])), [data, by]);
  const rows = useMemo<TableView>(() => {
    if (what === 'calls')
      return {
        columns: [
          tm('table.from'),
          tm('table.to'),
          tm('table.calls.s'),
          tm('facts.failed'),
          tm('table.waits'),
          tm('table.state'),
        ],
        rows: [...data.lines]
          .sort((a, b) => b.count - a.count)
          .map((l) => ({
            key: l.from + SEP + l.to,
            drawn: true,
            cells: [
              names.get(l.from) ?? '',
              names.get(l.to) ?? '',
              rateWords(l.rate),
              `${percent(l.failed)} %`,
              waitWords(l),
              isBad(l) ? tm('state.failed') : '',
            ],
          })),
      };
    return {
      columns: [
        attributeWords(by),
        tm('table.column'),
        tm('table.calls.s'),
        tm('facts.failed'),
        tm('table.failed.usual'),
        tm('facts.p95'),
        tm('facts.usual'),
        tm('table.state'),
      ],
      rows: [...data.boxes].sort(byNeed).map((b) => ({
        key: b.key,
        drawn: true,
        cells: boxCells(b, by),
      })),
    };
  }, [what, data, by, names]);
  const selected = useMemo(
    () =>
      new Set(
        chosen.key === null
          ? []
          : [chosen.into === null ? chosen.key : chosen.key + SEP + chosen.into],
      ),
    [chosen],
  );
  const title = tm(what === 'boxes' ? 'table.boxes' : 'table.calls');
  return (
    <div className={cx(styles['stage'], styles['table'])} data-map-table="">
      <SegmentedControl
        label={tm('table')}
        options={[
          { id: 'boxes', label: tm('table.boxes') },
          { id: 'calls', label: tm('table.calls') },
        ]}
        value={what}
        onChange={setWhat}
      />
      <div>
        <PanelTable
          key={what}
          rows={rows}
          // It is the name of the file, too.
          title={p.part === null ? title : tm('table.part', { what: title })}
          caption={
            p.part === null
              ? tm('table.n', { n: count(rows.rows.length) })
              : tm('table.n.part', { n: count(rows.rows.length), of: count(p.part) })
          }
          closeLabel={tm('table.close')}
          selected={selected}
          onRow={(key) => {
            const [from = '', to] = key.split(SEP);
            if (to === undefined) p.onBox(from);
            else p.onLine(from, to);
          }}
          onClose={p.onClose}
        />
      </div>
    </div>
  );
}
