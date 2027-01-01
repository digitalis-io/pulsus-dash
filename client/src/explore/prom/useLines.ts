/**
 * What can be done with the queries of the page (SRF-030): work on another one, add one, make one once more, hide it and take
 * it out, by the buttons beside them and by keys that work from anywhere on the page.
 */
import { useCallback, useEffect, useRef, type RefObject } from 'react';
import type { QueryEditorHandle } from '../../editor/QueryEditorHost';
import { tq } from '../../i18n/messages.promPage';
import { inTextField } from '../../kit/inTextField';
import { MOST_QUERIES, type PromQuery } from '../../state/promParams';
import type { TextQuery } from '../query/useTextQuery';
import { asksOf, wholeOf, withHidden, without, withQuery, type Hand } from './asks';

export interface LinesInput {
  readonly query: TextQuery;
  readonly queries: readonly PromQuery[];
  /** The place of the one that is worked on, and what remembers it. */
  readonly hand: number;
  readonly inHand: Hand;
  readonly editor: RefObject<QueryEditorHandle | null>;
  /** Before any of it: presses that wait end. */
  readonly onStart: () => void;
  readonly announce: (words: string) => void;
}

/** The key writes a sign that isn't its letter, or begins one: on some keyboards Alt+Shift+N is a letter of the language. */
const writes = (e: KeyboardEvent): boolean =>
  !e.code.startsWith('Arrow') && `Key${e.key.toUpperCase()}` !== e.code;

export function useLines(p: LinesInput) {
  const { queries, hand, inHand, editor, onStart, announce } = p;
  const { act, turn, draft } = p.query;
  /** After a key on what is gone now. */
  const toEditor = useCallback(() => {
    requestAnimationFrame(() => editor.current?.focus());
  }, [editor]);
  const said = useCallback(
    (whole: string) => {
      const letter = asksOf(whole).queries[inHand.get()]?.letter ?? '';
      announce(tq('live.hand', { letter }));
    },
    [announce, inHand],
  );
  const onHand = useCallback(
    (at: number, byKey = false) => {
      if (at === inHand.get()) return;
      onStart();
      turn((w) => {
        inHand.set(at, w);
        said(w);
      });
      if (byKey) toEditor();
    },
    [onStart, turn, inHand, said, toEditor],
  );
  const onOut = useCallback(
    (at: number, byKey = false) => {
      onStart();
      act((w) => wholeOf(without(asksOf(w), at)));
      if (byKey) toEditor();
    },
    [onStart, act, toEditor],
  );
  const onHide = useCallback(
    (at: number) => {
      act((w) => {
        const a = asksOf(w);
        return wholeOf(withHidden(a, at, a.queries[at]?.hidden !== true));
      });
    },
    [act],
  );
  /** One more, to work on: with nothing in it, or as the one at `of`. */
  const onMore = useCallback(
    (of: number | null, byKey: boolean) => {
      onStart();
      let to = '';
      act((w) => {
        const a = asksOf(w);
        to = wholeOf(withQuery(a, (of === null ? undefined : a.queries[of]) ?? { text: '' }));
        return to;
      });
      said(to);
      if (!byKey) return;
      if (of !== null) toEditor();
      // It begins with a metric.
      else
        requestAnimationFrame(() => {
          const field = document.querySelector<HTMLElement>(
            '[data-tray="metric"] [data-tray-search]',
          );
          field?.focus();
          // Folded, the head of the metrics leads there.
          if (document.activeElement !== field)
            document.querySelector<HTMLElement>('[data-strip] [data-kind="metric"]')?.focus();
        });
    },
    [onStart, act, said, toEditor],
  );
  const isFull = queries.length >= MOST_QUERIES;
  /** The key that did something last, while it is held. */
  const held = useRef('');
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.repeat && e.code === held.current) {
        // Once for a press; nor may the field that has the focus now write it.
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      if (!e.repeat) held.current = '';
      if (e.repeat || e.isComposing) return;
      if (!e.altKey || !e.shiftKey || e.metaKey || e.ctrlKey) return;
      const target = e.composedPath()[0];
      const at = target instanceof Element ? target : null;
      if (at?.closest('[role="dialog"], [role="menu"]') != null) return;
      if (writes(e) && inTextField(target ?? null)) return;
      const by = { ArrowUp: -1, ArrowDown: 1 }[e.code];
      const canAdd = !isFull && draft.get().trim() !== '';
      if (by !== undefined && queries.length > 1)
        onHand(
          (hand + by + queries.length) % queries.length,
          at?.closest('[data-prom-query]') != null,
        );
      // By their place on the keyboard: with Alt some write another sign.
      else if (e.code === 'KeyN' && canAdd) onMore(null, true);
      else if (e.code === 'KeyD' && canAdd) onMore(hand, true);
      else return;
      held.current = e.code;
      e.preventDefault();
      e.stopPropagation();
    };
    // Before the text field, whose own keys copy a line.
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
    };
  }, [queries, hand, isFull, draft, onHand, onMore]);
  return { onHand, onOut, onHide, onMore, isFull } as const;
}
