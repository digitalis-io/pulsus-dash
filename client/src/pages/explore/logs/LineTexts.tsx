/**
 * Text in the lines (T09-029): each filter of the line is a chip, read from the query's text, and one row is open above them:
 * an empty one to type in, which asks for nothing, or in its place that of the chip that was pressed. A person chooses what to
 * look for and writes it; `Enter`, leaving the row, the choice and *Aa* run it, and the first two fold it. What is surely
 * wrong is said there and not sent, and its row stays open, as does that of a filter the source refused.
 */
import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
  type JSX,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import type { Diagnostic } from '../../../editor/lang/types';
import type { Edit } from '../../../editor/lang/logql/edit';
import { lacksPlace } from '../../../editor/lang/logql/everything';
import { faultOf } from '../../../editor/lang/logql/faults';
import {
  lineRows,
  meaningOfAsk,
  slotOf,
  type LineAsk,
  type LineKind,
  type LineRow,
} from '../../../editor/lang/logql/lineTexts';
import { changesLine, readQuery } from '../../../editor/lang/logql/read';
import {
  follow,
  NO_ITEMS,
  ready,
  type LineItem,
  type LineItems,
} from '../../../explore/logs/lineItems';
import { askWords, choiceOf, choiceWords, type Choice } from '../../../explore/logs/lineWords';
import { useDraft, type Draft } from '../../../explore/query/draft';
import { tl } from '../../../i18n/messages.logPage';
import { t } from '../../../i18n/t';
import { ChipRow } from '../../../kit/Bar';
import { cx } from '../../../kit/cx';
import { Icon } from '../../../kit/Icon';
import { Select, type SelectOption } from '../../../kit/Select';
import { Tip, useTip } from '../browse/Tip';
import { LineChips } from './LineChips';
import styles from './LineTexts.module.css';

export interface LineTextsProps {
  readonly draft: Draft;
  /** False when it couldn't be made, which is said elsewhere. */
  readonly onEdit: (e: Edit) => boolean;
  /** What the source said of the query that ran. */
  readonly diagnostics: readonly Diagnostic[];
  /** Where the query looks. Once that is another, a row that had nowhere to look runs. */
  readonly place: string;
  /** Another one when another query has come, which no row of the one before is for (`TextQuery.visit`). */
  readonly visit: () => string;
  /** Where the focus goes when nothing here can take it. */
  readonly onLeave: () => void;
  /** What stands behind the chips of the texts, in their row. */
  readonly children: ReactNode;
}

/** More rows than this scroll, so that the lines below keep their room. */
const MOST_ROWS = 3;
const CASE_KEY = 'pulsus-dash.logTextCase';
const KINDS: readonly LineKind[] = ['text', 'pattern', 'address'];
const SIGN: Readonly<Record<LineKind, string>> = { text: 'ab', pattern: '.*', address: 'IP' };

/** Whether a new row tells large from small letters: what was chosen last. */
function startsAnyCase(): boolean {
  try {
    return localStorage.getItem(CASE_KEY) === 'any';
  } catch {
    return false;
  }
}

function keepCase(anyCase: boolean): void {
  try {
    if (anyCase) localStorage.setItem(CASE_KEY, 'any');
    else localStorage.removeItem(CASE_KEY);
  } catch {
    // Blocked: the next row begins as the first did.
  }
}

/** A row in which nothing is written yet, and that isn't in the query. */
const isBlank = (i: LineItem): boolean =>
  i.row === null && i.draft?.texts.every((x) => x.text === '') !== false;

/** With an empty row to type in, unless there is a new one already. */
function withBlank(s: LineItems, slot: number): LineItems {
  if (s.items.some((i) => i.row === null)) return s;
  const draft: LineAsk = {
    kind: 'text',
    not: false,
    anyCase: startsAnyCase(),
    texts: [{ text: '' }],
  };
  return {
    ...s,
    items: s.items.toSpliced(slot, 0, { id: s.next, row: null, draft }),
    next: s.next + 1,
  };
}

