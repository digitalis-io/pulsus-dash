/**
 * The fields of the lines beside them (SRF-035): the level first, then those most useful to narrow by, each with its
 * frequent values, how many lines have them, and Only and Not. The numbers are estimates from a sample and say so; an
 * opened field is counted in all lines. The values are one grid, a single stop for Tab: arrows move, `o` is Only, `x` Not.
 */
import {
  memo,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent as ReactKeyboardEvent,
  type SyntheticEvent,
} from 'react';
import type { LogSample } from '../../../api/logFields';
import { chipsOf, type Chip } from '../../../editor/lang/logql/chips';
import { levelValues } from '../../../editor/lang/logql/box';
import type { Bound, Edit } from '../../../editor/lang/logql/edit';
import { numberKind } from '../../../editor/lang/logql/literals';
import { useDraftText, type Draft } from '../../../explore/query/draft';
import {
  askedOf,
  endsOf,
  countText,
  findFields,
  inTwo,
  railOf,
  shortCount,
  shownCount,
  type RailField,
  type RailValue,
} from '../../../explore/logs/rail';
import { withoutField } from '../../../explore/logs/choices';
import { cssVar } from '../../../explore/query/cssVar';
import {
  isCut,
  useFieldValues,
  type LogFields,
  type LogFieldsAsk,
} from '../../../explore/logs/useLogFields';
import { tl } from '../../../i18n/messages.logPage';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { Icon } from '../../../kit/Icon';
import styles from './LogFields.module.css';

export interface LogFieldsRailProps {
  readonly fields: LogFields;
  readonly ask: LogFieldsAsk;
  /** Nothing is read: the lines couldn't be, or were stopped. */
  readonly idle: boolean;
  /** Its conditions are marked. */
  readonly draft: Draft;
  readonly onEdit: (e: Edit) => void;
  /** To find a value of a field that has too many to list. */
  readonly onType: (field: string) => void;
}

/** Fields of a search that show their values at once. */
const FEW = 4;

