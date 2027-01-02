/** The colours that the lines of a question have had (VIZ-153): one that comes back, or stays when others go, has the same. */
import { useState } from 'react';

interface Kept {
  readonly of: string;
  readonly colours: ReadonlyMap<string, number>;
}

const NONE: ReadonlyMap<string, number> = new Map();

/**
 * The colours kept of the question `of`, and what keeps those that are `now` settled. To be called while rendering, as the
 * answer changes: nothing is drawn in between.
 */
export function useKeptColours(
  of: string,
): readonly [ReadonlyMap<string, number>, (now: ReadonlyMap<string, number>) => void] {
  const [kept, setKept] = useState<Kept>({ of, colours: NONE });
  const colours = kept.of === of ? kept.colours : NONE;
  return [
    colours,
    (now) => {
      if ([...now.keys()].every((k) => colours.has(k))) return;
      setKept({ of, colours: new Map([...now, ...colours]) });
    },
  ];
}