/** Scrolls the rows alone: the page stays where it is. */
function show(all: HTMLElement | null, one: string): void {
  const row = all?.querySelector(one)?.getBoundingClientRect();
  if (all === null || row === undefined) return;
  const view = all.getBoundingClientRect();
  if (row.bottom > view.bottom) all.scrollTop += row.bottom - view.bottom;
  else if (row.top < view.top) all.scrollTop += row.top - view.top;
}

/** The row that the source's answer is about, with its words; null when that isn't sure. */
function answerOf(items: readonly LineItem[], [d]: readonly Diagnostic[]) {
  if (d === undefined) return null;
  const unknown = t('explore.error.positionUnknown');
  const message = d.message.endsWith(unknown) ? d.message.slice(0, -unknown.length) : d.message;
  const about = items.filter(({ row }) =>
    d.positionKnown
      ? row !== null && row.from <= d.from && d.from < row.to
      : row?.ask != null &&
        row.ask.kind !== 'text' &&
        row.ask.texts.some((x) => message.includes(x.text)),
  );
  const [one] = about;
  return one === undefined || about.length > 1 ? null : { id: one.id, message };
}

/** What is surely wrong in a row, field by field, and the first of it. */
function faultsIn(ask: LineAsk, row: LineRow | null, isChanged: boolean) {
  const ran = row?.ask ?? null;
  const several = ask.texts.length > 1;
  // A field that is empty in the query as well is no fault, but says what it does.
  const isEmpty = (x: LineAsk['texts'][number]) =>
    x.text === '' &&
    !(x.was !== undefined && ran?.texts[x.was]?.text === '' && ask.kind !== 'address');
  const faults = ask.texts.map((x) =>
    isEmpty(x)
      ? several || row === null
        ? null
        : faultOf(ask.kind, '')
      : x.text === ''
        ? null
        : faultOf(
            ask.kind,
            ask.kind === 'address' ? x.text.replace(/\s+/g, '') : x.text,
            isChanged,
          ),
  );
  const isBare = ask.texts.every(isEmpty);
  const fault = faults.find((f) => f !== null) ?? (several && isBare ? 'empty' : null);
  return { faults, fault, isEmpty, isBare };
}

/**
 * Runs what leaving a row does, but while the pointer is down on a chip only once that press is done: another chip would move
 * the one that is pressed away from under it. Presses elsewhere, such as *Save*, need what was typed at once.
 */
function useAfterPress(chips: RefObject<HTMLElement | null>): (run: () => void) => void {
  const isDown = useRef(false);
  useEffect(() => {
    const down = (e: PointerEvent) => {
      isDown.current = chips.current?.contains(e.target as Node) === true;
    };
    const up = () => {
      isDown.current = false;
    };
    addEventListener('pointerdown', down, true);
    addEventListener('pointerup', up, true);
    addEventListener('pointercancel', up, true);
    return () => {
      removeEventListener('pointerdown', down, true);
      removeEventListener('pointerup', up, true);
      removeEventListener('pointercancel', up, true);
    };
  }, [chips]);
  return (run) => {
    if (!isDown.current) {
      run();
      return;
    }
    const ends = new AbortController();
    const end = () => {
      ends.abort();
      // After the click, which comes of the same press.
      setTimeout(run, 0);
    };
    addEventListener('pointerup', end, { signal: ends.signal });
    addEventListener('pointercancel', end, { signal: ends.signal });
  };
}

/** The row that a press on a chip opened, or a choice in the empty row. */
interface Opened {
  readonly id: number;
  /** It was written in the empty row: the focus goes on to the next one. */
  readonly isNew: boolean;
  /** Its focus is gone: it is there only as long as it can't be folded. */
  readonly left: boolean;
}

/** What gets the focus as soon as it is there: a field of a row, the empty row, or a part of a chip. */
type Want =
  | 'blank'
  | { readonly id: number; readonly k: number }
  | { readonly chip: number; readonly part: 'words' | 'remove' };