export const LogFieldsRail = memo(function LogFieldsRail(p: LogFieldsRailProps): JSX.Element {
  const { answer, old, loading, failed } = p.fields;
  const [find, setFind] = useState('');
  const [all, setAll] = useState(false);
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set());
  const grid = useRef<HTMLDivElement>(null);
  const findId = useId();

  const text = useDraftText(p.draft);
  const chips = useMemo(() => chipsOf(text), [text]);
  const rail = useMemo(() => (answer === null ? null : railOf(answer, chips)), [answer, chips]);
  const q = find.trim();
  const found = useMemo(() => (rail === null || q === '' ? null : findFields(rail, q)), [rail, q]);

  const toggle = (key: string) => {
    setOpen((before) => {
      const next = new Set(before);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  };
  const block = (f: RailField, listed: boolean): JSX.Element => (
    <Field
      key={f.key}
      f={f}
      sample={answer?.sample ?? NO_SAMPLE}
      ask={p.ask}
      chips={chips}
      text={text}
      open={open.has(f.key)}
      listed={listed}
      onToggle={() => {
        toggle(f.key);
      }}
      onEdit={p.onEdit}
      onType={p.onType}
    />
  );

  const onKeyDown = useGridKeys(grid);

  if (rail === null) {
    return (
      <div className={cx(styles['rail'])} data-log-fields="" aria-busy={loading}>
        {failed ? (
          <div className={cx(styles['note'])} role="status">
            <p>{tl('fields.failed')}</p>
            <Button onPress={p.fields.retry}>{tl('fields.retry')}</Button>
          </div>
        ) : p.idle ? (
          <p className={cx(styles['note'])}>{tl('fields.idle')}</p>
        ) : (
          <Skeleton />
        )}
      </div>
    );
  }
  const { sample, moreFields } = answer ?? { sample: NO_SAMPLE, moreFields: false };
  if (rail.first.length === 0 && rail.more.length === 0) {
    return (
      <div className={cx(styles['rail'])} data-log-fields="" aria-busy={loading}>
        <p className={cx(styles['note'])}>
          {tl(sample.lines === 0 ? 'fields.noLines' : 'fields.empty')}
        </p>
      </div>
    );
  }
  const shown = found ?? rail.first;
  return (
    <div
      className={cx(styles['rail'])}
      data-log-fields=""
      data-old={old ? '' : undefined}
      aria-busy={loading}
    >
      <label className={cx(styles['find'])} htmlFor={findId}>
        <Icon name="filter" />
        <span className={cx(styles['srOnly'])}>{tl('fields.find')}</span>
        <input
          id={findId}
          type="search"
          value={find}
          placeholder={tl('fields.find')}
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => {
            setFind(e.target.value);
          }}
        />
      </label>
      <SampleNote sample={sample} cut={isCut(p.ask.window)} />
      {shown.length === 0 && rail.more.length === 0 ? (
        found !== null && <p className={cx(styles['note'])}>{tl('fields.none', { q })}</p>
      ) : found?.length === 0 ? (
        <p className={cx(styles['note'])}>{tl('fields.none', { q })}</p>
      ) : (
        <div
          ref={grid}
          role="grid"
          tabIndex={-1}
          aria-label={tl('fields.list')}
          className={cx(styles['grid'])}
          onKeyDown={onKeyDown}
        >
          {shown.map((f) => block(f, found === null || found.length <= FEW))}
          {found === null && rail.more.length > 0 && (
            <div role="rowgroup">
              <div role="row" className={cx(styles['moreRow'])} data-rail-row="">
                <div role="gridcell">
                  <button
                    type="button"
                    className={cx(styles['more'])}
                    aria-expanded={all}
                    tabIndex={-1}
                    onClick={() => {
                      setAll(!all);
                    }}
                  >
                    <Icon name="chevron-right" />
                    {tl(all ? 'fields.fewer' : 'fields.more')}
                    <span className={cx(styles['number'])}>{countText(rail.more.length)}</span>
                  </button>
                </div>
              </div>
            </div>
          )}
          {found === null && all && rail.more.map((f) => block(f, false))}
        </div>
      )}
      {moreFields && (all || found !== null) && (
        <p className={cx(styles['note'])}>{tl('fields.cut')}</p>
      )}
    </div>
  );
});

const NO_SAMPLE: LogSample = { lines: 0, exact: true, reads: 0, missed: 0, partial: 0 };

/** What the numbers are about, always there: they are guesses for most queries. */
function SampleNote({
  sample,
  cut,
}: {
  readonly sample: LogSample;
  readonly cut: boolean;
}): JSX.Element {
  const lines = countText(sample.lines);
  return (
    <p className={cx(styles['sample'])} data-exact={sample.exact ? '' : undefined}>
      {sample.exact
        ? tl('fields.exact', { lines })
        : sample.total === undefined
          ? tl('fields.share', { lines })
          : tl('fields.about', { lines, total: countText(sample.total) })}
      {cut && ` ${tl('fields.last31')}`}
      {sample.missed > 0 && ` ${tl('fields.missed')}`}
    </p>
  );
}

interface FieldProps {
  readonly f: RailField;
  readonly sample: LogSample;
  readonly ask: LogFieldsAsk;
  readonly chips: readonly Chip[];
  /** The query. */
  readonly text: string;
  readonly open: boolean;
  /** Its values show without opening it. */
  readonly listed: boolean;
  readonly onToggle: () => void;
  readonly onEdit: (e: Edit) => void;
  readonly onType: (field: string) => void;
}

function headOf(f: RailField): string {
  const { distinct, min, max } = f.field;
  // Counted apart from the sample.
  if (f.isLevel) return '';
  if (f.view === 'range' && min !== undefined && max !== undefined) {
    return tl('field.values.range', { min: shortCount(min), max: shortCount(max) });
  }
  if (distinct > 50) return tl('field.values.many');
  return distinct === 1 ? tl('field.values.one') : tl('field.values', { n: distinct });
}

