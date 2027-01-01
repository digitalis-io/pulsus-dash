/**
 * The search box of the log page (SRF-081): takes words, `field:value`, `-field:value`, `level:error` or a whole query, and
 * suggests fields and their values. It only holds text: Enter gives it to the page, which leaves in it what it couldn't use.
 */
import {
  useEffect,
  useId,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent as ReactKeyboardEvent,
  type Ref,
} from 'react';
import type { LogField, LogFieldsResult, LogFieldValue } from '../../../api/logFields';
import { levelValues, type KnownFields } from '../../../editor/lang/logql/box';
import { withoutField } from '../../../explore/logs/choices';
import { useDraft, type Draft } from '../../../explore/query/draft';
import { shortCount, shownCount } from '../../../explore/logs/rail';
import { fieldNamed, suggest, typedAt, type Suggestion } from '../../../explore/logs/suggest';
import {
  isCut,
  useFieldValues,
  useLogLabels,
  type LogFieldsAsk,
} from '../../../explore/logs/useLogFields';
import { useNarrow } from '../../../explore/query/useNarrow';
import { tl } from '../../../i18n/messages.logPage';
import { cx } from '../../../kit/cx';
import { searchBox, searchInput } from '../../../kit/SearchField';
import styles from './LogBox.module.css';

export interface LogSearchBoxHandle {
  /** Focuses the box, which covers nothing then; with `text` puts that at its end, and shows what fits. */
  focus(text?: string): void;
}

export interface LogSearchBoxProps {
  readonly typed: Draft;
  readonly onText: (text: string) => void;
  readonly onSubmit: (text: string) => void;
  /** Null while the fields are being read. */
  readonly known: KnownFields | null;
  readonly answer: LogFieldsResult | null;
  readonly ask: LogFieldsAsk;
  /** Backspace in the empty box. */
  readonly onBack: () => void;
  readonly ref?: Ref<LogSearchBoxHandle>;
}

const NUMBERS: ReadonlySet<LogField['type']> = new Set(['int', 'float', 'duration', 'bytes']);

function hintOf(f: Partial<Pick<LogField, 'type' | 'distinct'>>): string {
  if (f.distinct === undefined || f.type === undefined) return '';
  if (NUMBERS.has(f.type)) return tl('box.type.number');
  if (f.distinct > 50) return tl('box.values.many');
  return f.distinct === 1 ? tl('box.values.one') : tl('box.values.n', { n: f.distinct });
}

