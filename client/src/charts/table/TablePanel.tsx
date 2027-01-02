/**
 * The table panel (T22 §4.7.3, §4.7.4, T22-023, T22-026; VIZ-041, VIZ-042, VIZ-102; #414): a DOM
 * grid up to 10 000 rows over one table model. The toolbar holds the caption `<shown> of <n>
 * rows`, the issue chip with `Show issues only`, `Columns` (every field with a checkbox, Alt+↑/↓
 * moves) and the table actions (`Copy as TSV`, `Export CSV`). The grid (`TableGrid`) sorts,
 * filters, resizes, reorders, hides and freezes columns, and its rows are selection sources.
 *
 * The view runs on the main thread up to 2 000 rows and in the panel's table worker above
 * (`runTableView`); a pending worker view keeps the last one shown. The model and the cell
 * renderer are this component's only inputs of data: the GPU grid (#419) and the 3D column field
 * (#420) take the same model, state and view.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type JSX, useId } from 'react';
import { DialogTrigger, MenuTrigger } from 'react-aria-components';
import type { ThresholdState, TimeWindow } from '../../engine/api';
import type { Selection } from '../../inspector/types';
import { t } from '../../i18n/t';
import { Checkbox } from '../../kit/Checkbox';
import { cx } from '../../kit/cx';
import { IconButton } from '../../kit/IconButton';
import { Menu, MenuItem } from '../../kit/Menu';
import { Popover } from '../../kit/Popover';
import { Button } from '../../kit/Button';
import { Dialog } from '../../kit/Dialog';
import { firstIssue, tableIssues } from '../../vis/issues';
import { csvFileName } from '../../vis/reduce';
import type { TableModel } from '../../vis/table/model';
import { tableCsv, tableTsv } from '../../vis/table/tableExport';
import {
  moveColumn,
  queryOf,
  setHidden,
  visibleColumns,
  type TableState,
} from '../../vis/table/tableState';
import { tableViewHere, viewFor, type TableQuery, type View } from '../../vis/table/view';
import { disposeTableView, runTableView } from '../../vis/table/viewClient';
import { IssueChip } from '../IssueChip';
import { renderCell, type CellRenderer } from './cells';
import { TableGrid, type ColumnEditor, type TableGridHandle } from './TableGrid';
import styles from './TablePanel.module.css';

export interface TablePanelProps {
  readonly model: TableModel;
  readonly state: TableState;
  readonly onState: (s: TableState) => void;
  /** The grid's accessible name: the panel title. */
  readonly title: string;
  /** The board's zone, for time cells. */
  readonly timeZone: string;
  /** The page selection: matching rows are highlighted (T22-026). */
  readonly selection: Selection | null;
  /** The Context window, for a link cell's `${__from}` and `${__to}`. */
  readonly window?: TimeWindow | null;
  /** 28 px rows, or 24 px in compact density. */
  readonly density?: 'comfortable' | 'compact';
  /** A row was chosen (click, Enter): select its keys and inspect it. */
  readonly onPick?: (row: number, source: 'pointer' | 'keyboard', el: HTMLElement) => void;
  /** A range (Shift) or a toggled set (Ctrl/Cmd) of rows: select their keys. */
  readonly onSelectRows?: (rows: readonly number[]) => void;
  /** Where the table is edited: the editor of a column's name and format, at its header. */
  readonly formatEditor?: ColumnEditor;
  /** The cell renderer; default the DOM's (`cells.tsx`). */
  readonly renderCell?: CellRenderer;
}

const COUNT = new Intl.NumberFormat('en-GB');
/** How long Shift+T's note shows. */
const OWN_TABLE_MS = 2000;

/** The identity view of `m`: every row in model order (a worker view's placeholder). */
function identity(m: TableModel): View {
  return {
    order: Uint32Array.from({ length: m.n }, (_, i) => i),
    total: m.n,
    shown: m.n,
    groups: null,
    errors: [],
  };
}

interface Shown {
  readonly view: View;
  /** The worker is still at it: these are the rows of before. */
  readonly isPending: boolean;
}

/** An answer, and what it is of. */
interface Answer {
  readonly m: TableModel;
  readonly q: TableQuery;
  readonly v: View;
}

