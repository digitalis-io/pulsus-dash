/**
 * The fields in the row of a function (T09 §4.9): a number or a word to type over, and a choice that opens a list. They say
 * in words what they are; what is chosen is written at once.
 */
import { useId, useMemo, useState, type JSX, type ReactNode } from 'react';
import {
  Autocomplete,
  Button as AriaButton,
  DialogTrigger,
  Input,
  SearchField,
  type Selection,
} from 'react-aria-components';
import type { ListScope } from '../../../../explore/lists/useList';
import { useFilled } from '../../../../explore/lists/useLooked';
import { findNames } from '../../../../explore/prom/names';
import { useAnyLabel } from '../../../../explore/prom/reads';
import { ts } from '../../../../i18n/messages.promSteps';
import { cx } from '../../../../kit/cx';
import { Dialog } from '../../../../kit/Dialog';
import { Icon } from '../../../../kit/Icon';
import { ListBox, ListBoxItem } from '../../../../kit/ListBox';
import { Popover } from '../../../../kit/Popover';
import { SegmentedControl } from '../../../../kit/SegmentedControl';
import styles from './fields.module.css';

/** A heading that the focus goes to when what is under it takes the place of a list. */
export const focusIt = (el: HTMLElement | null): void => {
  el?.focus({ preventScroll: true });
};

export interface TypedProps {
  readonly label: string;
  readonly value: string;
  /** Why a text can't be taken; null: it can. */
  readonly check: (text: string) => string | null;
  readonly onSet: (text: string) => void;
  readonly placeholder?: string;
}

/** A value to type over. Enter or leaving the field sets it, Escape brings back what was there. */
export function Typed(p: TypedProps): JSX.Element {
  const { value } = p;
  const [draft, setDraft] = useState<string | null>(null);
  const text = draft ?? value;
  const why = draft === null ? null : p.check(draft.trim());
  const set = () => {
    const now = (draft ?? value).trim();
    setDraft(null);
    if (now !== value && p.check(now) === null) p.onSet(now);
  };
  return (
    <input
      type="text"
      className={cx(styles['typed'])}
      size={4}
      aria-label={p.label}
      aria-invalid={why !== null || undefined}
      data-tip={why ?? undefined}
      placeholder={p.placeholder}
      value={text}
      autoComplete="off"
      spellCheck={false}
      onChange={(e) => {
        setDraft(e.target.value);
      }}
      onFocus={(e) => {
        e.target.select();
      }}
      onBlur={set}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return;
        if (e.key === 'Enter') set();
        else if (e.key === 'Escape' && draft !== null) setDraft(null);
        else return;
        e.preventDefault();
        e.stopPropagation();
      }}
    />
  );
}

export interface OpensProps {
  /** Its name, and that of what opens. */
  readonly title: string;
  /** What shows, the end of its name. */
  readonly text: ReactNode;
  readonly children: (close: () => void) => ReactNode;
  readonly isDisabled?: boolean;
  /** Plain text that can be pressed. */
  readonly quiet?: boolean;
}

/** A field that opens what it can be. */
export function Opens(p: OpensProps): JSX.Element {
  const id = useId();
  return (
    <DialogTrigger>
      <AriaButton
        className={cx(styles['opens'], p.quiet === true && styles['quiet'])}
        aria-labelledby={`${id}-name ${id}`}
        isDisabled={p.isDisabled === true}
      >
        <span id={`${id}-name`} hidden>
          {p.title}:
        </span>
        <span id={id} className={cx(styles['text'])}>
          {p.text}
        </span>
        {p.quiet !== true && <Icon name="chevron-down" />}
      </AriaButton>
      <Popover placement="bottom start">
        <Dialog aria-label={p.title} className={cx(styles['pop'])}>
          {({ close }) => p.children(close)}
        </Dialog>
      </Popover>
    </DialogTrigger>
  );
}

export interface Option {
  readonly id: string;
  readonly text: string;
  readonly tag?: string;
}

export interface ChoiceProps extends Omit<OpensProps, 'children'> {
  readonly options: readonly Option[];
  /** The id of what is chosen. */
  readonly value: string;
  readonly onSet: (id: string) => void;
  /** Any other value, typed. */
  readonly own?: {
    readonly value: string;
    readonly placeholder: string;
    readonly check: (text: string) => string | null;
    readonly onSet: (text: string) => void;
  };
}

/** One of a few, or a value of one's own. */
export function Choice({ options, value, onSet, own, ...p }: ChoiceProps): JSX.Element {
  return (
    <Opens {...p}>
      {(close) => (
        <>
          <ListBox
            aria-label={p.title}

            autoFocus
            selectionMode="single"
            escapeKeyBehavior="none"
            selectedKeys={[value]}
            className={cx(styles['list'])}
            onSelectionChange={(s: Selection) => {
              const [id] = s === 'all' ? [] : s;
              // Without one: the one that was chosen, once more.
              if (id !== undefined && id !== value) onSet(String(id));
              close();
            }}
          >
            {options.map((o) => (
              <ListBoxItem
                key={o.id}
                id={o.id}
                label={o.text}
                check
                {...(o.tag === undefined ? {} : { tag: o.tag })}
              />
            ))}
          </ListBox>
          {own !== undefined && (
            <Own
              {...own}
              onSet={(text) => {
                own.onSet(text);
                close();
              }}
            />
          )}
        </>
      )}
    </Opens>
  );
}

