/**
 * What a panel shows, in the words of who made it (board spec v40, VIZ-152): a button at the header's end, there
 * whenever the panel has a description. Hover and keyboard focus show it as plain text; a press opens it with its
 * formatting. It is text written by others: Markdown under the policy `note` (T24-018), which has no HTML and loads
 * nothing, and a variable's value goes in once it is parsed (T24-008), never as Markdown.
 *
 * The renderer is the Text widget's chunk, asked for on the first press; until it is in, or if it fails, the plain text
 * stands there. The description is no use of its variables (T07-013): it asks for nothing.
 */
import { use, useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import { DialogTrigger } from 'react-aria-components';
import { chunkLoader } from '../../app/chunkLoader';
import { useChunk } from '../../app/useChunk';
import { BoardRunContext } from '../../boards/boardRunContext';
import { plainText } from '../../boards/plainText';
import { cutText, pickedWords, shownText } from '../../boards/shownTitle';
import { tp } from '../../boards/t';
import { cx } from '../../kit/cx';
import { Dialog } from '../../kit/Dialog';
import { IconButton } from '../../kit/IconButton';
import { Popover } from '../../kit/Popover';
import { Tooltip } from '../../kit/Tooltip';
import styles from './Board.module.css';

/** The most characters of the hint. */
const MAX_HINT = 300;

export const panelAboutLoader = chunkLoader(
  async () => (await import('../../widgets/text/TextMarkdown')).NoteText,
);

function AboutText({ text, plain }: { readonly text: string; readonly plain: string }) {
  const { states } = use(BoardRunContext);
  const chunk = useChunk(panelAboutLoader);
  const words = useMemo(() => pickedWords(text, states), [text, states]);
  const region = useRef<HTMLDivElement>(null);
  const [scrolls, setScrolls] = useState(false);
  const measure = useCallback(() => {
    const r = region.current;
    if (r !== null) setScrolls(r.scrollHeight > r.clientHeight);
  }, []);
  // After every render: the formatted text takes the plain one's place, and a value can be longer.
  useEffect(measure);
  useEffect(() => {
    window.addEventListener('resize', measure);
    return () => {
      window.removeEventListener('resize', measure);
    };
  }, [measure]);
  // The arrow keys scroll it as soon as it is open.
  useEffect(() => {
    const r = region.current;
    if (r !== null && scrolls && r.closest('[role="dialog"]') === document.activeElement)
      r.focus({ preventScroll: true });
  }, [scrolls]);
  const Formatted = chunk.kind === 'ready' ? chunk.value : null;
  return (
    <div
      ref={region}
      // It scrolls while it is longer than half the window: reachable by keyboard (T24-017).
      // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
      tabIndex={scrolls ? 0 : undefined}
      className={cx(styles['aboutText'])}
      data-about-text={Formatted === null ? 'plain' : 'formatted'}
    >
      {Formatted === null ? <p>{plain}</p> : <Formatted text={text} words={words} plain={plain} />}
    </div>
  );
}

function About({ text, title }: { readonly text: string; readonly title: string }) {
  const { states } = use(BoardRunContext);
  const plain = useMemo(
    // An image without a text, say, has no plain one: then what is written.
    () => shownText(plainText(text) || text, states),
    [text, states],
  );
  const label = tp('panel.about', { title });
  return (
    <DialogTrigger>
      <Tooltip label={cutText(plain, MAX_HINT)} placement="bottom end" wide>
        <IconButton
          icon="info"
          aria-label={label}
          aria-haspopup="dialog"
          className={cx(styles['about'])}
          data-panel-about=""
        />
      </Tooltip>
      <Popover placement="bottom end" wash className={cx(styles['aboutPopover'])}>
        <Dialog aria-label={label}>
          <AboutText text={text} plain={plain} />
        </Dialog>
      </Popover>
    </DialogTrigger>
  );
}

/** The button of a panel with a description, named by the panel's title as shown; nothing without one. */
export function PanelAbout({
  description,
  title,
}: {
  readonly description: string | undefined;
  readonly title: string;
}): ReactElement | null {
  return description === undefined || description.trim() === '' ? null : (
    <About text={description} title={title} />
  );
}
