/** The filter's field (#877): over the Boards row in the menu, in Move to… and on the Boards page. Its count is announced. */
import {
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  type KeyboardEvent,
  type Ref,
} from 'react';
import { usePoliteAnnouncer } from '../../kit/announce';
import { cx } from '../../kit/cx';
import { Icon } from '../../kit/Icon';
import { tt } from './text';
import styles from './FilterField.module.css';

export function FilterField({
  label,
  text,
  count,
  over = false,
  focused = over,
  hint = label,
  ref,
  onText,
  onClear,
  onDown,
  onEnter,
  onLeft,
}: {
  label: string;
  text: string;
  /** What was found; null: nothing is looked for. */
  count: number | null;
  /** It lies over the Boards row. */
  over?: boolean;
  /** It takes the focus as it opens. */
  focused?: boolean;
  /** What the empty field says. */
  hint?: string;
  ref?: Ref<HTMLInputElement>;
  onText: (text: string) => void;
  /** By Escape or its button. */
  onClear: () => void;
  onDown: () => void;
  onEnter: () => void;
  /** The focus went elsewhere. */
  onLeft?: () => void;
}) {
  const { text: said, announce } = usePoliteAnnouncer();
  const now =
    count === null ? '' : count === 0 ? tt('filter.nothing') : tt('filter.found', { n: count });
  useEffect(() => {
    announce(now);
  }, [announce, now]);
  const field = useRef<HTMLInputElement>(null);
  useImperativeHandle(ref, () => field.current as HTMLInputElement);
  useLayoutEffect(() => {
    if (focused) field.current?.focus();
  }, [focused]);
  const onKeyDown = (e: KeyboardEvent): void => {
    // Keys that choose among an input method's words are not for the list.
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'ArrowDown') onDown();
    else if (e.key === 'Enter') onEnter();
    else if (e.key === 'Escape' && (over || text !== '')) onClear();
    else return;
    e.preventDefault();
    e.stopPropagation();
  };
  return (
    <div
      role="presentation"
      className={cx(styles['field'], over ? styles['over'] : undefined)}
      data-tree-filter=""
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) onLeft?.();
      }}
    >
      <span className={cx(styles['glass'])} aria-hidden="true" />
      <input
        ref={field}
        type="text"
        role="searchbox"
        aria-label={label}
        placeholder={hint}
        autoComplete="off"
        spellCheck={false}
        className={cx(styles['input'])}
        value={text}
        onChange={(e) => {
          onText(e.target.value);
        }}
        onKeyDown={onKeyDown}
      />
      {count !== null && (
        <span className={cx(styles['count'])} aria-hidden="true">
          {count}
        </span>
      )}
      {(over || text !== '') && (
        <button
          type="button"
          className={cx(styles['clear'])}
          aria-label={tt('filter.clear')}
          onClick={() => {
            onClear();
            // The button goes; a field that stays has the focus.
            field.current?.focus();
          }}
        >
          <Icon name="x" />
        </button>
      )}
      <span role="status" className={cx(styles['said'])}>
        {said}
      </span>
    </div>
  );
}
