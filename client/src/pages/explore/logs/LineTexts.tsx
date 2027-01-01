/**
 * Text in the lines (T09-029): a row for each filter of the line, read from the query's text. A person chooses what to look
 * for and writes it; `Enter`, leaving the row, the choice and *Aa* run it. What is surely wrong is said there and not sent.
 * There is always an empty row to type in, which asks for nothing.
 */
import {
  memo,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
  type JSX,
  type KeyboardEvent,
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
} from '../../../editor/lang/logql/lineTexts';
import { changesLine, readQuery } from '../../../editor/lang/logql/read';
import {
  follow,
  NO_ITEMS,
  ready,
  type LineItem,
  type LineItems,
} from '../../../explore/logs/lineItems';
import { useDraft, type Draft } from '../../../explore/query/draft';
import { tl } from '../../../i18n/messages.logPage';
import { t } from '../../../i18n/t';
import { cx } from '../../../kit/cx';
import { Icon } from '../../../kit/Icon';
import { Select, type SelectOption } from '../../../kit/Select';
import { Tip, useTip } from '../browse/Tip';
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
}

/** More rows than this scroll, so that the lines below keep their room. */
const MOST_ROWS = 3;
const CASE_KEY = 'pulsus-dash.logTextCase';
const KINDS: readonly LineKind[] = ['text', 'pattern', 'address'];
type Choice = `${LineKind}${'' | '.not'}`;
const SIGN: Readonly<Record<LineKind, string>> = { text: 'ab', pattern: '.*', address: 'IP' };

const choiceOf = (a: LineAsk): Choice => `${a.kind}${a.not ? '.not' : ''}`;
const choiceWords = (c: Choice, several: boolean) => tl(`line.${c}${several ? '.n' : ''}`);

function wordsOf(a: LineAsk): string {
  const texts = a.texts.filter((x) => x.text !== '').map((x) => x.text);
  return texts.length === 0
    ? tl('line.new')
    : `${choiceWords(choiceOf(a), texts.length > 1)} ${texts.join(` ${tl('line.or')} `)}`;
}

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

export const LineTexts = memo(function LineTexts(p: LineTextsProps): JSX.Element {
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
  const root = useRef<HTMLDivElement>(null);
  /** A field that gets the focus as soon as it is there. */
  const want = useRef<{ readonly id: number; readonly k: number } | 'blank' | null>(null);
  /** What a row asked that couldn't be run. */
  const waits = useRef<{ readonly ask: LineAsk; readonly visit: string } | null>(null);
  /** A row that is going: nothing of it runs any more. */
  const going = useRef<number | null>(null);
  const { tip, on } = useTip();

  const find = (id: number) => root.current?.querySelector(`[data-line="${String(id)}"]`);
  useLayoutEffect(() => {
    if (want.current === null) return;
    const field =
      want.current === 'blank'
        ? root.current?.querySelector<HTMLInputElement>('[data-blank] input')
        : find(want.current.id)?.querySelectorAll('input')[want.current.k];
    if (field == null) return;
    want.current = null;
    field.focus();
  });

  // The empty row stays in sight where the rows scroll.
  const blank = items.find(isBlank)?.id ?? null;
  useLayoutEffect(() => {
    if (blank !== null) show(root.current, `[data-line="${String(blank)}"]`);
  }, [blank, items.length]);

  const setDraft = (id: number, a: LineAsk | null) => {
    setState((s) => ({
      ...s,
      items: s.items.map((i) => (i.id === id ? { ...i, draft: a } : i)),
    }));
  };

  /** Runs a row as it stands, unless something in it is wrong. */
  const commit = (i: LineItem, a: LineAsk) => {
    const ran = i.row?.ask ?? null;
    const asks = ready(a, ran, i.row?.changed ?? isNewChanged);
    if (asks === null || going.current === i.id) return;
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

  const remove = (i: LineItem) => {
    going.current = i.id;
    const all = [...(root.current?.querySelectorAll<HTMLElement>('[data-line-remove]') ?? [])];
    const at = items.indexOf(i);
    if (i.row === null) {
      setState((s) => ({ ...s, items: s.items.filter((x) => x.id !== i.id) }));
    } else {
      setState((s) => ({ ...s, gone: i.id }));
      if (!onEdit({ do: 'remove', at: i.row })) {
        setState(({ rows: of, items: all, next }) => ({ rows: of, items: all, next }));
        going.current = null;
        return;
      }
    }
    // Leaving it runs nothing any more.
    const next = i.row === null ? undefined : all[at + 1];
    if (next === undefined) want.current = 'blank';
    else next.focus();
    going.current = null;
  };

  const answer = answerOf(items, p.diagnostics);
  const isAddress = (i: LineItem) => (i.draft ?? i.row?.ask)?.kind === 'address';
  const isOnlyAddress = items.some(isAddress) && items.every((i) => isBlank(i) || isAddress(i));

  return (
    <div className={cx(styles['place'])}>
      <div
        ref={root}
        role="group"
        aria-label={tl('line.title')}
        className={cx(styles['texts'])}
        data-line-texts=""
        data-many={items.length > MOST_ROWS ? '' : undefined}
        {...on}
      >
        {items.map((i, k) => {
          const ask = i.draft ?? i.row?.ask ?? null;
          const said = answer?.id === i.id ? answer.message : null;
          const words = ask === null ? (i.row?.source ?? '') : wordsOf(ask);
          const label = tl('line.row', { k: k + 1, n: items.length, words });
          const rest = {
            item: i,
            label,
            words,
            said,
            onRemove: () => {
              remove(i);
            },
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
              hint={isOnlyAddress && k === 0 ? tl('line.hint.address') : null}
              onDraft={(a) => {
                setDraft(i.id, a);
              }}
              onCommit={(a) => {
                commit(i, a);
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
  );
});

interface RowProps {
  readonly item: LineItem;
  readonly label: string;
  readonly words: string;
  /** The source's answer about it. */
  readonly said: string | null;
  readonly onRemove: () => void;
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
    <div className={cx(styles['row'])} role="group" aria-label={p.label} data-line={p.item.id}>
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
  readonly onCommit: (a: LineAsk) => void;
  /** Whether capitals count was chosen: the next row begins so too. */
  readonly onCase: (anyCase: boolean) => void;
  /** This field gets the focus once it is there. */
  readonly onField: (k: number) => void;
}

function AskRow({ ask, ...p }: AskRowProps): JSX.Element {
  const noteId = useId();
  const { row, draft } = p.item;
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
            p.isChanged,
          ),
  );
  const isBare = ask.texts.every(isEmpty);
  const fault = faults.find((f) => f !== null) ?? (several && isBare ? 'empty' : null);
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
    const next = { ...ask, ...more };
    p.onDraft(next);
    p.onCommit(next);
  };
  const onBlur = (e: FocusEvent<HTMLDivElement>) => {
    const to = e.relatedTarget;
    // To the list of choices, which is no part of the row, and to another window it isn't left.
    if (
      draft === null ||
      e.currentTarget.contains(to) ||
      to?.closest('[role="listbox"]') ||
      document.activeElement === e.target
    ) {
      return;
    }
    p.onCommit(ask);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>, k: number) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'Enter') p.onCommit(ask);
    else if (e.key === 'Escape' && row === null) p.onRemove();
    else if (e.key === 'Escape' && draft !== null) p.onDraft(null);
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
      onBlur={onBlur}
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
