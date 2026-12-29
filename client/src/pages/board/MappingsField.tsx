/**
 * The editor of value mappings, "0 is DOWN in red" (#423; VIZ-141, VIZ-144, VIZ-067, T28-005, T28 §4.2): one row for
 * each, with what it takes (When), its text (Show) and its colour, and always one empty row that becomes a mapping
 * with its first valid When and a text or a colour. The panel editor's section Mappings (`MappingsSection`), an
 * override's card and a table column's popover share it.
 *
 * By keys: Tab goes through a row, Enter on to the next one's When, Alt and the arrows move the row. The values that the
 * preview has now make a row each at a press. What is typed is kept beside the last valid mapping (`mappingRows.ts`),
 * and what may mislead is said where it is (`mappingNotes.ts`).
 */
import {
  memo,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent,
} from 'react';
import { Input, MenuTrigger, TextField } from 'react-aria-components';
import type { DataPanelSpec, FieldMapping } from '../../api/types';
import { MAX_NO_VALUE } from '../../boards/fields';
import { isNewer } from '../../boards/fieldsEditor';
import type { ValueNow } from '../../boards/fieldValues';
import { healthyOverAny, meanGap, rangeGap, takenBy } from '../../boards/mappingNotes';
import {
  copyRow,
  editRow,
  isDraftRow,
  listOf,
  matchOf,
  moveRow,
  reconcileRows,
  rowIssue,
  rowsOf,
  sameList,
  settleRows,
  type MappingRow,
  type RowIssue,
} from '../../boards/mappingRows';
import { matchText, parseMatch, refusalOf, type Holds } from '../../boards/mappingText';
import { tp } from '../../boards/t';
import type { FieldFormat } from '../../engine/api';
import { t } from '../../i18n/t';
import { usePoliteAnnouncer } from '../../kit/announce';
import { Button } from '../../kit/Button';
import { cx } from '../../kit/cx';
import { IconButton } from '../../kit/IconButton';
import { Menu, MenuItem } from '../../kit/Menu';
import { Popover } from '../../kit/Popover';
import { StateEncoding } from '../../theme/stateEncoding';
import { formatField } from '../../vis/fieldFormat';
import { mappingAt } from '../../vis/mappings';
import { textLooks } from '../../vis/table/textMappings';
import type { Thresholds } from '../../vis/thresholds';
import { MAX_MAPPING_TEXT, MAX_MAPPINGS } from '../../vis/valueMappings';
import { useRevealedRows } from './afterFirstFrame';
import { MappingDraftsContext, type Owner } from './mappingDrafts';
import { MappingColour, mappingColourName } from './MappingColour';
import styles from './MappingsField.module.css';

export interface MappingsFieldProps {
  readonly kind: DataPanelSpec['vis']['kind'];
  /** For all of the panel's values, those of one override, or a table's column. */
  readonly at: 'panel' | 'card' | 'column';
  readonly value: readonly FieldMapping[] | undefined;
  /** Numbers, a table's labels, or both. */
  readonly holds: Holds;
  /** Mappings from elsewhere apply until there are some here. */
  readonly inherited: boolean;
  /** How the values read without a mapping; null: as their numbers. */
  readonly reads: FieldFormat | null;
  /** The thresholds in force for these values, each once: the panel's, or their fields' own (`fieldJudges.ts`). */
  readonly thresholds: readonly Thresholds[];
  /** The values are means (`showsMean`). */
  readonly mean: boolean;
  /** What the preview has now, and whether how often says something (`valuesNow`). */
  readonly now: readonly ValueNow[];
  readonly counted: boolean;
  /** Save errors by the pointer under the list. */
  readonly errorAt: (suffix: string) => string | null;
  readonly readOnly: boolean;
  /** The next list, `typing` when it came from a keystroke in a text field; undefined: none of its own. */
  readonly onChange: (next: readonly FieldMapping[] | undefined, typing: boolean) => void;
  /** Whose they are, by which what is typed is held (`mappingDrafts.ts`). */
  readonly owner: Owner;
  /** It is asked about what is typed (`mappingDrafts.ts`): the part it is in opens. */
  readonly onAsked?: () => void;
}

