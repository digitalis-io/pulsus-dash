/**
 * The table's options in the panel editor (T22 §4.7.9; #414): `Rows` (Series, Time), `Reducers`,
 * `Labels` (Columns, Name), `Join by` (two or more refs), `Columns` and `Frozen`. Each writes its
 * own key of `vis.options`; a key back at its default is removed. The columns are the stored
 * entries and the preview's (before a result, what its labels and the options give); each has its name
 * as shown, `Name and format…` (its card in the Overrides section, #888), a visibility
 * checkbox, a drag handle that Alt+↑/↓ moves (the move animates for 120 ms, cut under reduced
 * motion), a `Cell` select with its own settings in an inline disclosure, and `Width`. A cell type
 * that needs thresholds says so inline. Group by and the footer are #418's.
 */
import { useLayoutEffect, useRef, useState, type JSX, type RefObject } from 'react';
import type { VisOptions } from '../../api/types';
import { OPTION_VALUES, TABLE_LIMITS, type OptionKey } from '../../boards/options';
import type { Reducer } from '../../data/frames';
import type { FieldMapping } from '../../engine/api';
import type { MessageId } from '../../i18n/messages.en-GB';
import { tp } from '../../boards/t';
import { t } from '../../i18n/t';
import { Button } from '../../kit/Button';
import { Checkbox } from '../../kit/Checkbox';
import { cx } from '../../kit/cx';
import { SegmentedControl } from '../../kit/SegmentedControl';
import { Select } from '../../kit/Select';
import { TextField } from '../../kit/TextField';
import { motion } from '../../styles/tokens';
import { cellNote, type CellOption, type CellType } from '../../vis/table/cells';
import type { TableField } from '../../vis/table/model';
import { storable } from '../../vis/table/tableState';
import styles from './Board.module.css';
import { reducedMotion } from '../../theme/motion';

type ColumnOption = NonNullable<VisOptions['columns']>[number];

export interface TableOptionsFieldProps {
  readonly options: VisOptions | undefined;
  /** The label names of the preview's result (the `Join by` choices and the label columns). */
  readonly labels: readonly string[];
  /** The panel's refs: `Join by` shows with two or more. */
  readonly refs: readonly string[];
  /** The columns as the preview shows them; null before a result: what the options give (`editorFields`). */
  readonly columns: readonly TableField[] | null;
  /** Shows a column's name and format in the Overrides section (#888); why it can't, else null. */
  readonly onFormat: (field: string) => string | null;
  /** The panel has thresholds (a cell type that needs them says so otherwise). */
  readonly thresholds: boolean;
  readonly errorAt: (key: OptionKey) => string | null;
  readonly readOnly: boolean;
  readonly onChange: (o: VisOptions | undefined) => void;
}

/** `o` without `key`. */
function omit<T extends object, K extends keyof T>(o: T, key: K): Omit<T, K> {
  return Object.fromEntries(Object.entries(o).filter(([k]) => k !== key)) as Omit<T, K>;
}

/** `o` with `key` set to `v`, or removed for undefined; undefined when no key is left. */
function withKey<K extends OptionKey>(
  o: VisOptions | undefined,
  key: K,
  v: VisOptions[K] | undefined,
): VisOptions | undefined {
  const next = Object.fromEntries(Object.entries(o ?? {}).filter(([k]) => k !== key));
  if (v !== undefined) next[key] = v;
  return Object.keys(next).length === 0 ? undefined : next;
}

const REDUCER_ID: Readonly<Record<Reducer, string>> = {
  last: 'Last',
  first: 'First',
  mean: 'Mean',
  min: 'Min',
  max: 'Max',
  sum: 'Sum',
  count: 'Count',
};

/** The most columns listed that nothing is stored of. */
const MAX_LISTED = 50;

/** The cell types this part draws (T22-025); the rest arrive with #416 and #417. */
const CELL_TYPES: readonly CellType[] = ['auto', 'colorText', 'colorBackground', 'state', 'link'];