export function LineTexts(p: LineTextsProps): JSX.Element {
  const { draft, onEdit } = p;
  // At once, not a moment later as the chips: a press that follows a run is about the row that came of it.
  const text = useDraft(draft, (d) => d);
  const q = useMemo(() => readQuery(text), [text]);
  const [patterns, setPatterns] = useState<ReadonlySet<string>>(() => new Set());
  const rows = useMemo(() => lineRows(q, patterns), [q, patterns]);
  const slot = q.stages.slice(0, slotOf(q.stages)).filter((s) => s.kind === 'line').length;
  /** A new row goes behind the stages that change the line, and looks at the changed one. */
  const isNewChanged = q.stages.some(changesLine);
  const [state, setState] = useState(NO_ITEMS);
  let now = state;
  if (state.rows !== rows) {
    now = follow(state, rows, slot, isNewChanged);
  }
  /** Why no row can be added. */
  const no =
    q.kind === 'metric'
      ? tl('no.metric')
      : q.kind === 'hand' && !lacksPlace(q)
        ? tl('no.by-hand')
        : null;
  if (no === null) now = withBlank(now, slot);
  if (now !== state) setState(now);
  const items = no === null ? now.items : now.items.filter((i) => !isBlank(i));
  const answer = answerOf(items, p.diagnostics);
  const [opened, setOpened] = useState<Opened | null>(null);
  /** It can't be folded: it isn't run as it stands, something in it is wrong, or the source refused it. */
  const isStuck = ({ id, row, draft: typed }: LineItem) =>
    row !== null &&
    (typed !== null ||
      answer?.id === id ||
      (row.ask !== null && faultsIn(row.ask, row, row.changed).fault !== null));
  // The one row that is open anyway: what was typed in the empty one is kept until it is back.
  const isInPlace = (i: LineItem) => i.id === opened?.id && (!opened.left || i.draft !== null);
  const inPlace = items.find(isInPlace) ?? items.find((i) => i.row === null);
  const shown = items.filter((i) => i === inPlace || isStuck(i));
  const root = useRef<HTMLDivElement>(null);
  const row = useRef<HTMLDivElement>(null);
  const want = useRef<Want | null>(null);
  /** What a row asked that couldn't be run. */
  const waits = useRef<{ readonly ask: LineAsk; readonly visit: string } | null>(null);
  /** A row that is going: nothing of it runs any more. */
  const going = useRef<number | null>(null);
  const { tip, on } = useTip();

  const find = (id: number) => root.current?.querySelector(`[data-line="${String(id)}"]`);
  useLayoutEffect(() => {
    if (want.current === null) return;
    const w = want.current;
    let to: HTMLElement | null | undefined;
    if (w === 'blank') to = root.current?.querySelector<HTMLElement>('[data-blank] input');
    else if ('chip' in w) {
      const parts = row.current?.querySelectorAll<HTMLElement>(
        `[data-text-chip="${String(w.chip)}"] button`,
      );
      to = parts?.[w.part === 'words' ? 0 : 1];
    } else {
      const one = find(w.id);
      to = one?.querySelectorAll('input')[w.k] ?? one?.querySelector('button');
    }
    if (to == null) return;
    want.current = null;
    to.focus();
    // To write on behind what is there.
    if (to instanceof HTMLInputElement) to.setSelectionRange(to.value.length, to.value.length);
  });

  // The empty row stays in sight where the rows scroll.
  const blank = shown.find(isBlank)?.id ?? null;
  useLayoutEffect(() => {
    if (blank !== null) show(root.current, `[data-line="${String(blank)}"]`);
  }, [blank, shown.length]);

  const setDraft = (id: number, a: LineAsk | null) => {
    setState((s) => ({
      ...s,
      items: s.items.map((i) => (i.id === id ? { ...i, draft: a } : i)),
    }));
  };

  /** Runs a row as it stands, unless something in it is wrong. Whether it did. */
  const commit = (i: LineItem, a: LineAsk): boolean => {
    const ran = i.row?.ask ?? null;
    const asks = ready(a, ran, i.row?.changed ?? isNewChanged);
    if (asks === null || going.current === i.id) return false;
    const meaning = meaningOfAsk(asks);
    if (patterns.has(meaning) !== (asks.kind === 'pattern')) {
      const next = new Set(patterns);
      if (asks.kind === 'pattern') next.add(meaning);
      else next.delete(meaning);
      setPatterns(next);
    }
    const isDone = onEdit({ do: 'line', at: i.row, ask: asks });
    waits.current = isDone ? null : { ask: a, visit: p.visit() };
    if (isDone && meaning === i.row?.meaning) setDraft(i.id, null);
    return isDone;
  };
  const isNewOne = (i: LineItem) => i.row === null || (i.id === opened?.id && opened.isNew);
  const toBlank = () => {
    if (no === null) want.current = 'blank';
    else p.onLeave();
  };
  /** Folds a row; the focus goes to its chip, or to the next empty row if it was written in that. */
  const fold = (i: LineItem) => {
    setOpened(null);
    if (isNewOne(i)) toBlank();
    else want.current = { chip: i.id, part: 'words' };
  };
  // What was asked before there was a query to ask it in, unless it has been changed since.
  const later = useRef<() => void>(() => undefined);
  useEffect(() => {
    later.current = () => {
      const w = waits.current;
      waits.current = null;
      if (w === null || w.visit !== p.visit()) return;
      const i = items.find((x) => x.draft === w.ask);
      if (i !== undefined) commit(i, w.ask);
    };
  });
  useEffect(() => {
    later.current();
  }, [p.place]);

  /** What was typed in a row runs as it is left, and it folds if nothing is wrong. */
  const leave = useRef<(id: number) => void>(() => undefined);
  useEffect(() => {
    leave.current = (id) => {
      const i = items.find((x) => x.id === id);
      if (i === undefined || find(id)?.contains(document.activeElement) === true) return;
      if (i.draft !== null) commit(i, i.draft);
      setOpened((o) => (o?.id === id ? { ...o, left: true } : o));
    };
  });
  const afterPress = useAfterPress(row);

  /** `next`: what has the focus then; null leaves it. */
  const remove = (i: LineItem, next: (() => void) | null) => {
    going.current = i.id;
    if (i.row === null) {
      setState((s) => ({ ...s, items: s.items.filter((x) => x.id !== i.id) }));
    } else {
      setState((s) => ({ ...s, gone: i.id }));
      if (!onEdit({ do: 'remove', at: i.row })) {
        setState(({ rows: of, items: all, next: id }) => ({ rows: of, items: all, next: id }));
        going.current = null;
        return;
      }
    }
    // Leaving it runs nothing any more.
    next?.();
    going.current = null;
  };

  const isAddress = (i: LineItem) => (i.draft ?? i.row?.ask)?.kind === 'address';
  const isOnlyAddress = items.some(isAddress) && items.every((i) => isBlank(i) || isAddress(i));

  const ofQuery = items.filter((i) => i.row !== null);
  const addressHint = isOnlyAddress ? tl('line.hint.address') : null;

  return (
    <>
      <div className={cx(styles['place'])}>
        <div
          ref={root}
          role="group"
          aria-label={tl('line.title')}
          className={cx(styles['texts'])}
          data-line-texts=""
          data-many={shown.length > MOST_ROWS ? '' : undefined}
          {...on}
        >
          {shown.map((i) => {
            const ask = i.draft ?? i.row?.ask ?? null;
            const words = ask === null ? (i.row?.source ?? '') : askWords(ask);
            const isOpen = i.id === opened?.id;
            const rest = {
              item: i,
              label: tl('line.row', { k: items.indexOf(i) + 1, n: items.length, words }),
              words,
              said: answer?.id === i.id ? answer.message : null,
              onRemove: () => {
                remove(i, toBlank);
              },
              onLeave: () => {
                afterPress(() => {
                  leave.current(i.id);
                });
              },
              onBack:
                i.row !== null && (isOpen || i.draft !== null)
                  ? () => {
                      setDraft(i.id, null);
                      fold(i);
                    }
                  : null,
            };
            return ask === null ? (
              <HandRow
                key={i.id}
                {...rest}
                onTurn={() => {
                  if (i.row !== null) onEdit({ do: 'negate', at: i.row });
                }}
              />
            ) : (
              <AskRow
                key={i.id}
                {...rest}
                ask={ask}
                isChanged={i.row?.changed ?? isNewChanged}
                hint={i.id === items.find(isAddress)?.id ? addressHint : null}
                onDraft={(a) => {
                  setDraft(i.id, a);
                }}
                onChoice={(a) => {
                  setOpened({ id: i.id, isNew: isNewOne(i), left: false });
                  setDraft(i.id, a);
                  commit(i, a);
                }}
                onEnter={(a) => {
                  if (i.draft === null ? i.row !== null : commit(i, a)) fold(i);
                }}
                onCase={(anyCase) => {
                  keepCase(anyCase);
                  setState((s) => ({
                    ...s,
                    items: s.items.map((x) =>
                      isBlank(x) && x.draft !== null ? { ...x, draft: { ...x.draft, anyCase } } : x,
                    ),
                  }));
                }}
                onField={(at) => {
                  want.current = { id: i.id, k: at };
                }}
              />
            );
          })}
          {no !== null && (
            <p className={cx(styles['no'])} data-line-no="">
              {no}
            </p>
          )}
          <Tip tip={tip} />
        </div>
      </div>
      <ChipRow ref={row}>
        <LineChips
          items={ofQuery}
          isOpen={(i) => shown.includes(i)}
          hint={addressHint}
          onOpen={(i) => {
            if (!isStuck(i)) setOpened({ id: i.id, isNew: false, left: false });
            want.current = { id: i.id, k: 0 };
            // One that is there already is no reason to draw anything.
            setState((s) => ({ ...s }));
          }}
          onRemove={(i, byKey) => {
            const next = ofQuery[ofQuery.indexOf(i) + 1];
            remove(
              i,
              !byKey
                ? null
                : next === undefined
                  ? toBlank
                  : () => {
                      want.current = { chip: next.id, part: 'remove' };
                    },
            );
          }}
          onLeave={p.onLeave}
        />
        {p.children}
      </ChipRow>
    </>
  );
}