function Own(p: NonNullable<ChoiceProps['own']>): JSX.Element {
  const [text, setText] = useState(p.value);
  const [isAsked, setAsked] = useState(false);
  const id = useId();
  const why = text.trim() === '' ? null : p.check(text.trim());
  return (
    <form
      className={cx(styles['own'])}
      onSubmit={(e) => {
        e.preventDefault();
        setAsked(true);
        if (text.trim() !== '' && why === null) p.onSet(text.trim());
      }}
    >
      <label htmlFor={id}>{ts('own')}</label>
      <input
        id={id}
        type="text"
        className={cx(styles['input'])}
        value={text}
        placeholder={p.placeholder}
        aria-invalid={(isAsked && why !== null) || undefined}
        aria-describedby={`${id}-why`}
        autoComplete="off"
        spellCheck={false}
        onChange={(e) => {
          setText(e.target.value);
        }}
      />
      <p id={`${id}-why`} role="status">
        {isAsked ? why : null}
      </p>
    </form>
  );
}

/** A search field over a list, for the arrows to go through while one types. */
export function Finder(p: {
  readonly label: string;
  readonly words: string;
  readonly onWords: (words: string) => void;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <Autocomplete inputValue={p.words} onInputChange={p.onWords}>
      {}
      <SearchField aria-label={p.label} className={cx(styles['find'])} autoFocus>
        <Input className={cx(styles['input'])} placeholder={p.label} spellCheck={false} />
      </SearchField>
      {p.children}
    </Autocomplete>
  );
}

/** So many labels need a search. */
const FEW = 8;

export interface LabelTicksProps {
  readonly title: string;
  /** All that can be ticked. */
  readonly labels: readonly string[];
  readonly ticked: readonly string[];
  readonly onSet: (labels: readonly string[]) => void;
  /** Said when there are none. */
  readonly none?: string | null;
  /** There is no metric: `labels` are some of all there are, and a search asks the source here. */
  readonly every?: ListScope | null | undefined;
}

/** Labels to tick, those ticked when it opened on top. */
export function LabelTicks({ every, ...p }: LabelTicksProps): JSX.Element {
  const [words, setWords] = useState('');
  const own = { ...p, words, setWords };
  return every == null ? <Ticks {...own} isPart={false} /> : <EveryTicks {...own} every={every} />;
}

interface TicksProps extends Omit<LabelTicksProps, 'every'> {
  readonly words: string;
  readonly setWords: (words: string) => void;
  readonly isPart: boolean;
}

function EveryTicks(p: Omit<TicksProps, 'isPart'> & { readonly every: ListScope }): JSX.Element {
  const { every, labels, ...rest } = p;
  const found = useAnyLabel(every, p.words, true);
  useFilled(found, FEW);
  const all = useMemo(
    () => [...new Set([...labels, ...found.rows.map((l) => l.name)])],
    [labels, found.rows],
  );
  return <Ticks {...rest} labels={all} isPart={!found.base.isHere} />;
}

function Ticks({
  title,
  labels,
  ticked,
  onSet,
  none = null,
  words,
  setWords,
  isPart,
}: TicksProps): JSX.Element {
  const [first] = useState(ticked);
  const all = [...new Set([...first, ...ticked, ...labels])];
  if (all.length === 0 && words === '')
    return <p className={cx(styles['note'])}>{none ?? ts('labels.empty')}</p>;
  const found = findNames(
    all.map((name) => ({ name })),
    words,
  );
  const list = (
    <ListBox
      aria-label={title}
      selectionMode="multiple"
      // Escape closes what is open; it unticks nothing.
      escapeKeyBehavior="none"
      selectedKeys={ticked}
      className={cx(styles['list'])}
      renderEmptyState={() => <p className={cx(styles['note'])}>{ts('labels.empty')}</p>}
      onSelectionChange={(s: Selection) => {
        if (s === 'all') return;
        // In the order in which they were ticked.
        const now = [
          ...ticked.filter((l) => s.has(l)),
          ...all.filter((l) => s.has(l) && !ticked.includes(l)),
        ];
        if (now.join('\n') !== ticked.join('\n')) onSet(now);
      }}
    >
      {found.map(({ name }) => (
        <ListBoxItem key={name} id={name} label={name} check />
      ))}
    </ListBox>
  );
  return all.length <= FEW && !isPart ? (
    list
  ) : (
    <Finder label={ts('labels.find')} words={words} onWords={setWords}>
      {list}
    </Finder>
  );
}

export function LabelsChoice(
  p: Omit<OpensProps, 'children'> &
    LabelTicksProps & {
      /** By these, or by all but these; null: there is only one way. */
      readonly how: 'by' | 'without' | null;
      readonly onHow?: (how: 'by' | 'without') => void;
    },
): JSX.Element {
  const { how, onHow } = p;
  return (
    <Opens {...p}>
      {() => (
        <>
          {how !== null && (
            <div className={cx(styles['how'])}>
              <SegmentedControl
                label={p.title}
                value={how}
                options={[
                  { id: 'by', label: ts('labels.by') },
                  { id: 'without', label: ts('labels.without') },
                ]}
                onChange={(v) => {
                  onHow?.(v);
                }}
              />
            </div>
          )}
          <LabelTicks {...p} />
        </>
      )}
    </Opens>
  );
}
