/** A name that gives way in its middle where it has no room, so that its end stays in sight. Its parent is a `twoParts`. */
import { Fragment, type JSX } from 'react';
import type { Piece } from '../../../explore/prom/names';
import { Marked } from './TrayRow';

/** `at`: where the part begins that stays; undefined: the name gives way at its end. */
export function CutName({
  pieces,
  at,
}: {
  readonly pieces: readonly Piece[];
  readonly at: number | undefined;
}): JSX.Element {
  if (at === undefined) return <Marked pieces={pieces} />;
  const begin: Piece[] = [];
  const end: Piece[] = [];
  let from = 0;
  for (const x of pieces) {
    const cut = Math.max(0, at - from);
    if (cut > 0) begin.push({ ...x, text: x.text.slice(0, cut) });
    if (cut < x.text.length) end.push({ ...x, text: x.text.slice(cut) });
    from += x.text.length;
  }
  return (
    <>
      <span data-begin="">
        <Marked pieces={begin} />
      </span>
      <span data-end="">
        <Marked pieces={end} />
      </span>
    </>
  );
}

/** A name with room for all of it, on several lines if it must: they end after a part of it. Its parent is a `whole`. */
export function WholeName({ pieces }: { readonly pieces: readonly Piece[] }): JSX.Element {
  return (
    <>
      {pieces.flatMap((x, i) =>
        x.text.split(/(?<=[_:.])/).map((text, k) => (
          <Fragment key={`${String(i)} ${String(k)}`}>
            <Marked pieces={[{ ...x, text }]} />
            {/[_:.]$/.test(text) && <wbr />}
          </Fragment>
        )),
      )}
    </>
  );
}
