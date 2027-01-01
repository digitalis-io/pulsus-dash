/** The map as two tables (T22-013): its boxes, and its calls. They say all that the picture does, joined boxes one by one. */
import { useMemo, useState, type JSX } from 'react';
import type { TraceAttribute } from '../../../api/traces';
import { PanelTable, type TableView } from '../../../charts/PanelTable';
import { count, tm } from '../../../i18n/messages.tracesMap';
import { cx } from '../../../kit/cx';
import { SegmentedControl } from '../../../kit/SegmentedControl';
import { took } from '../../../traces/draw/took';
import { byNeed, isBad, isMaybe, type MapData } from './boxes';
import { columnWords, nameOf, percent, rateWords, timesWords, waitWords } from './words';
import { attributeWords } from '../one/words';
import type { Chosen } from './Stage';
import styles from './MapPage.module.css';

const SEP = '\u0000';

export function MapTable(p: {
  readonly data: MapData;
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
        tm('facts.p95'),
        tm('facts.usual'),
        tm('table.state'),
      ],
      rows: [...data.boxes].sort(byNeed).map((b) => ({
        key: b.key,
        drawn: true,
        cells: [
          names.get(b.key) ?? '',
          columnWords({ tier: b.tier, andMore: false }),
          rateWords(b.rate),
          `${percent(b.failed)} %`,
          b.p95 === null ? '' : took(b.p95),
          b.times === null ? '' : tm('box.times', { n: timesWords(b.times) }),
          [
            b.look !== null
              ? tm(`state.${b.look}`)
              : b.seen !== null
                ? tm('state.seen')
                : b.few
                  ? tm('state.few')
                  : isMaybe(b)
                    ? tm('state.untold')
                    : '',
            b.recorded ? '' : tm('key.outside'),
            b.gone ? tm('box.gone') : '',
          ]
            .filter((x) => x !== '')
            .join(', '),
        ],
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
          title={tm(what === 'boxes' ? 'table.boxes' : 'table.calls')}
          caption={tm('table.n', { n: count(rows.rows.length) })}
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
