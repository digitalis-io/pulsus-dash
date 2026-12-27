/**
 * A board table panel's body (T22 §4.7, #414): each ref's own run (a join needs the refs apart)
 * into one table model, the panel's stored options as the grid's state, and the rows as
 * selection sources through the T25 host. In Edit mode a sort, filter, resize, move, hide or
 * freeze writes the panel's `vis.options` (saved with the board); in View mode it is the
 * session's only. `Show issues only` is always the session's (T22-023).
 *
 * A row click or Enter selects the row's keys (a joined row's members, a time row its interval)
 * and opens the Inspector on its `tableRow` target; Shift and Ctrl/Cmd select ranges and sets of
 * rows without inspecting (VIZ-042, T25-016).
 */
import { useCallback, useContext, useMemo, useState, type JSX } from 'react';
import type { DataPanelSpec } from '../../api/types';
import { panelQueries, type QueryRef } from '../../boards/panelQueries';
import { isAnswered } from '../../boards/isAnswered';
import type { PanelRun } from '../../boards/usePanelRun';
import { TablePanel } from '../../charts/table/TablePanel';
import { errorView } from '../../explore/statusText';
import { t } from '../../i18n/t';
import { useInspector, useSelection } from '../../inspector/host';
import type { InspectorTarget, Selection } from '../../inspector/types';
import { cx } from '../../kit/cx';
import { EmptyState } from '../../kit/EmptyState';
import { NoData } from '../../kit/NoData';
import { useTimeContext } from '../../state/useTimeContext';
import { tableModel, type RefResult } from '../../vis/table/model';
import { tableRowTarget } from '../../vis/table/rowTarget';
import {
  modelOptions,
  tableState,
  writeOptions,
  type TableState,
} from '../../vis/table/tableState';
import { panelUnits } from '../../vis/units';
import styles from './Board.module.css';
import { BoardModeContext } from './boardMode';

const resultIds = new WeakMap<object, number>();
let nextResultId = 1;

/** A stable number per result object (the model cache's key). */
function resultId(r: object): number {
  let id = resultIds.get(r);
  if (id === undefined) {
    id = nextResultId++;
    resultIds.set(r, id);
  }
  return id;
}

export interface PanelTableBody {
  readonly panel: DataPanelSpec;
  readonly title: string;
  /** Each ref's own run, in the panel's order. */
  readonly refs: readonly { readonly ref: QueryRef; readonly run: PanelRun }[];
  /** The panel's run (the merged one): its step names a time row's interval. */
  readonly run: PanelRun;
  /** Writes the panel's `vis` (Edit mode); absent in the preview. */
  readonly onVis?: (id: string, vis: DataPanelSpec['vis']) => void;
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
  inspectorSource,
  onInspect,
}: PanelTableBody): JSX.Element {
  const mode = useContext(BoardModeContext);
  const api = useInspector();
  const selection = useSelection();
  const { timeZone, window: win } = useTimeContext();
  const vis = panel.vis;
  const options = vis.options;
  const legends = useMemo(
    () => new Map(panelQueries(panel).map((q) => [q.ref, q.legendFormat ?? null])),
    [panel],
  );
  const failed = refs.find((r) => r.run.error !== null && errorView(r.run.error, []) !== null);
  const loading = refs.some((r) => r.run.outcome === null && r.run.blocked === null);
  const rated = refs.some((r) => r.run.outcome?.planned.rateApplied === true);
  const unit = panelUnits(vis, 'line', rated).value;
  const thresholds = vis.thresholds ?? null;
  const legendFormat = vis.legendFormat ?? null;
  const results: RefResult[] = refs.flatMap((r) => {
    const o = r.run.outcome;
    return o === null
      ? []
      : [{ ref: r.ref, legendFormat: legends.get(r.ref) ?? null, result: o.result }];
  });
  // The model is cached on the results' identities and every other input's value.
  const key = JSON.stringify([
    results.map((r) => [r.ref, r.legendFormat, resultId(r.result)]),
    modelOptions(options),
    unit,
    thresholds,
    legendFormat,
  ]);
  const model = useMemo(
    () => tableModel(results, null, modelOptions(options), { unit, thresholds, legendFormat }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `key` holds every input
    [key],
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
  if (model.n === 0 && text !== undefined) {
    // A string is an answer, without a row.
    return (
      <p className={cx(styles['message'])}>{t('explore.result.string', { value: text.value })}</p>
    );
  }
  if (model.n === 0) {
    // Before any filter: a table whose filters hide every row keeps its grid, and its filters.
    return loading || refs.some((r) => r.run.blocked === null && !isAnswered(r.run)) ? (
      <p className={cx(styles['message'])}>{t('panel.loading')}</p>
    ) : (
      <NoData />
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
      />
    </div>
  );
}