/** What `m` shows, in words: its text, its colour, or both. */
const showsOf = (m: FieldMapping): string =>
  [m.text, m.colour === undefined ? undefined : mappingColourName(m.colour)]
    .filter((x) => x !== undefined)
    .join(', ');

/** A text that may have been meant as a number. */
const LIKE_NUMBER = /^[+\-−.,\d]/;

/**
 * What a match says besides what is typed: a number in the panel's unit, or what the quotes and slashes mean. `kept`: a
 * text that may have been meant as a number, which is said all the time.
 */
function readingOf(
  match: FieldMapping['match'],
  format: FieldFormat | null,
): { readonly text: string; readonly kept: boolean } | null {
  switch (match.kind) {
    case 'text': {
      const text = match.text ?? '';
      if (text === '') return { text: tp('mappings.reads.empty'), kept: false };
      const kept = LIKE_NUMBER.test(text);
      return kept || matchText(match) !== text
        ? { text: tp('mappings.reads.text', { text }), kept }
        : null;
    }
    case 'regex':
      return { text: tp('mappings.reads.pattern'), kept: false };
    case 'value':
    case 'range': {
      const typed = matchText(match);
      const shown = matchText(match, (v) => (format === null ? String(v) : formatField(v, format)));
      if (shown === typed) return null;
      return {
        text: match.kind === 'value' ? tp('mappings.reads', { typed, shown }) : shown,
        kept: false,
      };
    }
    default:
      return null;
  }
}

/** Why what stands under When is no match, and what to write. */
function refusalText(when: string, holds: Holds): string {
  const text = when.trim();
  switch (refusalOf(when, holds)) {
    case 'range':
      return tp('mappings.bad.range', { text });
    case 'zeros':
      return [
        tp('mappings.bad.zeros', { number: String(Number(text.replace('−', '-'))) }),
        ...(holds === 'both' ? [tp('mappings.bad.zerosText', { text })] : []),
      ].join(' ');
    case 'other':
      return tp(
        holds === 'numbers'
          ? 'mappings.bad.when'
          : holds === 'texts'
            ? 'mappings.bad.whenOnlyTexts'
            : 'mappings.bad.whenTexts',
      );
  }
}

function issueText(issue: RowIssue | 'full' | 'waits', r: MappingRow, holds: Holds): string {
  const was = r.stored;
  switch (issue) {
    case 'when':
      return [
        refusalText(r.when, holds),
        ...(was === null ? [] : [tp('mappings.keepsWhen', { when: matchText(was.match) })]),
      ].join(' ');
    case 'long':
    case 'nothing':
      return [
        issue === 'long'
          ? tp('mappings.bad.long', { n: MAX_MAPPING_TEXT })
          : tp('mappings.bad.nothing'),
        ...(was?.text === undefined ? [] : [tp('mappings.keepsText', { text: was.text })]),
      ].join(' ');
    case 'full':
      return tp('mappings.bad.full', { n: MAX_MAPPINGS });
    case 'texts':
    case 'ranges':
    case 'waits':
      return tp(`mappings.bad.${issue}`);
  }
}

type RowAction = 'up' | 'down' | 'duplicate' | 'remove';
type RowPart = 'when' | 'show' | 'colour' | 'menu';
type RowEdit = Parameters<typeof editRow>[1];

interface RowProps {
  readonly row: MappingRow;
  readonly index: number;
  /** How many rows store something, and whether there is room for another. */
  readonly count: number;
  readonly holds: Holds;
  /** A close has asked about what is typed in it. */
  readonly asked: boolean;
  readonly reads: FieldFormat | null;
  /** What there is to say about it, one line each. */
  readonly notes: string;
  readonly error: string | null;
  readonly seriesOff: string | null;
  readonly readOnly: boolean;
  readonly onEdit: (id: number, edit: RowEdit, typing: boolean) => void;
  readonly onAction: (id: number, action: RowAction, from: RowPart) => void;
  /** Enter: on to the next row. */
  readonly onNext: (id: number) => void;
}