function Field(p: FieldProps): JSX.Element {
  const { f, sample, chips, open, onEdit } = p;
  const name = f.twin ? tl('field.twin', { field: f.name }) : f.name;
  const ref = { name: f.field.name, source: f.field.source, parsers: f.field.parsers };
  const own = useMemo(() => chips.filter((c) => c.field === ref.name), [chips, ref.name]);

  /** Only and Not; again on what is asked already takes that one back. */
  const pick = (v: RailValue, not: boolean) => {
    const asked = v.asked === (not ? 'not' : 'only');
    const chip = asked
      ? own.find(
          (c) => c.not === not && askedOf([c], v.value) !== null && c.can.includes('replace'),
        )
      : undefined;
    if (chip === undefined) {
      onEdit({ do: not ? 'not' : 'only', field: ref, values: [v.value] });
      return;
    }
    const rest = (chip.values ?? []).filter(
      (x) => askedOf([{ ...chip, values: [x] }], v.value) === null,
    );
    // Words that mean the same level go together.
    const same = new Set(chip.anyCase ? levelValues(v.value) : []);
    onEdit({ do: 'replace', at: chip, values: rest.filter((x) => !same.has(x.toLowerCase())) });
  };
  const shows = open || p.listed;
  return (
    <div role="rowgroup" className={cx(styles['field'])} data-field={ref.name}>
      <div role="row" className={cx(styles['head'])} data-rail-row="">
        <div role="gridcell" className={cx(styles['headCell'])}>
          <button
            type="button"
            className={cx(styles['open'])}
            aria-expanded={open}
            title={tl(open ? 'field.close' : 'field.open', { field: ref.name })}
            tabIndex={-1}
            onClick={p.onToggle}
          >
            <Icon name="chevron-right" />
            <span className={cx(styles['name'])}>{name}</span>
            <span className={cx(styles['srOnly'])}> </span>
            <span className={cx(styles['number'])}>{headOf(f)}</span>
          </button>
        </div>
        {f.asked && (
          <div role="gridcell">
            <button
              type="button"
              className={cx(styles['all'])}
              aria-label={tl('field.all', { field: name })}
              tabIndex={-1}
              onClick={() => {
                onEdit({ do: 'only', field: ref, values: [] });
              }}
            >
              {tl('field.all.short')}
            </button>
          </div>
        )}
      </div>
      {shows && f.view === 'range' && <Range f={f} chips={own} text={p.text} onEdit={onEdit} />}
      {/* The level is what most people want first, and a sample can miss a burst of errors. */}
      {open || (f.isLevel && p.listed) ? (
        <Counted {...p} own={own} pick={pick} />
      ) : (
        shows && (
          <>
            {f.view === 'values' &&
              f.values.map((v) => (
                <Value
                  key={v.value}
                  f={f}
                  v={v}
                  among={f.values}
                  share={(v.lines ?? 0) / Math.max(1, sample.lines)}
                  count={v.lines === null ? null : shownCount(v.lines, sample)}
                  onPick={pick}
                />
              ))}
            {f.view === 'many' && <TypeIt f={f} onType={p.onType} />}
          </>
        )
      )}
    </div>
  );
}

/** The way to a value of a field that nearly each line has its own of. */
function TypeIt({
  f,
  onType,
}: {
  readonly f: RailField;
  readonly onType: (field: string) => void;
}): JSX.Element {
  return (
    <div role="row" className={cx(styles['value'])} data-rail-row="">
      <div role="gridcell" className={cx(styles['valueCell'])}>
        <button
          type="button"
          className={cx(styles['type'])}
          tabIndex={-1}
          onClick={() => {
            onType(f.name);
          }}
        >
          {tl('field.type', { field: f.name })}
        </button>
      </div>
    </div>
  );
}