interface RowProps {
  readonly item: LineItem;
  readonly label: string;
  readonly words: string;
  /** The source's answer about it. */
  readonly said: string | null;
  readonly onRemove: () => void;
  /** The focus is gone from it. */
  readonly onLeave: () => void;
  /** Brings back what ran and folds it; null where there is neither to do. */
  readonly onBack: (() => void) | null;
}

/** Whether a blur leaves the row: not to the list of choices, which is no part of it, and not to another window. */
const isLeft = (e: FocusEvent<HTMLDivElement>): boolean =>
  !e.currentTarget.contains(e.relatedTarget) &&
  e.relatedTarget?.closest('[role="listbox"]') == null &&
  document.activeElement !== e.target;

/** Escape on any control of a row, but not in the list of choices, which closes by it. */
function escape(e: KeyboardEvent<HTMLDivElement>, { onBack }: RowProps): void {
  if (e.key !== 'Escape' || onBack === null || e.defaultPrevented) return;
  if (e.nativeEvent.isComposing || !e.currentTarget.contains(e.target as Node)) return;
  e.preventDefault();
  e.stopPropagation();
  onBack();
}

const Remove = ({ words, onRemove }: RowProps): JSX.Element => (
  <button
    type="button"
    className={cx(styles['remove'])}
    aria-label={tl('line.remove', { words })}
    data-line-remove=""
    onClick={onRemove}
  >
    <Icon name="x" />
  </button>
);

