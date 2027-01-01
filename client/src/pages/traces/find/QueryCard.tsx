/**
 * What to find (SRF-084): the conditions as chips, the box for words, and the text that they make, which can be edited. A press
 * on a chip changes that condition, its × takes it out; nothing else is hidden in them.
 */
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type JSX,
  type ReactNode,
  type Ref,
} from 'react';
import { DialogTrigger } from 'react-aria-components';
import type { TraceTags } from '../../../api/traces';
import type { Diagnostic } from '../../../editor/lang/types';
import type { QueryEditorHandle } from '../../../editor/QueryEditorHost';
import { usePhone } from '../../../explore/query/useNarrow';
import { tf } from '../../../i18n/messages.tracesFind';
import { ChipRow } from '../../../kit/Bar';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { Dialog } from '../../../kit/Dialog';
import { SetChip } from '../../../kit/FieldChip';
import { Icon } from '../../../kit/Icon';
import { Popover } from '../../../kit/Popover';
import { queryEditor, QueryField } from '../../../kit/QueryField';
import { SearchField } from '../../../kit/SearchField';
import { chipsOf, type Chip } from '../../../traces/query/chips';
import { whyNot, type Edit, type Place } from '../../../traces/query/edit';
import type { Reading } from '../../../traces/query/read';
import { QueryFallback } from '../../explore/QueryFallback';
import { FAILED } from './asks';
import { ConditionBox, type OnEdit } from './ConditionBox';
import type { FindScope } from './useFind';
import type { QueryModules } from './useQueryModules';
import styles from './FindPage.module.css';

export interface TracesAskedProps {
  readonly scope: FindScope;
  readonly reading: Reading;
  readonly tags: TraceTags | null;
  readonly tagsFailed: boolean;
  readonly onEdit: OnEdit;
  /** Words, or whatever the box takes; false: nothing could be made of them. */
  readonly onTyped: (text: string) => boolean;
  readonly boxRef: Ref<HTMLInputElement>;
}

/** What is asked, in controls. */
export function TracesAsked({ boxRef, ...p }: TracesAskedProps): JSX.Element {
  const { reading, onEdit } = p;
  const { steps, hand } = chipsOf(reading);
  const chips = useRef<HTMLDivElement>(null);
  const failed: Edit = { do: 'add', condition: FAILED };
  const hasFailed = steps.some((s) => s.some((c) => c.field === 'status'));
  /** A chip that goes takes the focus with it: the next one has it then. */
  const remove = (c: Chip): void => {
    const all = [...(chips.current?.querySelectorAll<HTMLElement>('button') ?? [])];
    const at = all.indexOf(document.activeElement as HTMLElement);
    onEdit(c.at === null ? { do: 'count', count: null } : { do: 'remove', at: c.at });
    requestAnimationFrame(() => {
      const now = [...(chips.current?.querySelectorAll<HTMLElement>('button') ?? [])];
      if (at >= 0) now[Math.min(at, now.length - 1)]?.focus();
    });
  };
  /** The chip whose box is open. The box stands outside of it, so that it stays when its condition goes. */
  const [openAt, setOpenAt] = useState<Place | null>(null);
  const close = (): void => {
    setOpenAt(null);
  };
  /** With its chip gone the focus has nowhere to return to. */
  const catchFocus = useCallback(() => {
    if (document.activeElement === document.body)
      chips.current?.querySelector<HTMLElement>('button')?.focus();
  }, []);
  const box = { scope: p.scope, reading, tags: p.tags, tagsFailed: p.tagsFailed, onEdit };
  return (
    <ChipRow>
      <div ref={chips} className={cx(styles['chips'])} role="group" aria-label={tf('chips')}>
        {steps.map((own, step) => (
          <span key={step} className={cx(styles['step'])}>
            {step > 0 && <span className={cx(styles['join'])}>{tf('chips.other')}</span>}
            {own.map((c, i) => (
              <ChipOf
                key={i}
                chip={c}
                text={reading.text.slice(c.from, c.to)}
                isOpen={openAt !== null && openAt.step === step && openAt.item === i}
                onOpen={() => {
                  setOpenAt(c.at);
                }}
                onRemove={() => {
                  remove(c);
                }}
              />
            ))}
            {reading.kind !== 'hand' && (
              <BoxButton box={box} step={step}>
                <Button
                  variant="ghost"
                  aria-label={tf(step === 0 ? 'add.condition.name' : 'add.condition.other')}
                >
                  <Icon name="plus" />
                  {step === 0 && tf('add.condition')}
                </Button>
              </BoxButton>
            )}
          </span>
        ))}
        {hand !== null && (
          <ChipOf
            chip={hand}
            text={reading.text.slice(hand.from, hand.to)}
            isOpen={false}
            onOpen={() => undefined}
            onRemove={() => {
              remove(hand);
            }}
          />
        )}
        {!hasFailed && whyNot(reading, failed) === null && (
          <Button
            variant="ghost"
            onPress={() => {
              onEdit(failed);
            }}
          >
            {tf('add.failed')}
          </Button>
        )}
      </div>
      <Popover
        triggerRef={chips}
        isOpen={openAt !== null}
        onOpenChange={(isOpen) => {
          if (!isOpen) close();
        }}
        placement="bottom start"
        className={cx(styles['popover'])}
      >
        <Dialog aria-label={tf('cond.change')}>
          <WhenGone then={catchFocus} />
          <ConditionBox {...box} at={openAt} step={openAt?.step ?? 0} onDone={close} />
        </Dialog>
      </Popover>
      <WordBox boxRef={boxRef} onTyped={p.onTyped} />
    </ChipRow>
  );
}