export function LogSearchBox({ ref, ...p }: LogSearchBoxProps): JSX.Element {
  const { known, answer, ask } = p;
  const text = useDraft(p.typed, (typed) => typed);
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [caret, setCaret] = useState(0);
  const [active, setActive] = useState(-1);
  const narrow = useNarrow();

  const typed = open ? typedAt(text, caret) : null;
  const named = typed?.name == null || known === null ? null : fieldNamed(known, typed.name);
  const inQuery = ask.q !== '';
  const counted = useFieldValues(
    inQuery && named !== null ? { ...ask, q: withoutField(ask.q, named) } : ask,
    inQuery ? named : null,
  );
  const listed = useLogLabels(ask, named?.name ?? null, '', !inQuery && named !== null);
  const values = useMemo<readonly LogFieldValue[] | null>(() => {
    if (inQuery) {
      // Those of another query aren't offered as this one's.
      const v = counted.old ? null : (counted.answer?.values ?? null);
      return v === null || v.length === 0 ? null : v;
    }
    // Not counted by anybody.
    return listed.values?.map((value) => ({ value, lines: Number.NaN })) ?? null;
  }, [inQuery, counted.old, counted.answer, listed.values]);
  const items = typed === null || known === null ? [] : suggest(typed, known, values);
  const at = active < items.length ? active : -1;
  const waits = open && known === null && typed?.name != null;
  const shows = open && (items.length > 0 || waits);

  /** Puts `next` in with the caret at `to`. */
  const write = (next: string, to: number) => {
    p.onText(next);
    setCaret(to);
    setActive(-1);
    requestAnimationFrame(() => {
      input.current?.setSelectionRange(to, to);
    });
  };
  const pick = (s: Suggestion) => {
    if (typed === null) return;
    // A value ends the word: no second space where one follows already.
    const after = text.slice(typed.to);
    const insert = /^[ ,]/.test(after) ? s.insert.trimEnd() : s.insert;
    write(text.slice(0, typed.from) + insert + after, typed.from + insert.length);
    input.current?.focus();
  };

  useImperativeHandle(ref, () => ({
    focus: (add) => {
      input.current?.focus();
      if (add === undefined) return;
      const next = `${text.trimEnd()}${text.trim() === '' ? '' : ' '}${add}`;
      write(next, next.length);
      setOpen(true);
    },
  }));

  useEffect(() => {
    if (at < 0) return;
    document.getElementById(`${id}-${String(at)}`)?.scrollIntoView({ block: 'nearest' });
  }, [at, id]);

  const onKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    switch (e.key) {
      case 'ArrowDown':
      case 'ArrowUp': {
        const down = e.key === 'ArrowDown';
        if (!open) setOpen(true);
        else if (items.length > 0) {
          setActive(down ? (at + 1) % items.length : at <= 0 ? items.length - 1 : at - 1);
        }
        break;
      }
      case 'Tab': {
        const s = items[at];
        if (!shows || s === undefined || e.shiftKey) return;
        pick(s);
        break;
      }
      case 'Enter': {
        const s = items[at];
        if (shows && s !== undefined && !e.metaKey && !e.ctrlKey) pick(s);
        else {
          setOpen(false);
          setActive(-1);
          p.onSubmit(text);
        }
        break;
      }
      case 'Escape':
        if (!shows) return;
        setOpen(false);
        setActive(-1);
        break;
      case 'Backspace':
        if (text !== '') return;
        p.onBack();
        break;
      default:
        return;
    }
    e.preventDefault();
    e.stopPropagation();
  };

  const count = (s: Suggestion): string => {
    if (s.kind === 'field') return hintOf(s.field);
    if (s.lines === null || Number.isNaN(s.lines) || answer === null) return '';
    // Counted without what the query asks of the field: about other lines than the page's.
    const own = s.name === typed?.name && values !== null ? counted.answer : null;
    return own?.exact === true
      ? shortCount(s.lines)
      : shownCount(s.lines, (own ?? answer).sample).text;
  };

  return (
    // Its blur is that of what is in it.
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
    <div
      className={searchBox}
      role="search"
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false);
      }}
    >
      <input
        ref={input}
        className={searchInput}
        type="text"
        role="combobox"
        aria-label={tl('box.label')}
        aria-expanded={shows}
        aria-controls={`${id}-list`}
        aria-autocomplete="list"
        {...(at >= 0 && shows ? { 'aria-activedescendant': `${id}-${String(at)}` } : {})}
        placeholder={tl(narrow ? 'box.placeholder.short' : 'box.placeholder')}
        value={text}
        autoComplete="off"
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        enterKeyHint="search"
        data-log-box=""
        {...(shows ? {} : { 'data-escape-ladder': '' })}
        onChange={(e) => {
          p.onText(e.target.value);
          setCaret(e.target.selectionStart ?? e.target.value.length);
          setActive(-1);
          setOpen(true);
        }}
        onSelect={(e) => {
          setCaret(e.currentTarget.selectionStart ?? 0);
        }}
        onClick={() => {
          setOpen(true);
        }}
        onKeyDown={onKeyDown}
      />
      <div
        id={`${id}-list`}
        role="listbox"
        aria-label={tl('box.suggestions')}
        className={cx(styles['menu'])}
        hidden={!shows}
      >
        {shows &&
          items.map((s, k) => (
            // The keys are the box's, which keeps the focus.
            // eslint-disable-next-line jsx-a11y/click-events-have-key-events
            <div
              key={s.id}
              id={`${id}-${String(k)}`}
              role="option"
              tabIndex={-1}
              aria-selected={k === at}
              className={cx(styles['option'])}
              data-active={k === at ? '' : undefined}
              // The focus stays in the box.
              onPointerDown={(e) => {
                e.preventDefault();
              }}
              onClick={() => {
                pick(s);
              }}
            >
              <span className={cx(styles['optionName'])}>
                {s.kind === 'value' && s.not ? '-' : ''}
                {s.name}
                <span className={cx(styles['colon'])}>:</span>
                {s.kind === 'value' && (
                  <span
                    className={cx(styles['optionValue'])}
                    {...(s.name === 'level' ? { 'data-level': levelValues(s.value)[0] } : {})}
                  >
                    {s.value}
                  </span>
                )}
              </span>
              <span className={cx(styles['optionHint'])}>{count(s)}</span>
            </div>
          ))}
        {waits && (
          <p className={cx(styles['menuNote'])} role="presentation">
            {tl('box.waiting')}
          </p>
        )}
        {shows && !waits && !narrow && (
          <p className={cx(styles['menuNote'])} role="presentation">
            {inQuery && isCut(ask.window) ? `${tl('box.last31')}. ` : ''}
            {tl('box.hint')}
          </p>
        )}
      </div>
    </div>
  );
}