const Changed = ({ item }: RowProps): JSX.Element | null =>
  item.row?.changed === true ? (
    <span className={cx(styles['changed'])} data-tip={tl('line.changed.tip')}>
      {tl('line.changed')}
    </span>
  ) : null;

/** A filter that no choice says exactly: as it is written, with the reason. */
function HandRow(p: RowProps & { readonly onTurn: () => void }): JSX.Element {
  const { row } = p.item;
  const hand = row?.hand ?? 'sign';
  return (
    // It is left when none of its controls has the focus any more.
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
    <div
      className={cx(styles['row'])}
      role="group"
      aria-label={p.label}
      data-line={p.item.id}
      // A press between its controls stays in it.
      tabIndex={-1}
      onBlur={(e) => {
        if (isLeft(e)) p.onLeave();
      }}
      onKeyDown={(e) => {
        escape(e, p);
      }}
    >
      <span className={cx(styles['sign'])} aria-hidden="true">
        <Icon name="pencil" />
      </span>
      <span className={cx(styles['byHand'])}>{tl('line.hand')}</span>
      <span className={cx(styles['fields'])}>
        <code className={cx(styles['source'])}>{row?.source}</code>
        <Changed {...p} />
      </span>
      <span className={cx(styles['more'])}>
        {hand !== 'sign' && hand !== 'variable' && (
          <button
            type="button"
            className={cx(styles['tool'])}
            aria-pressed={row?.not === true}
            data-tip={tl('line.turn.tip')}
            data-tip-focus=""
            onClick={p.onTurn}
          >
            {tl('line.turn')}
          </button>
        )}
      </span>
      <span />
      <Remove {...p} />
      <p className={cx(styles['note'])} data-wrong={hand === 'sign' ? '' : undefined}>
        {tl(`line.hand.${hand}`)}
      </p>
    </div>
  );
}