/** The view of `m` under `state`: on this thread up to 2 000 rows, else in the worker. */
function useView(m: TableModel, state: TableState): Shown {
  // A board's table and its full screen are both there: each has its own.
  const id = useId();
  // By value: a new state object with the same query runs no new view.
  const qKey = JSON.stringify([state.sort, state.filters, state.issuesOnly]);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `qKey` holds the query's inputs
  const q = useMemo(() => queryOf(state), [qKey]);
  // By the rows: a column's new name or format sorts and filters nothing again.
  const rows = m.num;
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `rows` stands for the model
  const here = useMemo(() => tableViewHere(m, q), [rows, q]);
  const isHere = here !== null;
  const [last, setLast] = useState<Answer | null>(null);
  if (here !== null && last?.v !== here) setLast({ m, q, v: here });

  const run = useRef<{ readonly q: TableQuery; readonly stop: AbortController } | null>(null);
  /** The newest data that came while a run was under way. */
  const waiting = useRef<TableModel | null>(null);
  useEffect(() => {
    const end = (): void => {
      run.current?.stop.abort();
      run.current = null;
      waiting.current = null;
    };
    const start = (of: TableModel): void => {
      const own = { q, stop: new AbortController() };
      run.current = own;
      const done = (v: View): void => {
        if (run.current !== own) return;
        setLast({ m: of, q, v });
        run.current = null;
        const next = waiting.current;
        waiting.current = null;
        if (next !== null) start(next);
      };
      runTableView(id, of, q, own.stop.signal).then(done, () => {
        // It does nothing for a run that another one has taken the place of.
        const message = t('table.filter.failed');
        done({ ...identity(of), errors: q.filters.map((_, index) => ({ index, message })) });
      });
    };
    if (isHere) end();
    else if (run.current?.q === q) waiting.current = m;
    else {
      // It takes the place of the one before.
      waiting.current = null;
      start(m);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `rows` stands for the model
  }, [isHere, id, rows, q]);
  useEffect(
    () => () => {
      run.current = null;
      waiting.current = null;
      disposeTableView(id);
    },
    [id],
  );

  // What was shown last stays meanwhile: the same rows, by what the new data say of them.
  const before = useMemo((): View => {
    if (last === null) return identity(m);
    // New names or formats over the same rows keep the order they have.
    const v = last.m.num === rows ? last.v : (viewFor(m, last.m, last.v) ?? identity(m));
    // The faults of other filters say nothing of these.
    return last.q === q ? v : { ...v, errors: [] };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `rows` stands for the model
  }, [last, rows, q]);
  if (here !== null) return { view: here, isPending: false };
  return { view: before, isPending: last?.m.num !== rows || last.q !== q };
}

/** How many rows there are, and how many filters do nothing: their columns may be hidden or out of sight. */
function caption({ shown, total, errors }: View): string {
  const rows = t('table.shownOf', { shown: COUNT.format(shown), n: COUNT.format(total) });
  if (errors.length === 0) return rows;
  return errors.length === 1
    ? t('table.unused.one', { rows })
    : t('table.unused.many', { rows, n: errors.length });
}

/** Downloads `text` as `name`; the object URL is revoked on the next task. */
function download(text: string, name: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 0);
}

