/**
 * The series table (plan #63 Part C §3.3, C.2; SRF-031 subset, D-ISO), shared by Explore and the
 * board legend (#64 Part B §3.6): one row per series with the caller's value columns (Explore: last
 * and max; the legend: mean, max and last), sortable by each; a row button isolates its series and
 * a second choice restores all. At most `maxRows` rows are drawn. With `cellState`, a value beyond
 * a threshold shows its state colour, glyph and hidden state name (VIZ-067, T02-003). `beside`: the form for the
 * right of a chart (#888, T22-019), with columns of a fixed width.
 */
import { Fragment, type ButtonHTMLAttributes, type JSX, type ReactNode } from 'react';
import type { FieldFormats, ThresholdState, Unit } from '../engine/api';
import type { SwatchShape } from '../vis/style';
import type { SeriesRow, SortColumn, SortState } from '../explore/seriesRows';
import { formatField, formatOf } from '../vis/fieldFormat';
import { tp } from '../boards/t';
import { t } from '../i18n/t';
import { useInspector, useSelection } from '../inspector/host';
import { cx } from '../kit/cx';
import { Icon } from '../kit/Icon';
import { StateEncoding } from '../theme/stateEncoding';
import type { HoveredValues } from './readout';
import type { SwatchPaint } from './colourScale';
import { RowSwatch } from './Swatch';
import styles from './SeriesTable.module.css';

export type ValueColumn = 'min' | 'mean' | 'last' | 'max';

/** The name of a column. */
export const columnLabel = (c: SortColumn): string =>
  c === 'min' ? tp('legend.min') : t(`explore.table.${c}`);

export interface SeriesTableProps {
  /** Sorted; the first `maxRows` are drawn. */
  readonly rows: readonly SeriesRow[];
  /** All rows of the result. */
  readonly total: number;
  readonly sort: SortState | null;
  readonly onSort: (column: SortColumn) => void;
  readonly isolatedKey: string | null;
  /** Null when the vis cannot isolate a series: names are plain text. */
  readonly onIsolate: ((key: string) => void) | null;
  readonly swatches: boolean;
  /** The frame's value unit. */
  readonly unit: Unit;
  /** Each row's field format by key (#421, ADR-0071); absent or a key absent = `unit`. */
  readonly formats?: FieldFormats | null;
  /** The table's caption and the scroll region's name. */
  readonly caption: string;
  /** `hidden`: the caption is for assistive technology only (a board panel's legend). */
  readonly captionDisplay?: 'shown' | 'hidden';
  /** The value columns after Series, in order. */
  readonly columns: readonly ValueColumn[];
  readonly maxRows: number;
  /** Other names for columns (the PromQL page: Now, Average, Highest). */
  readonly labels?: Readonly<Partial<Record<SortColumn, string>>>;
  /** The threshold state of a value; absent = no highlight. */
  readonly cellState?: (v: number | null) => ThresholdState | null;
  /**
   * The panel the rows select for (T25-016): a leading "Select <name>" toggle per row inside an
   * Inspector host; null on Explore; absent = no toggles.
   */
  readonly selectPanelId?: string | null;
  /** While the crosshair hovers: the Last column shows these values under their label. */
  readonly hovered?: HoveredValues | null;
  /** The frame's colour scale (T30-007): a swatch takes the paint at its series' Last value. */
  readonly swatchPaint?: (r: SeriesRow) => SwatchPaint | null;
  /** The shape of a series' swatch by its style (`swatchShapes`, #565); absent = squares. */
  readonly swatchShape?: (key: string) => SwatchShape;
  /**
   * The emphasised series (#535): the chart's hovered line or keyboard row, or the row under the
   * pointer; its row is highlighted (`data-hovered`). Absent or null = none.
   */
  readonly emphasisKey?: string | null;
  /** A row's pointer or focus came (its key) or went (null): its line is emphasised (#535). */
  readonly onRowHover?: (key: string | null) => void;
  /**
   * Beside the chart: every value column has one width whatever it says, a long name or value ends in "…" and is
   * whole in the row's title, and there are no Select toggles (T25-016).
   */
  readonly beside?: boolean;
  /** In Edit mode: the button over a row's swatch that sets its colour (T28-004); absent: the swatch is the row's. */
  readonly swatchEdit?: SwatchEdit | undefined;
}

/** What makes a legend's swatches buttons of their own. */
export interface SwatchEdit {
  readonly button: (r: Pick<SeriesRow, 'key' | 'name'>) => ReactNode;
  /** For the row's own button: the key that goes to its swatch's, and the text that says so. */
  readonly rowKeys: Pick<ButtonHTMLAttributes<HTMLButtonElement>, 'aria-describedby' | 'onKeyDown'>;
}