interface AskRowProps extends RowProps {
  readonly ask: LineAsk;
  /** It looks at a line that a stage before it has changed. */
  readonly isChanged: boolean;
  readonly hint: string | null;
  readonly onDraft: (a: LineAsk | null) => void;
  /** Another choice: it runs at once, and the row stays. */
  readonly onChoice: (a: LineAsk) => void;
  /** Runs it and folds it. */
  readonly onEnter: (a: LineAsk) => void;
  /** Whether capitals count was chosen: the next row begins so too. */
  readonly onCase: (anyCase: boolean) => void;
  /** This field gets the focus once it is there. */
  readonly onField: (k: number) => void;
}

function AskRow({ ask, ...p }: AskRowProps): JSX.Element {
  const noteId = useId();
  const { row, draft } = p.item;
  const several = ask.texts.length > 1;
  const { faults, fault, isEmpty, isBare } = faultsIn(ask, row, p.isChanged);
  const said = fault === null ? null : tl(`line.fault.${fault}`);
  const note =
    said !== null
      ? draft === null
        ? said
        : tl('line.notRun', { fault: said })
      : p.said !== null && draft === null
        ? tl('line.source', { message: p.said })
        : ask.texts.some((x) => x.text === '' && !isEmpty(x))
          ? tl(ask.not ? 'line.keeps.not' : 'line.keeps')
          : p.hint;
  const isWrong = said !== null || (p.said !== null && draft === null);
  const options = KINDS.flatMap((kind) =>
    (['', '.not'] as const).map((not): SelectOption<Choice> => {
      const id: Choice = `${kind}${not}`;
      return { id, label: choiceWords(id, several), group: tl(`line.group.${kind}`) };
    }),
  );
  const self = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = self.current;
    if (note === null || el?.contains(document.activeElement) !== true) return;
    show(el.parentElement, `[data-line="${String(p.item.id)}"]`);
  }, [note, p.item.id]);
  /** At once, with what was typed. */
  const change = (more: Partial<LineAsk>) => {
    p.onChoice({ ...ask, ...more });
  };
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>, k: number) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'Enter') p.onEnter(ask);
    else if (e.key === 'Escape' && row === null) p.onRemove();
    else if (e.key === 'Backspace' && several && ask.texts[k]?.text === '') {
      p.onField(Math.max(0, k - 1));
      p.onDraft({ ...ask, texts: ask.texts.toSpliced(k, 1) });
    } else return;
    e.preventDefault();
    e.stopPropagation();
  };
  const name = tl(`line.field.${ask.kind}`);
  return (
    // It is left when none of its controls has the focus any more.
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
    <div
      ref={self}
      className={cx(styles['row'])}
      role="group"
      aria-label={p.label}
      data-line={p.item.id}
      data-kind={ask.kind}
      data-not={ask.not ? '' : undefined}
      data-blank={isBlank(p.item) ? '' : undefined}
      tabIndex={-1}
      onBlur={(e) => {
        if (isLeft(e)) p.onLeave();
      }}
      onKeyDown={(e) => {
        escape(e, p);
      }}
    >
      <span className={cx(styles['sign'])} aria-hidden="true">
        {SIGN[ask.kind]}
      </span>
      <div className={cx(styles['choice'])}>
        <Select
          label={tl('line.choice')}
          hideLabel
          value={choiceOf(ask)}
          options={options}
          onChange={(c) => {
            change({
              kind: KINDS.find((kind) => c.startsWith(kind)) ?? 'text',
              not: c.endsWith('.not'),
            });
          }}
        />
      </div>
      <div className={cx(styles['fields'])}>
        {ask.texts.map((x, k) => (
          <span key={k} className={cx(styles['field'])}>
            {k > 0 && <span className={cx(styles['or'])}>{tl('line.or')}</span>}
            <input
              className={cx(styles['input'])}
              value={x.text}
              placeholder={k === 0 ? name : ''}
              aria-label={
                several ? tl('line.field.n', { name, k: k + 1, n: ask.texts.length }) : name
              }
              aria-invalid={faults[k] != null}
              aria-describedby={note === null ? undefined : noteId}
              spellCheck={false}
              autoCapitalize="off"
              autoComplete="off"
              enterKeyHint="search"
              {...(row === null && k === 0 ? { 'data-line-new': '' } : {})}
              onChange={(e) => {
                p.onDraft({ ...ask, texts: ask.texts.with(k, { ...x, text: e.target.value }) });
              }}
              onKeyDown={(e) => {
                onKeyDown(e, k);
              }}
            />
          </span>
        ))}
        <Changed {...p} />
      </div>
      <span className={cx(styles['more'])}>
        <button
          type="button"
          className={cx(styles['tool'])}
          aria-label={tl('line.or.add')}
          data-tip={tl('line.or.add')}
          data-tip-focus=""
          onClick={() => {
            const empty = ask.texts.findIndex((x) => x.text === '');
            p.onField(empty < 0 ? ask.texts.length : empty);
            p.onDraft(empty < 0 ? { ...ask, texts: [...ask.texts, { text: '' }] } : { ...ask });
          }}
        >
          <Icon name="plus" />
          {tl('line.or')}
        </button>
      </span>
      {ask.kind === 'address' ? (
        <span />
      ) : (
        <button
          type="button"
          className={cx(styles['tool'], styles['case'])}
          aria-label={tl('line.case')}
          aria-pressed={!ask.anyCase}
          data-tip={tl(ask.anyCase ? 'line.case.off' : 'line.case.on')}
          data-tip-focus=""
          onClick={() => {
            p.onCase(!ask.anyCase);
            change({ anyCase: !ask.anyCase });
          }}
        >
          Aa
        </button>
      )}
      {row === null && isBare && !several ? <span /> : <Remove {...p} />}
      <p
        id={noteId}
        className={cx(styles['note'])}
        data-wrong={isWrong ? '' : undefined}
        aria-live="polite"
      >
        {note}
      </p>
    </div>
  );
}
