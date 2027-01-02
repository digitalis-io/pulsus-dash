/** Waits for the press that is under way on a chip (T09-029 item 5). */
import { useEffect, useRef, type RefObject } from 'react';

/** By touch the click, and the focus before it, come as an event of their own after the finger is up; if none does, it was no tap. */
const TAP_MS = 400;

/**
 * Runs what leaving a row does, but during a press on a chip only once that is done, click and all: another chip would move the
 * pressed one away from under it. Presses elsewhere, such as *Save*, need what was typed at once.
 */
export function useAfterPress(chips: RefObject<HTMLElement | null>): (run: () => void) => void {
  const press = useRef<{ readonly then: (() => void)[] } | null>(null);
  useEffect(() => {
    let timer = 0;
    const end = () => {
      clearTimeout(timer);
      const was = press.current;
      press.current = null;
      was?.then.forEach((run) => {
        run();
      });
    };
    const endIn = (ms: number) => {
      if (press.current === null) return;
      clearTimeout(timer);
      timer = window.setTimeout(end, ms);
    };
    const on: Partial<Record<keyof WindowEventMap, (e: Event) => void>> = {
      pointerdown: (e) => {
        end();
        if (chips.current?.contains(e.target as Node) === true) press.current = { then: [] };
      },
      pointerup: (e) => {
        endIn((e as PointerEvent).pointerType === 'touch' ? TAP_MS : 0);
      },
      pointercancel: () => {
        endIn(0);
      },
      // After those who listen to it.
      click: () => {
        endIn(0);
      },
    };
    for (const [name, run] of Object.entries(on)) addEventListener(name, run, true);
    return () => {
      clearTimeout(timer);
      press.current = null;
      for (const [name, run] of Object.entries(on)) removeEventListener(name, run, true);
    };
  }, [chips]);
  return (run) => {
    if (press.current === null) run();
    else press.current.then.push(run);
  };
}