const Row = memo(function Row(p: RowProps): JSX.Element {
  const { row, index, readOnly, holds, asked } = p;
  const { stored } = row;
  const n = index + 1;
  const noteId = useId();
  // What is wrong is said once its field is left, or where Enter was pressed on it.
  const [focus, setFocus] = useState<RowPart | null>(null);
  const [pressed, setPressed] = useState(false);
  const newer = stored !== null && isNewer(stored);
  const lacks = rowIssue(row, holds);
  const issue =
    lacks === null && stored === null && row.when !== ''
      ? p.count >= MAX_MAPPINGS
        ? 'full'
        : 'waits'
      : lacks;
  const waits =
    (issue === 'when' && focus === 'when' && !pressed) || (issue === 'nothing' && focus !== null);
  const shown = waits && !asked ? null : issue;
  const match = newer ? null : matchOf(row, holds);
  const reading = match === null ? null : readingOf(match, p.reads);
  const said = [
    shown === null
      ? null
      : [issueText(shown, row, holds), ...(asked ? [tp('mappings.closing')] : [])].join(' '),
    p.error,
  ].filter((x) => x !== null);
  const notes = p.notes === '' ? [] : p.notes.split('\n');
  const partOf = (el: Element): RowPart =>
    (el.closest<HTMLElement>('[data-part]')?.dataset['part']?.slice(4) ?? 'when') as RowPart;
  const onKeyDown = (e: KeyboardEvent<HTMLElement>): void => {
    // A menu's keys come through here too, from outside the row.
    const from = e.target as Element;
    if (readOnly || !e.currentTarget.contains(from) || e.nativeEvent.isComposing) return;
    if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      e.preventDefault();
      e.stopPropagation();
      p.onAction(row.id, e.key === 'ArrowUp' ? 'up' : 'down', partOf(from));
      return;
    }
    if (e.key !== 'Enter' || e.altKey || e.ctrlKey || e.metaKey || partOf(from) === 'menu') return;
    // Not the form's Enter.
    e.preventDefault();
    e.stopPropagation();
    if (partOf(from) !== 'when' || issue === 'waits') p.onNext(row.id);
    else if (issue === 'when') setPressed(true);
    else e.currentTarget.querySelector<HTMLElement>('[data-part="map-show"]')?.focus();
  };
  const field = (id: 'when' | 'show', value: string, invalid: boolean): JSX.Element => (
    <TextField
      aria-label={tp(`mappings.${id}`)}
      value={value}
      isDisabled={readOnly || newer}
      isInvalid={invalid}
      validationBehavior="aria"
      autoComplete="off"
      className={cx(styles[id])}
      {...(said.length + notes.length === 0 ? {} : { 'aria-describedby': noteId })}
      onChange={(s) => {
        setPressed(false);
        p.onEdit(row.id, { [id]: s }, true);
      }}
    >
      <Input
        className={cx(styles['input'])}
        data-part={`map-${id}`}
        {...(id === 'when' && stored === null ? { placeholder: tp('mappings.add') } : {})}
      />
    </TextField>
  );
  return (
    // The keys are those of the fields in it.
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
    <div
      role="group"
      aria-label={
        stored === null
          ? tp('mappings.rowNew')
          : newer
            ? tp('mappings.rowNewer', { n })
            : tp('mappings.row', { n, when: matchText(stored.match), what: showsOf(stored) })
      }
      className={cx(styles['row'])}
      data-mapping={row.id}
      onKeyDownCapture={onKeyDown}
      onFocus={(e) => {
        if (e.currentTarget.contains(e.target)) setFocus(partOf(e.target));
      }}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setFocus(null);
        setPressed(false);
      }}
    >
      {field('when', row.when, shown === 'when' || shown === 'texts' || shown === 'ranges')}
      {field('show', row.show, shown === 'nothing' || shown === 'long')}
      {match !== null && (
        <div className={cx(styles['colours'])}>
          <MappingColour
            value={row.colour}
            readOnly={readOnly}
            seriesOff={p.seriesOff}
            reading={reading?.text ?? null}
            readingKept={reading?.kept === true}
            onChange={(colour) => {
              p.onEdit(row.id, { colour }, false);
            }}
          />
        </div>
      )}
      {stored !== null && (
        <MenuTrigger>
          <IconButton
            icon="ellipsis"
            aria-label={tp('mappings.menu', { n })}
            className={cx(styles['menu'])}
            isDisabled={readOnly}
            data-part="map-menu"
          />
          <Popover placement="bottom end">
            <Menu
              aria-label={tp('mappings.menu', { n })}
              onAction={(key) => {
                p.onAction(row.id, key as RowAction, 'menu');
              }}
            >
              <MenuItem id="up" isDisabled={index === 0}>
                {t('editor.fields.moveUp')}
              </MenuItem>
              <MenuItem id="down" isDisabled={n >= p.count}>
                {t('editor.fields.moveDown')}
              </MenuItem>
              <MenuItem id="duplicate" isDisabled={p.count >= MAX_MAPPINGS}>
                {t('editor.fields.duplicate')}
              </MenuItem>
              <MenuItem id="remove">{t('editor.fields.remove')}</MenuItem>
            </Menu>
          </Popover>
        </MenuTrigger>
      )}
      {(said.length > 0 || notes.length > 0 || newer) && (
        <div id={noteId} className={cx(styles['notes'])}>
          {said.map((x) => (
            <p key={x} role="alert" className={cx(styles['error'])}>
              {x}
            </p>
          ))}
          {newer && <p>{tp('mappings.newer')}</p>}
          {notes.map((x) => (
            <p key={x}>{x}</p>
          ))}
        </div>
      )}
    </div>
  );
});

