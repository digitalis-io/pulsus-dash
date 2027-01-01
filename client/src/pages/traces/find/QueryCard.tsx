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
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { Dialog } from '../../../kit/Dialog';
import { Icon } from '../../../kit/Icon';
import { Popover } from '../../../kit/Popover';
import { Tooltip } from '../../../kit/Tooltip';
import { chipsOf, type Chip } from '../../../traces/query/chips';
import { whyNot, type Edit, type Place } from '../../../traces/query/edit';
import type { Reading } from '../../../traces/query/read';
import { ShareButton } from '../../alerts/history/ShareButton';
import { QueryFallback } from '../../explore/QueryFallback';
import { FAILED } from './asks';
import { ConditionBox, type OnEdit } from './ConditionBox';
import type { FindScope } from './useFind';
import type { QueryModules } from './useQueryModules';
import styles from './FindPage.module.css';

export interface QueryCardProps {
  readonly scope: FindScope;
  readonly reading: Reading;
  readonly tags: TraceTags | null;
  readonly tagsFailed: boolean;
  readonly onEdit: OnEdit;
  /** Words, or whatever the box takes; false: nothing could be made of them. */
  readonly onTyped: (text: string) => boolean;
  readonly boxRef: Ref<HTMLInputElement>;
  readonly onUndo: (() => void) | null;
  readonly onClear: (() => void) | null;

  readonly modules: QueryModules;
  /** The text that runs. */
  readonly q: string;
  /** The text in the field is another one. */
  readonly isDirty: boolean;
  readonly diagnostics: readonly Diagnostic[];
  readonly onDraft: (text: string) => void;
  readonly onRun: () => void;
  readonly editorRef: Ref<QueryEditorHandle>;
  readonly said: ReactNode;
}

export function QueryCard({ boxRef, editorRef, ...p }: QueryCardProps): JSX.Element {
  const { reading, onEdit } = p;
  const { steps, hand } = chipsOf(reading);
  const chips = useRef<HTMLDivElement>(null);
  const run = useRef<HTMLButtonElement>(null);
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
  const field = {
    value: p.q,
    onChange: p.onDraft,
    onRun: p.onRun,
    label: tf('query.text'),
  };
  const { Editor } = p.modules;
  return (
    <section
      className={cx(styles['card'], styles['query'])}
      aria-label={tf('query.title')}
      data-find-query=""
    >
      <div className={cx(styles['top'])}>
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
                    className={cx(styles['small'], styles['add'])}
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
              className={cx(styles['small'], styles['add'])}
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
        <div className={cx(styles['tools'])}>
          <Tooltip label={tf('undo')} placement="bottom end">
            <Button
              variant="ghost"
              className={cx(styles['icon'])}
              aria-label={tf('undo')}
              isDisabled={p.onUndo === null}
              onPress={() => p.onUndo?.()}
            >
              <span className={cx(styles['undoIcon'])} aria-hidden="true" />
            </Button>
          </Tooltip>
          <Button
            variant="ghost"
            className={cx(styles['small'])}
            isDisabled={p.onClear === null}
            onPress={() => p.onClear?.()}
          >
            {tf('clear')}
          </Button>
        </div>
      </div>
      <div className={cx(styles['line'])}>
        {Editor === 'failed' ? (
          <div className={cx(styles['fallback'])}>
            <QueryFallback {...field} ref={editorRef} />
          </div>
        ) : Editor === null ? (
          // The text itself, where the editor will have it: nothing jumps when that comes.
          <div className={cx(styles['editor'], styles['waiting'])}>{p.q}</div>
        ) : (
          <Editor
            {...field}
            ref={editorRef}
            className={cx(styles['editor'])}
            onEscape={() => run.current?.focus()}
            diagnostics={p.diagnostics}
            placeholder=""
            enterRuns
            wrap
          />
        )}
        {p.isDirty && (
          <div className={cx(styles['run'])}>
            <span>{tf('query.notRun')}</span>
            <Button ref={run} variant="primary" className={cx(styles['small'])} onPress={p.onRun}>
              {tf('query.run')}
            </Button>
          </div>
        )}
        <ShareButton isStop label={tf('query.link')} url={() => globalThis.location.href} />
      </div>
      {p.said}
    </section>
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
  const inner = isHand ? (
    <>
      <em>{c.words}</em> <code>{p.text}</code>
    </>
  ) : (
    c.pieces.map((x, i) => (x.strong ? <b key={i}>{x.text}</b> : <em key={i}>{x.text}</em>))
  );
  const canChange = c.can.includes('replace') && c.condition?.kind !== 'first';
  return (
    <span className={cx(styles['chip'])} data-chip="" data-hand={isHand ? '' : undefined}>
      {canChange && c.at !== null ? (
        <Button
          variant="ghost"
          className={cx(styles['chipWords'])}
          aria-label={tf('chip.change', { words })}
          aria-haspopup="dialog"
          aria-expanded={p.isOpen}
          onPress={p.onOpen}
        >
          <span>{inner}</span>
        </Button>
      ) : (
        <span className={cx(styles['chipWords'])} title={words}>
          <span>{inner}</span>
        </span>
      )}
      {c.can.includes('remove') && (
        <Tooltip label={tf('chip.remove', { words })}>
          <Button
            variant="ghost"
            className={cx(styles['chipOut'])}
            aria-label={tf('chip.remove', { words })}
            onPress={p.onRemove}
          >
            <Icon name="x" />
          </Button>
        </Tooltip>
      )}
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
    <input
      ref={boxRef}
      type="text"
      className={cx(styles['words'])}
      aria-label={tf('box.label')}
      placeholder={tf(phone ? 'box.placeholder.short' : 'box.placeholder')}
      value={text}
      autoComplete="off"
      autoCapitalize="none"
      spellCheck={false}
      enterKeyHint="search"
      data-find-box=""
      onChange={(e) => {
        setText(e.target.value);
      }}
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