export interface TracesTextProps {
  readonly id: string;
  readonly modules: QueryModules;
  /** The text in the field. */
  readonly q: string;
  readonly diagnostics: readonly Diagnostic[];
  readonly onDraft: (text: string) => void;
  readonly onRun: () => void;
  readonly onEscape: () => void;
  readonly editorRef: Ref<QueryEditorHandle>;
  /** What is said of it. */
  readonly children: ReactNode;
}

/** The same as its text. */
export function TracesText({ editorRef, ...p }: TracesTextProps): JSX.Element {
  const field = {
    value: p.q,
    onChange: p.onDraft,
    onRun: p.onRun,
    label: tf('query.text'),
  };
  const { Editor } = p.modules;
  return (
    <QueryField
      id={p.id}
      text={p.q}
      hint=""
      editor={
        Editor === 'failed' ? (
          <QueryFallback {...field} ref={editorRef} />
        ) : Editor === null ? null : (
          <Editor
            {...field}
            ref={editorRef}
            className={queryEditor}
            onEscape={p.onEscape}
            diagnostics={p.diagnostics}
            placeholder=""
            enterRuns
            wrap
          />
        )
      }
    >
      {p.children}
    </QueryField>
  );
}

/** Says that what it stands in has left the page, its motion included, and that the focus is back where it can be. */
function WhenGone({ then }: { readonly then: () => void }): null {
  useEffect(
    () => () => {
      // The box gives the focus back in the next frame.
      requestAnimationFrame(() => requestAnimationFrame(then));
    },
    [then],
  );
  return null;
}

type BoxOf = Pick<
  Parameters<typeof ConditionBox>[0],
  'scope' | 'reading' | 'tags' | 'tagsFailed' | 'onEdit'
>;

/** A button that opens the box for another condition. */
function BoxButton(p: {
  readonly box: BoxOf;
  readonly step: number;
  readonly children: JSX.Element;
}): JSX.Element {
  const [isOpen, setOpen] = useState(false);
  return (
    <DialogTrigger isOpen={isOpen} onOpenChange={setOpen}>
      {p.children}
      <Popover placement="bottom start" className={cx(styles['popover'])}>
        <Dialog aria-label={tf('add.condition.name')}>
          <ConditionBox
            {...p.box}
            at={null}
            step={p.step}
            onDone={() => {
              setOpen(false);
            }}
          />
        </Dialog>
      </Popover>
    </DialogTrigger>
  );
}

function ChipOf(p: {
  readonly chip: Chip;
  readonly text: string;
  /** Its box is open. */
  readonly isOpen: boolean;
  readonly onOpen: () => void;
  readonly onRemove: () => void;
}): JSX.Element {
  const { chip: c } = p;
  const isHand = c.condition === null;
  const words = isHand ? tf('chip.hand', { text: p.text }) : c.words;
  const canChange = c.can.includes('replace') && c.condition?.kind !== 'first';
  // Its field apart from what is asked of it.
  const [first, ...rest] = c.pieces;
  const inTwo = first !== undefined && !first.strong && rest.length > 0;
  return (
    <span data-chip="" data-hand={isHand ? '' : undefined}>
      <SetChip
        {...(isHand
          ? { name: c.words, value: <code>{p.text}</code> }
          : inTwo
            ? {
                name: first.text.trimEnd(),
                value: rest
                  .map((x) => x.text)
                  .join('')
                  .trimStart(),
              }
            : { value: words })}
        press={
          canChange && c.at !== null
            ? { label: tf('chip.change', { words }), run: p.onOpen, isOpen: p.isOpen }
            : null
        }
        hint={words}
        remove={
          c.can.includes('remove') ? { label: tf('chip.remove', { words }), run: p.onRemove } : null
        }
      />
    </span>
  );
}

function WordBox({
  boxRef,
  onTyped,
}: {
  readonly boxRef: Ref<HTMLInputElement>;
  readonly onTyped: (text: string) => boolean;
}): JSX.Element {
  const [text, setText] = useState('');
  const phone = usePhone();
  return (
    <SearchField
      isWide
      ref={boxRef}
      aria-label={tf('box.label')}
      placeholder={tf(phone ? 'box.placeholder.short' : 'box.placeholder')}
      value={text}
      autoCapitalize="none"
      enterKeyHint="search"
      data-find-box=""
      onChange={setText}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return;
        if (e.key === 'Enter') {
          if (onTyped(text)) setText('');
        } else if (e.key === 'Escape' && text !== '') setText('');
        else return;
        e.preventDefault();
        e.stopPropagation();
      }}
    />
  );
}