/**
 * The fields the options give on series rows (`tableModel`'s ids): the join labels and each
 * ref's reducer columns, or `Query`, the labels (or `Series`) and the reducer columns.
 */
export function editorFields(
  o: VisOptions | undefined,
  labels: readonly string[],
  refs: readonly string[],
): string[] {
  const reducers = (o?.reducers ?? ['last']).map((r) => REDUCER_ID[r]);
  const joinBy = o?.joinBy ?? [];
  if (refs.length > 1 && joinBy.length > 0) {
    return [...joinBy, ...refs.flatMap((r) => reducers.map((h) => `${h} #${r}`))];
  }
  return [
    ...(refs.length > 1 ? ['Query'] : []),
    ...(o?.labels === 'name' ? ['Series'] : labels),
    ...reducers,
  ];
}

function FieldError({ error }: { readonly error: string | null }): JSX.Element | null {
  return error === null ? null : <p className={cx(styles['optionsError'])}>{error}</p>;
}

/** One column entry: visibility, the handle (Alt+↑/↓), the cell and its settings, the width. */
function ColumnRow(p: {
  readonly entry: ColumnOption;
  /** What its header shows. */
  readonly header: string;
  readonly onFormat: () => string | null;
  readonly thresholds: boolean;
  /** The column's value mappings, which can give it states and colours too (T28-005). */
  readonly mappings: readonly FieldMapping[] | undefined;
  readonly readOnly: boolean;
  readonly first: boolean;
  readonly last: boolean;
  readonly onEntry: (e: ColumnOption) => void;
  readonly onMove: (by: -1 | 1) => void;
}): JSX.Element {
  const e = p.entry;
  const type = e.cell?.type ?? 'auto';
  const [width, setWidth] = useState(e.width === undefined ? '' : String(e.width));
  const [refused, setRefused] = useState<string | null>(null);
  const w = Number(width.trim());
  const badWidth =
    width.trim() !== '' &&
    (!Number.isInteger(w) || w < TABLE_LIMITS.minWidth || w > TABLE_LIMITS.maxWidth);
  const note = cellNote(type, p.thresholds, p.mappings);
  const setCell = (cell: CellOption | undefined): void => {
    const rest = omit(e, 'cell');
    p.onEntry(cell === undefined ? rest : { ...rest, cell });
  };
  return (
    <li className={cx(styles['tableColumn'])} data-table-column={e.field}>
      <button
        type="button"
        className={cx(styles['tableHandle'])}
        aria-label={t('editor.table.move', { field: e.field })}
        aria-describedby={undefined}
        disabled={p.readOnly}
        onKeyDown={(ev) => {
          if (!ev.altKey) return;
          if (ev.key === 'ArrowUp' && !p.first) {
            ev.preventDefault();
            p.onMove(-1);
          } else if (ev.key === 'ArrowDown' && !p.last) {
            ev.preventDefault();
            p.onMove(1);
          }
        }}
      >
        <span aria-hidden="true">⋮⋮</span>
      </button>
      <div className={cx(styles['tableName'])}>
        <Checkbox
          isSelected={e.hidden !== true}
          isDisabled={p.readOnly}
          onChange={(on) => {
            const rest = omit(e, 'hidden');
            p.onEntry(on ? rest : { ...rest, hidden: true });
          }}
        >
          {p.header === e.field ? (
            <span className={cx(styles['tableField'])}>{e.field}</span>
          ) : (
            <span className={cx(styles['tableNamed'])}>
              <span>{p.header}</span>
              <span className={cx(styles['tableOf'])}>{e.field}</span>
            </span>
          )}
        </Checkbox>
        <Button
          variant="ghost"
          className={cx(styles['tableFormat'])}
          aria-label={tp('column.format', { column: p.header })}
          isDisabled={p.readOnly}
          onPress={() => {
            setRefused(p.onFormat());
          }}
        >
          {tp('column.formatOf')}
        </Button>
        {refused !== null && (
          <p role="alert" className={cx(styles['optionsHint'])}>
            {refused}
          </p>
        )}
      </div>
      <Select<CellType>
        label={t('editor.table.cell')}
        value={CELL_TYPES.includes(type) ? type : 'auto'}
        options={CELL_TYPES.map((id) => ({ id, label: t(`editor.table.cell.${id}` as MessageId) }))}
        isDisabled={p.readOnly}
        onChange={(v) => {
          setCell(
            v === 'auto' ? undefined : v === 'link' ? { type: v, url: '${__value}' } : { type: v },
          );
        }}
        error={note}
      />
      <TextField
        label={t('editor.table.width')}
        value={width}
        inputMode="numeric"
        isReadOnly={p.readOnly}
        error={badWidth ? t('editor.table.widthRange') : null}
        onChange={(s) => {
          setWidth(s);
          const v = Number(s.trim());
          const rest = omit(e, 'width');
          if (s.trim() === '') p.onEntry(rest);
          else if (Number.isInteger(v) && v >= TABLE_LIMITS.minWidth && v <= TABLE_LIMITS.maxWidth)
            p.onEntry({ ...rest, width: v });
        }}
      />
      {type === 'colorBackground' && (
        <details className={cx(styles['tableCellMore'])} open>
          <summary>{t('editor.table.cell.backgroundSettings')}</summary>
          <Select<'basic' | 'gradient'>
            label={t('editor.table.cell.background')}
            value={e.cell?.mode === 'gradient' ? 'gradient' : 'basic'}
            options={[
              { id: 'basic', label: t('editor.table.cell.background.basic') },
              { id: 'gradient', label: t('editor.table.cell.background.gradient') },
            ]}
            isDisabled={p.readOnly}
            onChange={(v) => {
              const cell = omit(e.cell ?? { type: 'colorBackground' as const }, 'mode');
              setCell(
                v === 'basic'
                  ? { ...cell, type: 'colorBackground' }
                  : { ...cell, type: 'colorBackground', mode: v },
              );
            }}
          />
          <Checkbox
            isSelected={e.cell?.row === true}
            isDisabled={p.readOnly}
            onChange={(on) => {
              const cell = omit(e.cell ?? { type: 'colorBackground' as const }, 'row');
              setCell(
                on
                  ? { ...cell, type: 'colorBackground', row: true }
                  : { ...cell, type: 'colorBackground' },
              );
            }}
          >
            {t('editor.table.cell.row')}
          </Checkbox>
        </details>
      )}
      {type === 'link' && (
        <details className={cx(styles['tableCellMore'])} open>
          <summary>{t('editor.table.cell.settings')}</summary>
          <TextField
            label={t('editor.table.cell.url')}
            value={e.cell?.url ?? ''}
            mono
            isReadOnly={p.readOnly}
            onChange={(s) => {
              setCell({ ...(e.cell ?? { type: 'link' }), type: 'link', url: s });
            }}
          />
          <TextField
            label={t('editor.table.cell.label')}
            value={e.cell?.label ?? ''}
            isReadOnly={p.readOnly}
            onChange={(s) => {
              const cell = omit(e.cell ?? { type: 'link' as const }, 'label');
              setCell(s === '' ? { ...cell, type: 'link' } : { ...cell, type: 'link', label: s });
            }}
          />
        </details>
      )}
    </li>
  );
}

