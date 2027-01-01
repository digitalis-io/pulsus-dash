import { useEffect, useEffectEvent, useRef } from 'react';

/** Enter in a search is about the words: it waits until the source has answered for them, or others are typed. */
export function useEnter(words: string, isDone: boolean, act: () => void): () => void {
  const entered = useRef<string | null>(null);
  const end = useEffectEvent(act);
  useEffect(() => {
    if (entered.current === null || (entered.current === words && !isDone)) return;
    const isSame = entered.current === words;
    entered.current = null;
    if (isSame) end();
  }, [words, isDone]);
  return () => {
    if (isDone) act();
    else entered.current = words;
  };
}
