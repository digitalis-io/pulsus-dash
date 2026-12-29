/**
 * A board table panel's body (T22 §4.7, #414): each ref's own run (a join needs the refs apart)
 * into one table model, the panel's stored options as the grid's state, and the rows as
 * selection sources through the T25 host. In Edit mode a sort, filter, resize, move, hide or
 * freeze writes the panel's `vis.options` (saved with the board), and a header's Rename, Unit,
 * Decimals and Values its `vis.fields` (#888, #423); in View mode a change is the session's only. `Show issues only`
 * is always the session's (T22-023).
 *
 * A row click or Enter selects the row's keys (a joined row's members, a time row its interval)
 * and opens the Inspector on its `tableRow` target; Shift and Ctrl/Cmd select ranges and sets of
 * rows without inspecting (VIZ-042, T25-016).
 */
import { useCallback, useContext, useMemo, useState, type JSX } from 'react';
import type { DataPanelSpec } from '../../api/types';
import type { ColumnPatch } from '../../boards/columnFormat';
import { valuesNow, valuesOfTable } from '../../boards/fieldValues';
import { tableData, type TableRef } from '../../boards/tableData';
import { isAnswered } from '../../boards/isAnswered';
import type { PanelRun } from '../../boards/usePanelRun';
import type { ColumnEditor } from '../../charts/table/TableGrid';
import { TablePanel } from '../../charts/table/TablePanel';
import { errorView } from '../../explore/statusText';
import { t } from '../../i18n/t';
import { useInspector, useSelection } from '../../inspector/host';
import type { InspectorTarget, Selection } from '../../inspector/types';
import { cx } from '../../kit/cx';
import { EmptyState } from '../../kit/EmptyState';
import { NoData } from '../../kit/NoData';
import { useTimeContext } from '../../state/useTimeContext';
import type { FieldInfo } from '../../vis/fields';
import { columnInfos, withFormats } from '../../vis/table/columns';
import { tableRowTarget } from '../../vis/table/rowTarget';
import { tableState, writeOptions, type TableState } from '../../vis/table/tableState';
import type { OnSeriesColour } from './LegendSwatch';
import styles from './Board.module.css';
import { BoardModeContext } from './boardMode';
import { ColumnFormatPopover } from './ColumnFormatPopover';

export interface PanelTableBody {
  readonly panel: DataPanelSpec;
  readonly title: string;
  /** Each ref's own run, in the panel's order. */
  readonly refs: readonly TableRef[];
  /** The panel's run (the merged one): its step names a time row's interval. */
  readonly run: PanelRun;
  /** Writes the panel's `vis` (Edit mode); absent in the preview. */
  readonly onVis?: (id: string, vis: DataPanelSpec['vis']) => void;
  /**
   * Sets a column's name, unit, decimals, mappings and no-value text from its header's menu, in Edit mode and in
   * the editor's preview (#888); absent where the panel can't be edited. False, and nothing is set, when
   * the overrides have no room for it; `check` only asks.
   */
  readonly onColumn?: (
    id: string,
    column: FieldInfo,
    patch: ColumnPatch,
    how: 'set' | 'typing' | 'check',
  ) => boolean;
  /** Sets a series' colour from its swatch in a time chart's legend (T28-004); not a table's. */
  readonly onColour?: OnSeriesColour;
  /** The board is being saved: `onColour` waits. */
  readonly busy?: boolean;
  /** The editor's preview: its columns are edited whatever the mode of the board behind. */
  readonly preview?: boolean;
  /** False in the editor preview: rows select and inspect nothing. */
  readonly inspectorSource: boolean;
  /** The Inspector's inspect (`useChartInspect`); absent without a host. */
  readonly onInspect?: (
    target: InspectorTarget,
    source: 'pointer' | 'keyboard',
    returnFocus: HTMLElement | null,
  ) => void;
}

/** The selection of a set of model rows: their keys and members, or the time rows' span. */
function rowsSelection(
  refs: readonly string[],
  members: readonly (readonly string[] | null)[],
  rows: readonly number[],
  times: Float64Array | undefined,
  stepMs: number,
): Selection | null {
  if (rows.length === 0) return null;
  const first = refs[rows[0] ?? 0] ?? '';
  if (first.startsWith('t:') && times !== undefined) {
    let lo = Infinity;
    let hi = -Infinity;
    for (const r of rows) {
      const at = times[r] ?? NaN;
      if (Number.isNaN(at)) continue;
      lo = Math.min(lo, at);
      hi = Math.max(hi, at + stepMs);
    }
    return Number.isFinite(lo) ? { keys: [], fromMs: lo, toMs: hi } : null;
  }
  const keys = new Set<string>();
  for (const r of rows) {
    const m = members[r];
    if (m === null || m === undefined) keys.add(refs[r] ?? '');
    else for (const k of m) keys.add(k);
  }
  return { keys: [...keys], fromMs: null, toMs: null };
}