/**
 * A legend row's link to its line (#535): highlighted while its series is emphasised, and its
 * pointer and focus report it (`onRowHover`), so the chart emphasises its line.
 */
export function rowHover(p: Pick<SeriesTableProps, 'emphasisKey' | 'onRowHover'>, key: string) {
  const on = (k: string | null) => (): void => {
    p.onRowHover?.(k);
  };
  return {
    'data-hovered': p.emphasisKey === key ? '' : undefined,
    onPointerEnter: on(key),
    onPointerLeave: on(null),
    onFocus: on(key),
    onBlur: on(null),
  };
}

/** The letters at the end of a long label that always show. */
const END = 8;
/** A name or a label as short as this has room in any table. */
const SHORT = 16;
const RIGHT_TO_LEFT = /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufefc]/;
/** Before the comma of each label but the first. */
const LABELS = /(?=, )/;

/** The labels of a name, each read in its own direction. */
function Labels({ text }: { readonly text: string }): JSX.Element {
  if (!RIGHT_TO_LEFT.test(text)) return <>{text}</>;
  return (
    <>
      {text.split(', ').map((l, i) => (
        <Fragment key={i}>
          {i > 0 && ', '}
          <bdi>{l}</bdi>
        </Fragment>
      ))}
    </>
  );
}

/**
 * A row's name on its one line. Where a table is too narrow for a long one the labels from the third on go first, then the
 * first one loses its middle; a phone has the least that tells the rows apart. That is for the eye: a screen reader has the
 * name in one piece.
 */
function RowName({ row }: { readonly row: SeriesRow }): JSX.Element {
  const { short, brief } = row;
  if (short === undefined || Array.from(short).length <= SHORT)
    return (
      <span className={cx(styles['rowName'])}>
        <Labels text={short ?? row.name} />
      </span>
    );
  const [one = '', two, ...others] = short.split(LABELS);
  const first = Array.from(one);
  const isWhole = first.length <= SHORT || RIGHT_TO_LEFT.test(short);
  return (
    <>
      <span className={cx(styles['srOnly'])}>{short}</span>
      <span
        className={cx(isWhole ? styles['rowName'] : styles['rowParts'])}
        data-has-brief={brief === undefined ? undefined : ''}
        aria-hidden="true"
      >
        {isWhole ? (
          <Labels text={short} />
        ) : (
          <>
            <span>{first.slice(0, -END).join('')}</span>
            <span data-name-end="">{first.slice(-END).join('')}</span>
            {two !== undefined && <span data-name-next="">{two}</span>}
            {others.length > 0 && <span data-name-rest="">{others.join('')}</span>}
          </>
        )}
      </span>
      {brief !== undefined && (
        <span className={cx(styles['rowName'])} data-name-brief="" aria-hidden="true">
          <Labels text={brief} />
        </span>
      )}
    </>
  );
}

/** A value cell: highlighted with its state's colour, glyph and hidden name when it has one. */
function ValueCell({ text, state }: { text: string; state: ThresholdState | null }) {
  if (state === null) return <td className={cx(styles['num'])}>{text}</td>;
  const e = StateEncoding[state];
  return (
    <td className={cx(styles['num'], styles['stateCell'], e.className)} data-state={state}>
      <span aria-hidden="true">{e.glyph}</span> {text}{' '}
      <span className={cx(styles['srOnly'])}>{t(e.label)}</span>
    </td>
  );
}

/** T25-016: a leading 24 px toggle that selects the row's series on the page (not isolation). */
function SelectCell({
  name,
  pressed,
  onPress,
}: {
  name: string;
  pressed: boolean;
  onPress: () => void;
}) {
  return (
    <td className={cx(styles['selectCell'])}>
      <button
        type="button"
        className={cx(styles['selectToggle'])}
        aria-label={t('inspector.select', { name })}
        aria-pressed={pressed}
        onClick={onPress}
      >
        <span className={cx(styles['selectDot'])} aria-hidden="true" />
      </button>
    </td>
  );
}