/** A value of now as it is typed under When, and the place in `list` of the mapping that takes it (−1: none). */
function chipOf(
  value: number | string,
  list: readonly FieldMapping[],
  holds: Holds,
): { readonly when: string; readonly at: number } {
  if (typeof value === 'number')
    return { when: matchText({ kind: 'value', value }), at: mappingAt(value, list) };
  const hit = textLooks([value], list)[0] ?? null;
  // A label's 200 is a number to people, and a mapping of the number takes it; beside numbers it is the text.
  const plain = holds === 'texts' && parseMatch(value, holds)?.kind === 'value';
  return {
    when: plain ? value : matchText({ kind: 'text', text: value }),
    at: hit === null ? -1 : list.indexOf(hit),
  };
}

export function MappingsField(p: MappingsFieldProps): JSX.Element {
  const { value, holds, kind, at, readOnly, inherited, onAsked } = p;
  const root = useRef<HTMLDivElement>(null);
  const offId = useId();
  const drafts = useContext(MappingDraftsContext);
  const { id: ownerId, about: ownerOf } = p.owner;
  const [rows, setRows] = useState(() => {
    const kept = drafts?.kept({ id: ownerId, about: ownerOf }) ?? null;
    return kept === null ? rowsOf(value) : reconcileRows(kept, value);
  });
  const [seen, setSeen] = useState(value);
  if (!Object.is(seen, value)) {
    setSeen(value);
    setRows(reconcileRows(rows, value));
  }
  const [removed, setRemoved] = useState<{ readonly row: MappingRow; readonly at: number } | null>(
    null,
  );
  const { text: said, announce } = usePoliteAnnouncer();
  const shownRows = useRevealedRows(rows.length, 4);
  // The same object while it says the same, so that a keystroke draws one row.
  const readsKey = JSON.stringify(p.reads);
  const reads = useMemo(() => JSON.parse(readsKey) as FieldFormat | null, [readsKey]);

  // Where the focus goes once the next render is on screen; `later`: after a menu has given it back.
  const target = useRef<{ readonly sel: string; readonly later: boolean } | null>(null);
  const waiting = useRef({ frame: 0, timer: 0 });
  const focusOn = useCallback((id: number, part: RowPart, later = false): void => {
    target.current = { sel: `[data-mapping="${String(id)}"] [data-part="map-${part}"]`, later };
  }, []);
  // What is typed and not stored: the window asks about it before it closes.
  const report = drafts?.report;
  const id = useId();
  const draft = readOnly ? undefined : rows.find((r) => isDraftRow(r, holds));
  const typed =
    draft === undefined ? null : JSON.stringify(rows.map((r) => [r.id, r.when, r.show, r.colour]));
  useEffect(() => {
    report?.(id, typed);
  }, [report, id, typed]);
  useEffect(
    () => () => {
      report?.(id, null);
    },
    [report, id],
  );
  // Held above the sections: another visualisation builds this anew, or has no mappings for a while.
  const keep = drafts?.keep;
  const leave = drafts?.leave;
  useEffect(() => {
    keep?.({ id: ownerId, about: ownerOf }, typed === null ? null : rows);
  }, [keep, ownerId, ownerOf, typed, rows]);
  useEffect(
    () => () => {
      leave?.({ id: ownerId, about: ownerOf });
    },
    [leave, ownerId, ownerOf],
  );
  const question = drafts?.asked ?? null;
  const asked = typed !== null && question?.typed.get(id) === typed;
  useEffect(() => {
    if (question?.target !== id || draft === undefined) return;
    onAsked?.();
    const lacks = rowIssue(draft, holds);
    focusOn(draft.id, lacks === 'nothing' || lacks === 'long' ? 'show' : 'when', true);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per question
  }, [question]);

  // After the question's: it says where to.
  useEffect(() => {
    const to = target.current;
    if (to === null) return;
    target.current = null;
    const go = (): void => {
      const el = root.current?.querySelector<HTMLElement>(to.sel);
      (el?.matches('input, button') === true
        ? el
        : el?.querySelector<HTMLElement>('input:checked, button')
      )?.focus();
    };
    if (!to.later) {
      go();
      return;
    }
    cancelAnimationFrame(waiting.current.frame);
    window.clearTimeout(waiting.current.timer);
    waiting.current.frame = requestAnimationFrame(() => {
      waiting.current.timer = window.setTimeout(() => {
        // A menu that was opened since has the focus, and would close without it.
        if (root.current?.querySelector('[aria-haspopup][aria-expanded="true"]') == null) go();
      }, 0);
    });
  });
  useEffect(() => {
    const w = waiting.current;
    return () => {
      cancelAnimationFrame(w.frame);
      window.clearTimeout(w.timer);
    };
  }, []);

  const commit = (next: readonly MappingRow[], typing: boolean): void => {
    const full = settleRows(next, holds);
    setRows(full);
    const list = listOf(full);
    if (sameList(list, value)) return;
    // An emptied list stays empty where others would come back in its place.
    p.onChange(list.length > 0 ? list : inherited ? [] : undefined, typing);
  };
  // The latest of everything, so that the rows' callbacks stay the same and a keystroke draws one row.
  const latest = useRef({ rows, commit, holds });
  useLayoutEffect(() => {
    latest.current = { rows, commit, holds };
  });
  const onEdit = useCallback((id: number, edit: RowEdit, typing: boolean): void => {
    const now = latest.current;
    now.commit(
      now.rows.map((r) => (r.id === id ? editRow(r, edit, now.holds) : r)),
      typing,
    );
  }, []);
  const onNext = useCallback(
    (id: number): void => {
      const { rows: all, commit: store } = latest.current;
      const next = all[all.findIndex((r) => r.id === id) + 1];
      if (next !== undefined) focusOn(next.id, 'when');
      // A row that waits and is valid is stored now; else nothing changes, and the effect needs a render.
      if (next === undefined) store(all, false);
      else setRows([...all]);
    },
    [focusOn],
  );
  const onAction = useCallback(
    (id: number, action: RowAction, from: RowPart): void => {
      const { rows: all, commit: store } = latest.current;
      const i = all.findIndex((r) => r.id === id);
      const row = all[i];
      if (row === undefined) return;
      const menu = from === 'menu';
      if (action === 'up' || action === 'down') {
        const by = action === 'up' ? -1 : 1;
        const next = moveRow(all, i, by);
        if (next === all) return;
        setRemoved(null);
        store(next, false);
        announce(tp('mappings.moved', { n: i + by + 1, total: listOf(next).length }));
        focusOn(id, from, menu);
      } else if (action === 'duplicate') {
        const copy = copyRow(row);
        setRemoved(null);
        store([...all.slice(0, i + 1), copy, ...all.slice(i + 1)], false);
        focusOn(copy.id, 'when', menu);
      } else {
        setRemoved({ row, at: i });
        store(
          all.filter((r) => r !== row),
          false,
        );
        target.current = { sel: '[data-part="map-undo"]', later: true };
      }
    },
    [announce, focusOn],
  );
  const undo = (): void => {
    if (removed === null) return;
    commit([...rows.slice(0, removed.at), removed.row, ...rows.slice(removed.at)], false);
    focusOn(removed.row.id, 'menu');
    setRemoved(null);
  };

  const list = useMemo(() => listOf(rows), [rows]);
  // All the columns of a table: the numbers are for the ones, the texts for the others.
  const apart = kind === 'table' && at === 'panel';
  const { thresholds } = p;
  const notes = useMemo(
    () =>
      list.map((_m, i) => {
        const by = takenBy(list, i, apart);
        const over = by < 0 ? healthyOverAny(list, i, thresholds) : null;
        return [
          ...(by < 0 ? [] : [tp('mappings.taken', { n: by + 1 })]),
          ...(over === null
            ? []
            : [
                tp('mappings.healthy', {
                  value: String(over.value),
                  state: t(StateEncoding[over.state].label).toLowerCase(),
                }),
              ]),
        ].join('\n');
      }),
    [list, apart, thresholds],
  );
  const mean = p.mean ? meanGap(list) : null;
  const gap = holds === 'texts' ? null : rangeGap(list);
  const off =
    kind === 'gauge' ? tp('mappings.gauge') : kind === 'bullet' ? tp('mappings.bullet') : null;
  const about = [
    ...(mean === null ? [] : [tp('mappings.mean', { a: String(mean[0]), b: String(mean[1]) })]),
    ...(gap === null
      ? []
      : [
          gap[0] === gap[1]
            ? tp('mappings.gapAt', { a: String(gap[0]) })
            : tp('mappings.gap', { a: String(gap[0]), b: String(gap[1]) }),
        ]),
    ...(kind === 'line' ? [tp('mappings.line')] : []),
    ...(apart ? [tp('mappings.table')] : []),
  ];
  const chips = p.now.map((x) => ({ ...x, ...chipOf(x.value, list, holds) }));
  const press = (when: string, place: number): void => {
    const hit = rows[place];
    if (hit !== undefined) {
      focusOn(hit.id, 'show');
      setRows([...rows]);
      return;
    }
    const last = rows.at(-1);
    if (last === undefined || last.stored !== null) return;
    setRemoved(null);
    commit([...rows.slice(0, -1), editRow(last, { when }, holds)], false);
    focusOn(last.id, 'show');
  };

  // Only the last row stores nothing: a row's place is that of its mapping.
  const items = rows.slice(0, shownRows).map((row, i) => {
    const own = row.stored === null ? null : `/${String(i)}`;
    const error =
      own === null
        ? null
        : (['', '/match', '/text', '/colour'] as const)
            .map((x) => p.errorAt(`${own}${x}`))
            .find((x) => x !== null);
    return (
      <li key={row.id}>
        <Row
          row={row}
          index={i}
          count={list.length}
          holds={holds}
          asked={asked && isDraftRow(row, holds)}
          reads={reads}
          notes={own === null ? '' : (notes[i] ?? '')}
          error={error ?? null}
          seriesOff={off === null ? null : offId}
          readOnly={readOnly}
          onEdit={onEdit}
          onAction={onAction}
          onNext={onNext}
        />
      </li>
    );
  });
  if (removed !== null)
    items.splice(
      Math.min(removed.at, items.length),
      0,
      <li key="removed" className={cx(styles['removed'])}>
        <span>
          {isNewer(removed.row.stored ?? { match: { kind: 'value' } })
            ? tp('mappings.removedNewer')
            : tp('mappings.removed', {
                when: matchText(removed.row.stored?.match ?? { kind: 'text' }),
              })}
        </span>
        <Button
          variant="ghost"
          className={cx(styles['small'])}
          isDisabled={readOnly || list.length >= MAX_MAPPINGS}
          data-part="map-undo"
          onPress={undo}
        >
          {t('editor.fields.undo')}
        </Button>
      </li>,
    );
  const refusal = p.errorAt('');
  return (
    <div
      ref={root}
      className={cx(styles['root'], StateEncoding.failing.className)}
      data-mappings=""
    >
      <div className={cx(styles['heads'])}>
        <span aria-hidden="true">{tp('mappings.when')}</span>
        <span aria-hidden="true">{tp('mappings.show')}</span>
        {list.length === 0 && (
          <Button
            variant="ghost"
            className={cx(styles['small'], styles['upDown'])}
            aria-label={tp('mappings.upDown.does')}
            isDisabled={readOnly}
            onPress={() => {
              const next = rowsOf([
                {
                  match: { kind: 'value', value: 1 },
                  text: tp('mappings.up'),
                  colour: { role: 'state', state: 'ok' },
                },
                {
                  match: { kind: 'value', value: 0 },
                  text: tp('mappings.down'),
                  colour: { role: 'state', state: 'failing' },
                },
              ]);
              setRemoved(null);
              commit(next, false);
              const first = next[0];
              if (first !== undefined) focusOn(first.id, 'show');
            }}
          >
            {tp('mappings.upDown')}
          </Button>
        )}
      </div>
      <ul
        aria-label={tp('editor.fields.mappings')}
        className={cx(styles['list'])}
        data-part="mappings"
      >
        {items}
      </ul>
      {refusal !== null && (
        <p role="alert" className={cx(styles['error'])}>
          {refusal}
        </p>
      )}
      {list.length >= MAX_MAPPINGS && (
        <p className={cx(styles['note'])} role="status">
          {tp('mappings.limit', { n: MAX_MAPPINGS })}
        </p>
      )}
      {list.length === 0 && inherited && (
        <p className={cx(styles['note'], styles['follows'])}>
          {tp(value === undefined ? 'mappings.follows' : 'mappings.none')}
          {value === undefined && (
            <Button
              variant="ghost"
              className={cx(styles['small'])}
              isDisabled={readOnly}
              onPress={() => {
                p.onChange([], false);
                const first = rows[0];
                if (first !== undefined) focusOn(first.id, 'when');
              }}
            >
              {tp('mappings.noneHere')}
            </Button>
          )}
        </p>
      )}
      {chips.length > 0 && (
        <div className={cx(styles['now'])}>
          <span className={cx(styles['nowLabel'])}>
            {tp(at === 'panel' ? 'mappings.now' : 'mappings.nowHere')}
          </span>
          {chips.map(({ when, n, at: hit }) => {
            const m = list[hit];
            const state = m?.colour?.role === 'state' ? (m.colour.state ?? 'unknown') : null;
            const named = p.counted ? tp('mappings.now.times', { value: when, n }) : when;
            return (
              <button
                key={when}
                type="button"
                className={cx(styles['chip'], state !== null && StateEncoding[state].className)}
                disabled={readOnly || (hit < 0 && list.length >= MAX_MAPPINGS)}
                data-mapped={hit < 0 ? undefined : ''}
                aria-label={
                  m === undefined
                    ? tp('mappings.now.add', { value: named })
                    : tp('mappings.now.shows', { value: named, what: showsOf(m) })
                }
                onClick={() => {
                  press(when, hit);
                }}
              >
                {state !== null && (
                  <span className={cx(styles['glyph'])}>{StateEncoding[state].glyph}</span>
                )}
                <span className={cx(styles['value'])}>{when}</span>
                {p.counted && <span className={cx(styles['times'])}>×{n}</span>}
              </button>
            );
          })}
        </div>
      )}
      {about.map((x) => (
        <p key={x} className={cx(styles['note'])}>
          {x}
        </p>
      ))}
      {off !== null && (
        <p id={offId} className={cx(styles['note'])}>
          {off}
        </p>
      )}
      <p className={cx(styles['srOnly'])} aria-live="polite">
        {said}
      </p>
    </div>
  );
}

/** The text of a value that isn't there, beside the mappings: no mapping takes it (T28-005). */
export function NoValueField(p: {
  readonly value: string | undefined;
  readonly error: string | null;
  readonly readOnly: boolean;
  readonly onChange: (next: string | undefined) => void;
}): JSX.Element {
  const id = useId();
  return (
    <div className={cx(styles['noValue'], StateEncoding.failing.className)}>
      <TextField
        value={p.value ?? ''}
        isDisabled={p.readOnly}
        isInvalid={p.error !== null}
        validationBehavior="aria"
        autoComplete="off"
        aria-label={tp('mappings.noValue')}
        maxLength={MAX_NO_VALUE}
        className={cx(styles['noValueField'])}
        {...(p.error === null ? {} : { 'aria-describedby': id })}
        onChange={(s) => {
          p.onChange(s === '' ? undefined : s);
        }}
      >
        <span aria-hidden="true">{tp('mappings.noValue')}</span>
        <Input className={cx(styles['input'])} placeholder="—" data-part="map-noValue" />
      </TextField>
      {p.error !== null && (
        <p id={id} role="alert" className={cx(styles['error'])}>
          {p.error}
        </p>
      )}
    </div>
  );
}