/** An opened field: its values counted in all lines, of the query without what it asks of this field. */
function Counted(
  p: FieldProps & {
    readonly own: readonly Chip[];
    readonly pick: (v: RailValue, not: boolean) => void;
  },
): JSX.Element {
  const { f, sample, ask, own } = p;
  const q = useMemo(() => withoutField(ask.q, f.field), [ask.q, f.field]);
  const { answer, old, loading, failed } = useFieldValues({ ...ask, q }, f.field);
  // Of another query, so not said to be of this one: marked, until the new ones are there.
  const others = q !== ask.q;
  const counted = answer !== null && answer.values.length > 0 ? answer : null;
  const values: readonly RailValue[] =
    counted === null
      ? f.values
      : counted.values.map((v) => ({ ...v, asked: askedOf(own, v.value) }));
  // The counts are about the lines looked at for them: without this field's own filter these are others than the page's.
  const about = counted?.sample ?? sample;
  const all =
    counted === null
      ? sample.lines
      : (counted.lines ?? counted.values.reduce((n, v) => n + v.lines, 0));
  const note = failed
    ? tl('field.counted.failed')
    : answer === null || old
      ? tl('field.counting')
      : answer.exact
        ? (answer.lines === null
            ? tl('field.counted.all')
            : tl('field.counted', { lines: countText(answer.lines) })) +
          (others ? tl('field.counted.others') : '')
        : answer.reason === null
          ? null
          : tl(`field.estimate.${answer.reason}`, { field: f.name });
  return (
    <>
      {p.open && (
        <div role="row" className={cx(styles['noteRow'])}>
          <div role="gridcell">
            <span role="status" aria-busy={loading}>
              {note}
            </span>
          </div>
        </div>
      )}
      {f.isLevel && others && !p.open && (
        <div role="row" className={cx(styles['noteRow'])}>
          <div role="gridcell">{tl('field.level.others')}</div>
        </div>
      )}
      {values.map((v) => (
        <Value
          key={v.value}
          f={f}
          v={v}
          among={values}
          old={old && counted !== null}
          share={(v.lines ?? 0) / Math.max(1, all)}
          count={
            v.lines === null
              ? null
              : counted?.exact === true
                ? { kind: 'exact', text: shortCount(v.lines) }
                : shownCount(v.lines, about)
          }
          onPick={p.pick}
        />
      ))}
      {(f.view === 'many' || counted?.more === true) && <TypeIt f={f} onType={p.onType} />}
    </>
  );
}

function Value({
  f,
  v,
  among,
  old = false,
  share,
  count,
  onPick,
}: {
  readonly f: RailField;
  readonly v: RailValue;
  /** The values it stands with. */
  readonly among: readonly RailValue[];
  /** Counted for another query. */
  readonly old?: boolean;
  readonly share: number;
  readonly count: ReturnType<typeof shownCount> | null;
  readonly onPick: (v: RailValue, not: boolean) => void;
}): JSX.Element {
  const words = v.value === '' ? tl('field.empty') : v.value;
  const what = { field: f.name, value: words };
  const asked = v.asked === null ? null : tl(`field.asked.${v.asked}`);
  const parts = inTwo(
    words,
    among.map((a) => a.value),
  );
  return (
    <div
      role="row"
      className={cx(styles['value'])}
      ref={cssVar('--share', String(Math.min(1, share)))}
      data-rail-row=""
      data-asked={v.asked ?? undefined}
      data-old={old ? '' : undefined}
      {...(parts === null ? {} : { onPointerEnter: markCut, onFocus: markCut })}
      {...(f.isLevel ? { 'data-level': levelValues(v.value)[0] } : {})}
    >
      <div role="gridcell" className={cx(styles['valueCell'])}>
        <button
          type="button"
          className={cx(styles['main'])}
          tabIndex={-1}
          onClick={() => {
            onPick(v, false);
          }}
        >
          {/* Its name is what it says, with what the eye sees around it. */}
          <span className={cx(styles['srOnly'])}>{`${f.name} `}</span>
          {parts === null ? (
            <span className={cx(styles['words'])}>{words}</span>
          ) : (
            <>
              <span className={cx(styles['srOnly'])}>{words}</span>
              <span className={cx(styles['words'], styles['twoParts'])} aria-hidden="true">
                <span data-begin="">{parts[0]}</span>
                <span data-end="">{parts[1]}</span>
              </span>
            </>
          )}
          {count !== null && (
            <span className={cx(styles['srOnly'])}>
              {count.kind === 'about' ? tl('field.about') : ', '}
            </span>
          )}
          <span className={cx(styles['number'])}>{count?.text}</span>
          {asked !== null && <span className={cx(styles['srOnly'])}>{`, ${asked}`}</span>}
        </button>
      </div>
      {([false, true] as const).map((not) => (
        <div key={String(not)} role="gridcell">
          <button
            type="button"
            className={cx(styles['act'])}
            data-act={not ? 'not' : 'only'}
            aria-label={tl(not ? 'field.not.of' : 'field.only.of', what)}
            aria-pressed={v.asked === (not ? 'not' : 'only')}
            tabIndex={-1}
            onClick={() => {
              onPick(v, not);
            }}
          >
            {tl(not ? 'field.not' : 'field.only')}
          </button>
        </div>
      ))}
      {parts !== null && (
        <span className={cx(styles['whole'])} data-whole="" aria-hidden="true">
          {words}
        </span>
      )}
    </div>
  );
}