export function TablePanelBody({
  panel,
  title,
  refs,
  run,
  onVis,
  onColumn,
  preview = false,
  inspectorSource,
  onInspect,
}: PanelTableBody): JSX.Element {
  const mode = useContext(BoardModeContext);
  const api = useInspector();
  const selection = useSelection();
  const { timeZone, window: win } = useTimeContext();
  const vis = panel.vis;
  const options = vis.options;
  const failed = refs.find((r) => r.run.error !== null && errorView(r.run.error, []) !== null);
  const loading = refs.some((r) => r.run.outcome === null && r.run.blocked === null);
  const { model: base, sources, results } = useMemo(() => tableData(panel, refs), [panel, refs]);
  // The columns' own names and formats over the rows: by value, so an equal draft formats nothing again.
  const formatKey = JSON.stringify([vis.unit, vis.fields, sources]);
  const model = useMemo(
    () => withFormats(base, vis, sources),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `formatKey` holds the other inputs
    [base, formatKey],
  );

  // The stored state, and the session's own changes over it (View mode, Show issues only).
  // Keyed by value: a refresh (a new model of the same fields) keeps the session's changes.
  const storedKey = JSON.stringify([options ?? null, model.fields.map((f) => f.id)]);
  const stored = useMemo(
    () => tableState(options, model.fields),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `storedKey` holds both inputs
    [storedKey],
  );
  const [session, setSession] = useState<{ base: string; s: TableState } | null>(null);
  const [issuesOnly, setIssuesOnly] = useState(false);
  const state: TableState = useMemo(
    () => ({
      ...(session !== null && session.base === storedKey ? session.s : stored),
      issuesOnly,
    }),
    [session, storedKey, stored, issuesOnly],
  );
  const onState = useCallback(
    (s: TableState) => {
      setIssuesOnly(s.issuesOnly);
      if (mode === 'edit' && onVis !== undefined) {
        const next = writeOptions(options, s);
        const rest = Object.fromEntries(
          Object.entries(vis).filter(([k]) => k !== 'options'),
        ) as Omit<typeof vis, 'options'>;
        onVis(panel.id, next === undefined ? rest : { ...rest, options: next });
        return;
      }
      setSession({ base: storedKey, s });
    },
    [mode, onVis, options, vis, panel.id, storedKey],
  );

  const stepMs = run.stepMs ?? 1;
  const { fromMs, toMs } = win;
  const tableWindow = useMemo(() => ({ fromMs, toMs }), [fromMs, toMs]);
  const onPick = useCallback(
    (row: number, source: 'pointer' | 'keyboard', el: HTMLElement) => {
      if (!inspectorSource || onInspect === undefined) return;
      const target = tableRowTarget(model, row, {
        panelId: panel.id,
        title,
        stepMs,
        timeZone,
      });
      onInspect({ type: 'tableRow', target }, source, el);
    },
    [inspectorSource, onInspect, model, panel.id, title, stepMs, timeZone],
  );
  const onSelectRows = useCallback(
    (rows: readonly number[]) => {
      if (!inspectorSource || api === null) return;
      const sel = rowsSelection(model.keys, model.members, rows, model.num.get('Time'), stepMs);
      api.select(sel, { kind: 'tableRow', panelId: panel.id });
    },
    [inspectorSource, api, model, stepMs, panel.id],
  );

  const formatEditor = useCallback<ColumnEditor>(
    ({ field, part, triggerRef, onClose }) => {
      const column = columnInfos(base, sources).find((c) => c.key === field.id);
      if (column === undefined || onColumn === undefined) return null;
      return (
        <ColumnFormatPopover
          vis={vis}
          column={column}
          part={part}
          now={valuesNow(valuesOfTable(base), new Set([column.key]))}
          triggerRef={triggerRef}
          onPatch={(patch, how) => onColumn(panel.id, column, patch, how)}
          onClose={onClose}
        />
      );
    },
    [base, sources, vis, onColumn, panel.id],
  );

  if (failed !== undefined) {
    const ev = errorView(failed.run.error, failed.run.diagnostics);
    return (
      <EmptyState title={t('error.generic')}>
        <p role="alert" className={cx(styles['panelErrorDetail'])}>
          {ev?.text ?? t('error.generic')}
        </p>
      </EmptyState>
    );
  }
  const text = results.map((r) => r.result).find((r) => r.kind === 'string');
  if (model.n === 0) {
    // Before any filter: a table whose filters hide every row keeps its grid, and its filters.
    if (loading || refs.some((r) => r.run.blocked === null && !isAnswered(r.run))) {
      return <p className={cx(styles['message'])}>{t('panel.loading')}</p>;
    }
    // A string is an answer, without a row.
    return text === undefined ? (
      <NoData />
    ) : (
      <p className={cx(styles['message'])}>{t('explore.result.string', { value: text.value })}</p>
    );
  }
  return (
    <div className={cx(styles['tableBody'])} data-table-body="">
      <TablePanel
        model={model}
        state={state}
        onState={onState}
        title={title}
        panelId={panel.id}
        timeZone={timeZone}
        selection={inspectorSource ? selection : null}
        window={tableWindow}
        onPick={onPick}
        onSelectRows={onSelectRows}
        {...((preview || mode === 'edit') && onColumn !== undefined ? { formatEditor } : {})}
      />
    </div>
  );
}