export function SeriesTable(p: SeriesTableProps): JSX.Element {
  const { caption } = p;
  const labelOf = (c: SortColumn): string => p.labels?.[c] ?? columnLabel(c);
  const host = useInspector();
  const selection = useSelection();
  const beside = p.beside === true;
  const selectFor =
    host === null || p.selectPanelId === undefined || beside ? undefined : p.selectPanelId;
  const selected = (key: string): boolean => selection !== null && selection.keys.includes(key);
  const columns: readonly { readonly id: SortColumn; readonly numeric: boolean }[] = [
    { id: 'series', numeric: false },
    ...p.columns.map((id) => ({ id, numeric: true })),
  ];
  const drawn = p.rows.slice(0, p.maxRows);
  const isolating = p.isolatedKey !== null && drawn.some((r) => r.key === p.isolatedKey);
  // Each row in its field format (#421, ADR-0071); a missing value reads its no-value text.
  const num = (v: number | null, key: string): string =>
    formatField(v, formatOf(p.formats, key, p.unit));
  const hovered = p.hovered ?? null;
  const cell = (r: SeriesRow, c: ValueColumn): number | null =>
    c === 'last' && hovered !== null ? (hovered.values.get(r.key) ?? null) : r[c];
  const title = (r: SeriesRow): string =>
    [
      r.name,
      ...p.columns.map((c) => {
        const label = c === 'last' && hovered !== null ? hovered.label : labelOf(c);
        return `${label} ${num(cell(r, c), r.key)}`;
      }),
    ].join('\n');
  return (
    <>
      {/* A scrolling region must be reachable by keyboard (WCAG 2.1.1). */}
      <div
        className={cx(styles['tableWrap'], beside && styles['beside'])}
        data-scroll-fade=""
        // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
        tabIndex={0}
        role="region"
        aria-label={caption}
      >
        <table className={cx(styles['table'])}>
          <caption className={cx(p.captionDisplay === 'hidden' && styles['srOnly'])}>
            {caption}
          </caption>
          <thead>
            <tr>
              {selectFor !== undefined && (
                <th scope="col" className={cx(styles['selectCell'])}>
                  <span className={cx(styles['srOnly'])}>{t('inspector.selectColumn')}</span>
                </th>
              )}
              {columns.map((c) => {
                const sorted = p.sort?.column === c.id ? p.sort.direction : null;
                const at = c.id === 'last' ? hovered : null;
                return (
                  <th
                    key={c.id}
                    scope="col"
                    aria-sort={sorted ?? 'none'}
                    className={cx(c.numeric && styles['numeric'])}
                  >
                    <button
                      type="button"
                      className={cx(styles['sortButton'])}
                      onClick={() => {
                        p.onSort(c.id);
                      }}
                    >
                      {at === null ? (
                        labelOf(c.id)
                      ) : (
                        <span
                          className={cx(styles['hoveredLabel'])}
                          data-hovered-label=""
                          aria-hidden={beside ? true : undefined}
                        >
                          {beside ? at.time : at.label}
                        </span>
                      )}
                      {at !== null && beside ? (
                        <span className={cx(styles['srOnly'])}>{at.label}</span>
                      ) : (
                        <Icon
                          name="chevron-down"
                          className={cx(
                            sorted === null && styles['unsorted'],
                            sorted === 'ascending' && styles['ascending'],
                          )}
                        />
                      )}
                    </button>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {drawn.map((r) => {
              const swatch = <RowSwatch table={p} row={r} />;
              return (
                <tr
                  key={r.key}
                  title={beside ? title(r) : undefined}
                  {...rowHover(p, r.key)}
                  data-dimmed={isolating && r.key !== p.isolatedKey ? '' : undefined}
                  data-row-selected={
                    (selectFor !== undefined || (beside && p.selectPanelId !== undefined)) &&
                    selected(r.key)
                      ? ''
                      : undefined
                  }
                >
                  {selectFor !== undefined && (
                    <SelectCell
                      name={r.name}
                      pressed={selected(r.key)}
                      onPress={() => {
                        const src = { kind: 'tableRow', panelId: selectFor } as const;
                        host?.select(
                          selected(r.key) ? null : { keys: [r.key], fromMs: null, toMs: null },
                          src,
                        );
                      }}
                    />
                  )}
                  <td className={cx(styles['seriesCell'])}>
                    {p.onIsolate !== null && p.swatchEdit?.button(r)}
                    {p.onIsolate === null ? (
                      <span
                        className={cx(styles['rowText'])}
                        data-short={r.short === undefined ? undefined : ''}
                      >
                        {swatch}
                        <RowName row={r} />
                      </span>
                    ) : (
                      <button
                        type="button"
                        className={cx(styles['rowButton'])}
                        {...p.swatchEdit?.rowKeys}
                        data-row-button=""
                        aria-pressed={r.key === p.isolatedKey}
                        aria-label={r.short === undefined ? undefined : r.name}
                        data-short={r.short === undefined ? undefined : ''}
                        onClick={() => {
                          p.onIsolate?.(r.key);
                        }}
                      >
                        {swatch}
                        <RowName row={r} />
                      </button>
                    )}
                  </td>
                  {p.columns.map((c) => (
                    <ValueCell
                      key={c}
                      text={num(cell(r, c), r.key)}
                      state={p.cellState?.(cell(r, c)) ?? null}
                    />
                  ))}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {p.total > drawn.length && (
        <p className={cx(styles['footer'])}>
          {t('explore.table.more', { shown: drawn.length, total: p.total })}
        </p>
      )}
    </>
  );
}