/** Whether the name has no room now; then the whole of it shows below, under the pointer and the focus (`data-cut`). */
function markCut(e: SyntheticEvent<HTMLElement>): void {
  const begin = e.currentTarget.querySelector('[data-begin]');
  e.currentTarget.toggleAttribute(
    'data-cut',
    begin !== null && begin.scrollWidth > begin.clientWidth,
  );
}

/** Two ends for a number: those of the query, until others are typed. */
function Range({
  f,
  chips,
  text,
  onEdit,
}: {
  readonly f: RailField;
  readonly chips: readonly Chip[];
  readonly text: string;
  readonly onEdit: (e: Edit) => void;
}): JSX.Element {
  const asked = useMemo(() => endsOf(text, f.field.name), [text, f.field.name]);
  const written = [String(asked.from?.value ?? ''), String(asked.to?.value ?? '')];
  const [ends, setEnds] = useState(written);
  const [seen, setSeen] = useState(written.join(' '));
  if (seen !== written.join(' ')) {
    setSeen(written.join(' '));
    setEnds(written);
  }
  const [bad, setBad] = useState(false);
  const { type, min, max } = f.field;
  const errorId = useId();
  const example = type === 'duration' ? '2h' : type === 'bytes' ? '10KB' : '500';
  const apply = () => {
    const bounds = ends.flatMap((v, k): Bound[] =>
      v.trim() === ''
        ? []
        : // An end that wasn't changed is compared as the query does: above 100 stays above 100.
          v.trim() === written[k]
          ? [(k === 0 ? asked.from : asked.to) ?? { op: '>=', value: v.trim() }]
          : [{ op: k === 0 ? '>=' : '<=', value: v.trim() }],
    );
    const good = bounds.every((b) => numberKind(String(b.value)) !== null);
    setBad(!good);
    if (!good || (bounds.length === 0 && chips.length === 0)) return;
    const { name, source, parsers } = f.field;
    onEdit({ do: 'range', field: { name, source, parsers }, bounds });
  };
  const input = (k: 0 | 1) => (
    <input
      type="text"
      inputMode="decimal"
      value={ends[k]}
      placeholder={String((k === 0 ? min : max) ?? example)}
      aria-label={tl(k === 0 ? 'field.from.of' : 'field.to.of', { field: f.name })}
      aria-invalid={bad}
      {...(bad ? { 'aria-describedby': errorId } : {})}
      onChange={(e) => {
        const v = e.target.value;
        setBad(false);
        setEnds(k === 0 ? [v, ends[1] ?? ''] : [ends[0] ?? '', v]);
      }}
      onKeyDown={(e) => {
        // The arrows are the field's.
        e.stopPropagation();
        if (e.key === 'Enter') apply();
      }}
    />
  );
  return (
    <>
      <div role="row" className={cx(styles['range'])}>
        <div role="gridcell">{input(0)}</div>
        <span aria-hidden="true">–</span>
        <div role="gridcell">{input(1)}</div>
        <div role="gridcell">
          <button
            type="button"
            className={cx(styles['act'])}
            aria-label={tl('field.range', { field: f.name })}
            onClick={apply}
          >
            {tl('field.range.short')}
          </button>
        </div>
      </div>
      {bad && (
        <div role="row" className={cx(styles['noteRow'])}>
          <div role="gridcell" id={errorId}>
            <span role="alert">{tl('field.range.bad', { example })}</span>
          </div>
        </div>
      )}
    </>
  );
}

