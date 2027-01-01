import { useEffect, useEffectEvent, useRef } from 'react';

/**
 * Enter in a search is about the words: it waits until the source has answered for them. Whatever else somebody does
 * meanwhile, such as another text, a press or a key elsewhere, ends it.
 */
export function useEnter(words: string, isDone: boolean, act: () => void): () => void {
  const entered = useRef<{ readonly words: string; readonly field: Element | null } | null>(null);
  const end = useEffectEvent(act);
  useEffect(() => {
    const other = (e: Event) => {
      if (e.type === 'click' || e.target !== entered.current?.field) entered.current = null;
    };
    document.addEventListener('click', other, true);
    document.addEventListener('keydown', other, true);
    return () => {
      document.removeEventListener('click', other, true);
      document.removeEventListener('keydown', other, true);
    };
  }, []);
  useEffect(() => {
    const isSame = entered.current?.words === words;
    if (entered.current === null || (isSame && !isDone)) return;
    entered.current = null;
    if (isSame) end();
  }, [words, isDone]);
  return () => {
    if (isDone) act();
    else entered.current = { words, field: document.activeElement };
  };
}
