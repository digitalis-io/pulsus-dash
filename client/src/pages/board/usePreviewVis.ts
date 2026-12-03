/**
 * The vis the editor's preview draws (plan #411 §4.1): the draft's `vis` in the same render, except
 * while the last change was a keystroke in a text field (`typing.current`): then the draft's vis
 * 150 ms after the last keystroke. A change that is not typing cancels the wait and shows at once.
 * Only the drawing waits: the draft itself is written on every keystroke, so a save or a close
 * never misses an edit. The timer is cleared on unmount and holds no edit.
 */
import { useEffect, useState } from 'react';
import type { DataPanelSpec } from '../../api/types';

type Vis = DataPanelSpec['vis'];

/** How long typing waits before the preview redraws (T27 §4.4). */
export const PREVIEW_TYPING_MS = 150;

export function usePreviewVis(vis: Vis, typing: { readonly current: boolean }): Vis {
  // By value: a board draft may hand the editor an equal vis in a new object on any render.
  const key = JSON.stringify(vis);
  const [shown, setShown] = useState({ key, vis });
  const [pending, setPending] = useState<{ key: string; vis: Vis } | null>(null);
  // Read in render: a change that is not typing shows in this render, with no effect pass.
  const typingNow = typing.current;
  if (typingNow) {
    if (key !== shown.key && key !== pending?.key) setPending({ key, vis });
    else if (key === shown.key && pending !== null) setPending(null);
  } else if (key !== shown.key || pending !== null) {
    setShown({ key, vis });
    setPending(null);
  }
  useEffect(() => {
    if (pending === null) return;
    const id = setTimeout(() => {
      setShown(pending);
      setPending(null);
    }, PREVIEW_TYPING_MS);
    return () => {
      clearTimeout(id);
    };
  }, [pending]);
  // An equal vis keeps the shown object, so the preview's memoised view stays put.
  return typingNow || key === shown.key ? shown.vis : vis;
}