const WIDTHS = [
  [3, 70, 40, 55],
  [2, 85, 60],
  [4, 50, 65, 35, 45],
  [3, 90, 30, 60],
] as const;

/** Grey rows of the size of what comes. */
function Skeleton(): JSX.Element {
  return (
    <>
      <p role="status" className={cx(styles['srOnly'])}>
        {tl('fields.loading')}
      </p>
      <div aria-hidden="true" className={cx(styles['skeleton'])} data-skeleton="">
        {WIDTHS.map(([, ...rows], k) => (
          <div key={k} className={cx(styles['field'])}>
            <i ref={cssVar('--w', '30%')} />
            {rows.map((w) => (
              <i key={w} ref={cssVar('--w', `${String(w)}%`)} />
            ))}
          </div>
        ))}
      </div>
    </>
  );
}

/** One stop for Tab in a grid of buttons, and the keys between them. */
function useGridKeys(grid: React.RefObject<HTMLDivElement | null>) {
  const last = useRef<{ readonly row: number; readonly cell: number }>({ row: 0, cell: 0 });
  const rowsOf = () => [...(grid.current?.querySelectorAll<HTMLElement>('[data-rail-row]') ?? [])];
  const cellsOf = (row: HTMLElement | undefined) => [...(row?.querySelectorAll('button') ?? [])];

  // After every render: the rows may be others.
  useLayoutEffect(() => {
    const el = grid.current;
    if (el === null) return undefined;
    const settle = () => {
      const rows = rowsOf();
      const row = rows[Math.min(last.current.row, rows.length - 1)];
      const cells = cellsOf(row);
      const stop = cells[Math.min(last.current.cell, cells.length - 1)];
      for (const b of el.querySelectorAll<HTMLButtonElement>('[data-rail-row] button')) {
        const to = b === stop ? 0 : -1;
        if (b.tabIndex !== to) b.tabIndex = to;
      }
    };
    settle();
    const onFocusIn = (e: FocusEvent) => {
      const row = (e.target as Element).closest<HTMLElement>('[data-rail-row]');
      if (row === null) return;
      last.current = {
        row: rowsOf().indexOf(row),
        cell: Math.max(0, cellsOf(row).indexOf(e.target as HTMLButtonElement)),
      };
      settle();
    };
    el.addEventListener('focusin', onFocusIn);
    return () => {
      el.removeEventListener('focusin', onFocusIn);
    };
  });

  return (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const row = (e.target as Element).closest<HTMLElement>('[data-rail-row]');
    if (row === null || e.ctrlKey || e.metaKey || e.altKey) return;
    const rows = rowsOf();
    const at = rows.indexOf(row);
    const cells = cellsOf(row);
    const cell = cells.indexOf(e.target as HTMLButtonElement);
    const go = (to: number) => {
      const next = cellsOf(rows[Math.max(0, Math.min(rows.length - 1, to))]);
      next[Math.min(cell, next.length - 1)]?.focus();
    };
    switch (e.key) {
      case 'ArrowDown':
        go(at + 1);
        break;
      case 'ArrowUp':
        go(at - 1);
        break;
      case 'ArrowRight':
        cells[cell + 1]?.focus();
        break;
      case 'ArrowLeft':
        cells[cell - 1]?.focus();
        break;
      case 'Home':
        go(0);
        break;
      case 'End':
        go(rows.length - 1);
        break;
      case 'o':
        row.querySelector<HTMLButtonElement>('[data-act="only"]')?.click();
        break;
      case 'x':
        row.querySelector<HTMLButtonElement>('[data-act="not"]')?.click();
        break;
      default:
        return;
    }
    e.preventDefault();
  };
}