/** Animates the list's rows from their last positions (120 ms; none under reduced motion). */
function useReorderMotion(order: string): RefObject<HTMLUListElement | null> {
  const list = useRef<HTMLUListElement | null>(null);
  const last = useRef(new Map<string, number>());
  useLayoutEffect(() => {
    const el = list.current;
    if (el === null) return;
    const reduce = reducedMotion();
    const now = new Map<string, number>();
    for (const row of el.querySelectorAll<HTMLElement>('[data-table-column]')) {
      const id = row.dataset['tableColumn'] ?? '';
      const top = row.offsetTop;
      now.set(id, top);
      const was = last.current.get(id);
      if (!reduce && was !== undefined && was !== top && typeof row.animate === 'function') {
        // A matrix's translation is in CSS pixels.
        row.animate(
          [{ transform: `matrix(1, 0, 0, 1, 0, ${String(was - top)})` }, { transform: 'none' }],
          {
            duration: motion.hover,
            easing: 'ease-out',
          },
        );
      }
    }
    last.current = now;
  }, [order]);
  return list;
}

export function TableOptionsField(p: TableOptionsFieldProps): JSX.Element {
  const o = p.options;
  const set = <K extends OptionKey>(key: K, v: VisOptions[K] | undefined): void => {
    p.onChange(withKey(o, key, v));
  };
  const fields = p.columns?.map((f) => f.id) ?? editorFields(o, p.labels, p.refs);
  const stored = o?.columns ?? [];
  const seen = new Set(stored.map((c) => c.field));
  const headers = new Map((p.columns ?? []).map((f) => [f.id, f.header]));
  /** The columns with thresholds of their own (T28-003). */
  const judged = new Set((p.columns ?? []).flatMap((f) => (f.judged === true ? [f.id] : [])));
  const mapped = new Map((p.columns ?? []).map((f) => [f.id, f.format?.mappings]));
  // A table over time can have hundreds of columns, one for each series.
  const cut = fields.length > MAX_LISTED ? fields.length : null;
  const entries: ColumnOption[] = [
    ...stored,
    ...fields
      .slice(0, MAX_LISTED)
      .filter((f) => !seen.has(f))
      .map((field) => ({ field })),
  ];
  const writeColumns = (next: readonly ColumnOption[]): void => {
    const plain = next.every((c) => Object.keys(c).length === 1);
    set('columns', plain && o?.columns === undefined ? undefined : storable(next));
  };
  const listRef = useReorderMotion(entries.map((e) => e.field).join('\n'));
  const reducers = o?.reducers ?? ['last'];
  const joinBy = o?.joinBy ?? [];
  return (
    <fieldset className={cx(styles['options'])} data-table-options="">
      <div>
        <SegmentedControl<'range' | 'instant'>
          label={t('editor.stat.queryType')}
          options={OPTION_VALUES.queryType.map((id) => ({
            id,
            label: t(`editor.stat.queryType.${id}`),
          }))}
          value={o?.queryType ?? 'range'}
          isDisabled={p.readOnly}
          onChange={(v) => {
            set('queryType', v === 'range' ? undefined : v);
          }}
        />
        <p className={cx(styles['optionsHint'])}>
          {t(
            o?.queryType === 'instant'
              ? 'editor.table.queryType.hint.instant'
              : 'editor.table.queryType.hint.range',
          )}
        </p>
        <FieldError error={p.errorAt('queryType')} />
      </div>
      <div>
        <SegmentedControl
          label={t('editor.table.rows')}
          options={OPTION_VALUES.rows.map((id) => ({ id, label: t(`editor.table.rows.${id}`) }))}
          value={o?.rows ?? 'series'}
          isDisabled={p.readOnly}
          onChange={(v) => {
            set('rows', v === 'series' ? undefined : v);
          }}
        />
        <FieldError error={p.errorAt('rows')} />
      </div>
      <div>
        <SegmentedControl
          label={t('editor.table.labels')}
          options={OPTION_VALUES.tableLabels.map((id) => ({
            id,
            label: t(`editor.table.labels.${id}`),
          }))}
          value={o?.labels === 'name' ? 'name' : 'columns'}
          isDisabled={p.readOnly}
          onChange={(v) => {
            set('labels', v === 'columns' ? undefined : v);
          }}
        />
        <FieldError error={p.errorAt('labels')} />
      </div>
      <div
        role="group"
        aria-label={t('editor.table.reducers')}
        className={cx(styles['tableChecks'])}
      >
        <p className={cx(styles['tableLegend'])}>{t('editor.table.reducers')}</p>
        {OPTION_VALUES.reducer.map((r) => (
          <Checkbox
            key={r}
            isSelected={reducers.includes(r)}
            isDisabled={p.readOnly || (reducers.length === 1 && reducers.includes(r))}
            onChange={(on) => {
              const next = OPTION_VALUES.reducer.filter((x) =>
                x === r ? on : reducers.includes(x),
              );
              set('reducers', next.length === 1 && next[0] === 'last' ? undefined : next);
            }}
          >
            {t(`editor.options.reducer.${r}`)}
          </Checkbox>
        ))}
        <FieldError error={p.errorAt('reducers')} />
      </div>
      {p.refs.length > 1 && (
        <div
          role="group"
          aria-label={t('editor.table.joinBy')}
          className={cx(styles['tableChecks'])}
        >
          <p className={cx(styles['tableLegend'])}>{t('editor.table.joinBy')}</p>
          {p.labels.length === 0 && (
            <p className={cx(styles['optionsHint'])}>{t('editor.table.joinBy.none')}</p>
          )}
          {[...new Set([...joinBy, ...p.labels])].map((l) => (
            <Checkbox
              key={l}
              isSelected={joinBy.includes(l)}
              isDisabled={
                p.readOnly || (!joinBy.includes(l) && joinBy.length >= TABLE_LIMITS.joinBy)
              }
              onChange={(on) => {
                const next = on ? [...joinBy, l] : joinBy.filter((x) => x !== l);
                set('joinBy', next.length === 0 ? undefined : next);
              }}
            >
              <span className={cx(styles['tableField'])}>{l}</span>
            </Checkbox>
          ))}
          <FieldError error={p.errorAt('joinBy')} />
        </div>
      )}
      <Select<'0' | '1' | '2' | '3'>
        label={t('editor.table.frozen')}
        value={String(o?.frozen ?? 0) as '0' | '1' | '2' | '3'}
        options={(['0', '1', '2', '3'] as const).map((id) => ({
          id,
          label: id === '0' ? t('editor.table.frozen.none') : id,
        }))}
        isDisabled={p.readOnly}
        onChange={(v) => {
          set('frozen', v === '0' ? undefined : Number(v));
        }}
        error={p.errorAt('frozen')}
      />
      <div className={cx(styles['tableColumns'])}>
        <p className={cx(styles['tableLegend'])}>{t('editor.table.columns')}</p>
        <p className={cx(styles['optionsHint'])}>{t('editor.table.columns.hint')}</p>
        <ul ref={listRef} className={cx(styles['tableColumnList'])}>
          {entries.map((e, i) => (
            <ColumnRow
              key={e.field}
              entry={e}
              header={headers.get(e.field) ?? e.field}
              onFormat={() => {
                return p.onFormat(e.field);
              }}
              thresholds={p.thresholds || judged.has(e.field)}
              mappings={mapped.get(e.field)}
              readOnly={p.readOnly}
              first={i === 0}
              last={i === entries.length - 1}
              onEntry={(next) => {
                writeColumns(entries.map((x) => (x.field === e.field ? next : x)));
              }}
              onMove={(by) => {
                const next = [...entries];
                const other = next[i + by];
                if (other === undefined) return;
                next[i + by] = e;
                next[i] = other;
                p.onChange(withKey(o, 'columns', storable(next)));
                requestAnimationFrame(() => {
                  listRef.current
                    ?.querySelector<HTMLElement>(
                      `[data-table-column="${CSS.escape(e.field)}"] button`,
                    )
                    ?.focus();
                });
              }}
            />
          ))}
        </ul>
        {cut !== null && (
          <p className={cx(styles['optionsHint'])}>
            {tp('editor.table.columnsShown', { n: MAX_LISTED, total: cut })}
          </p>
        )}
        <FieldError error={p.errorAt('columns')} />
      </div>
    </fieldset>
  );
}