/** The Columns popover: every field with a checkbox; Alt+↑/↓ on a row moves it. */
function ColumnsList({
  model,
  state,
  onState,
}: {
  model: TableModel;
  state: TableState;
  onState: (s: TableState) => void;
}): JSX.Element {
  const present = state.columns.filter((c) => c.present);
  const fieldOf = new Map(model.fields.map((f) => [f.id, f]));
  return (
    <Dialog aria-label={t('table.columns')} className={cx(styles['columns'])}>
      <p className={cx(styles['columnsHint'])}>{t('table.columns.hint')}</p>
      <ul className={cx(styles['columnsList'])}>
        {present.map((c) => (
          // Alt+↑/↓ from the row's checkbox bubbles here.
          // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
          <li
            key={c.field}
            className={cx(styles['columnsItem'])}
            data-column-item={c.field}
            onKeyDown={(e) => {
              if (!e.altKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
              e.preventDefault();
              const by = e.key === 'ArrowUp' ? -1 : 1;
              // Moves among every present column, shown or hidden.
              const all = state.columns;
              const i = all.findIndex((x) => x.field === c.field);
              let j = i + by;
              while (all[j] !== undefined && all[j]?.present !== true) j += by;
              const other = all[j];
              if (other === undefined) return;
              const next = [...all];
              next[i] = other;
              next[j] = c;
              onState({ ...state, columns: next, ordered: true });
            }}
          >
            <Checkbox
              isSelected={!c.hidden}
              onChange={(on) => {
                onState(setHidden(state, c.field, !on));
              }}
            >
              {fieldOf.get(c.field)?.header ?? c.field}
              {(fieldOf.get(c.field)?.header ?? c.field) !==
                (fieldOf.get(c.field)?.name ?? c.field) && (
                <span className={cx(styles['builtIn'])}> {fieldOf.get(c.field)?.name}</span>
              )}
            </Checkbox>
          </li>
        ))}
      </ul>
    </Dialog>
  );
}

export function TablePanel({
  model,
  state,
  onState,
  title,
  timeZone,
  selection,
  window = null,
  density = 'comfortable',
  onPick,
  onSelectRows,
  formatEditor,
  renderCell: render = renderCell,
}: TablePanelProps): JSX.Element {
  const { view, isPending } = useView(model, state);
  const isFiltering = isPending && state.filters.length > 0;
  // Shift+T's note (T22-011), shown in place of the caption for 2 s.
  const [ownTable, setOwnTable] = useState(false);
  useEffect(() => {
    if (!ownTable) return;
    const id = setTimeout(() => {
      setOwnTable(false);
    }, OWN_TABLE_MS);
    return () => {
      clearTimeout(id);
    };
  }, [ownTable]);
  const counts = useMemo(() => tableIssues(model), [model]);
  const gridRef = useRef<TableGridHandle>(null);
  const shownFields = useMemo(() => {
    const byId = new Map(model.fields.map((f) => [f.id, f]));
    return visibleColumns(state).flatMap((c) => {
      const f = byId.get(c.field);
      return f === undefined ? [] : [f];
    });
  }, [model, state]);
  const onFocusWorst = useCallback(
    (s: ThresholdState) => {
      const at = firstIssue(model, view.order, s);
      if (at !== null) gridRef.current?.focusRow(at);
    },
    [model, view.order],
  );
  const copyTsv = (): void => {
    navigator.clipboard
      .writeText(tableTsv(model, shownFields, view.order, timeZone))
      .catch(() => undefined);
  };
  return (
    <div className={cx(styles['root'])} data-table-panel="">
      <div className={cx(styles['toolbar'])}>
        <p className={cx(styles['caption'])} aria-live="polite" data-table-caption="">
          {ownTable
            ? t('table.ownTable')
            : isFiltering && view.errors.length === 0
              ? t('table.filtering', { n: COUNT.format(view.total) })
              : caption(view)}
        </p>
        <IssueChip
          counts={counts}
          onFocusWorst={onFocusWorst}
          issuesOnly={state.issuesOnly}
          onIssuesOnly={(on) => {
            onState({ ...state, issuesOnly: on });
          }}
        />
        <DialogTrigger>
          <Button variant="ghost" className={cx(styles['toolButton'])}>
            {t('table.columns')}
          </Button>
          <Popover placement="bottom end">
            <ColumnsList model={model} state={state} onState={onState} />
          </Popover>
        </DialogTrigger>
        <MenuTrigger>
          <IconButton icon="ellipsis" aria-label={t('table.actions', { title })} />
          <Popover placement="bottom end">
            <Menu
              aria-label={t('table.actions', { title })}
              onAction={(id) => {
                if (id === 'tsv') copyTsv();
                if (id === 'csv') {
                  download(tableCsv(model, shownFields, view.order, timeZone), csvFileName(title));
                }
              }}
            >
              <MenuItem id="tsv">{t('table.copyTsv')}</MenuItem>
              <MenuItem id="csv">{t('table.exportCsv')}</MenuItem>
            </Menu>
          </Popover>
        </MenuTrigger>
      </div>
      <TableGrid
        ref={gridRef}
        model={model}
        view={view}
        isFiltering={isFiltering}
        state={state}
        onState={onState}
        title={title}
        timeZone={timeZone}
        window={window}
        density={density}
        selection={selection}
        renderCell={render}
        onCopy={(rows) => {
          navigator.clipboard
            .writeText(tableTsv(model, shownFields, rows, timeZone))
            .catch(() => undefined);
        }}
        {...(onPick === undefined ? {} : { onPick })}
        {...(onSelectRows === undefined ? {} : { onSelectRows })}
        {...(formatEditor === undefined ? {} : { formatEditor })}
        onOwnTable={() => {
          setOwnTable(true);
        }}
        onMoveColumn={(field, by) => {
          onState(moveColumn(state, field, by));
        }}
      />
    </div>
  );
}
