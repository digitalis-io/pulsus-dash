/**
 * The rows of a board's history (SRF-023): versions and what happened between them, newest first, with the saves that one person
 * made in a row folded into one. And which versions were written in Personal.
 */
import type { BoardHistoryEvent, BoardVersionInfo } from '../../../api/boardHistory';

/** Each save at most this long after the one before, and all of them within this. */
export const GAP_MS = 5 * 60_000;
export const SPAN_MS = 60 * 60_000;

export type Row =
  | { readonly kind: 'version'; readonly version: BoardVersionInfo }
  /** Newest first, at least two. */
  | { readonly kind: 'saves'; readonly saves: readonly BoardVersionInfo[] }
  | { readonly kind: 'event'; readonly event: BoardHistoryEvent };

const at = (v: BoardVersionInfo): number => Date.parse(v.createdAt);

/** A save that says nothing but what it changed. The first version changed nothing, and a bare one can't say. */
const isPlain = (v: BoardVersionInfo, live: number): boolean =>
  v.version !== live &&
  v.version > 1 &&
  v.source !== undefined &&
  v.source !== 'import' &&
  v.source !== 'restore' &&
  v.message === undefined &&
  v.importName === undefined &&
  v.restoredFrom === undefined;

const isSameAuthor = ({ author: a }: BoardVersionInfo, { author: b }: BoardVersionInfo): boolean =>
  a.kind === b.kind && a.id === b.id && a.name === b.name;

/** `next`, the older one, goes on the run of `saves`. */
function goesOn(
  saves: readonly BoardVersionInfo[],
  next: BoardVersionInfo,
  dayOf: (ms: number) => string,
): boolean {
  const [newest] = saves;
  const oldest = saves.at(-1);
  if (newest === undefined || oldest === undefined) return false;
  return (
    isSameAuthor(oldest, next) &&
    oldest.source === next.source &&
    // A version between them that doesn't show is somebody else's business.
    oldest.version === next.version + 1 &&
    at(oldest) - at(next) <= GAP_MS &&
    at(newest) - at(next) <= SPAN_MS &&
    dayOf(at(newest)) === dayOf(at(next))
  );
}

/**
 * `versions` and `events` come newest first. An event stands above the version that the board had at that moment.
 * `live` is the board's version now. Every version is in exactly one row.
 */
export function rowsOf(
  versions: readonly BoardVersionInfo[],
  events: readonly BoardHistoryEvent[],
  live: number,
  dayOf: (ms: number) => string,
): readonly Row[] {
  const out: Row[] = [];
  let run: BoardVersionInfo[] = [];
  const close = (): void => {
    const [only] = run;
    if (run.length > 1) out.push({ kind: 'saves', saves: run });
    else if (only !== undefined) out.push({ kind: 'version', version: only });
    run = [];
  };
  let i = 0;
  const upTo = (version: number): void => {
    for (let e = events[i]; e !== undefined && e.version >= version; e = events[++i]) {
      close();
      out.push({ kind: 'event', event: e });
    }
  };
  for (const v of versions) {
    upTo(v.version);
    if (!isPlain(v, live)) {
      close();
      out.push({ kind: 'version', version: v });
      continue;
    }
    if (!goesOn(run, v, dayOf)) close();
    run.push(v);
  }
  upTo(0);
  close();
  return out;
}

/** When it happened: of a run, its last save. */
export function timeOf(r: Row): number {
  if (r.kind === 'event') return Date.parse(r.event.at);
  const v = r.kind === 'version' ? r.version : r.saves[0];
  return v === undefined ? 0 : at(v);
}

/** From one number to another, without a gap. */
export type Span = readonly [from: number, to: number];

function spans(numbers: readonly number[]): readonly Span[] {
  const out: [number, number][] = [];
  for (const n of [...numbers].sort((a, b) => a - b)) {
    const last = out.at(-1);
    if (last?.[1] === n - 1) last[1] = n;
    else out.push([n, n]);
  }
  return out;
}

/**
 * The versions written in Personal: `mine`, which nobody else sees, and `hidden`, which somebody else wrote and which
 * aren't in the list. Of those older than the list goes yet (`more`) nothing is said.
 */
export function writtenInPersonal(
  versions: readonly BoardVersionInfo[],
  events: readonly BoardHistoryEvent[],
  live: number,
  more: boolean,
): { readonly mine: readonly Span[]; readonly hidden: readonly Span[] } {
  // What was live when the board came to Shared everyone sees.
  const shared = new Set(
    events.filter((e) => e.kind === 'move' && e.toArea === 'shared').map((e) => e.version),
  );
  const mine = versions.filter(
    (v) => v.private && v.source !== undefined && !shared.has(v.version),
  );
  const there = new Set(versions.map((v) => v.version));
  const oldest = versions.at(-1)?.version ?? live;
  const hidden: number[] = [];
  for (let n = more ? oldest : 1; n <= live; n++) if (!there.has(n)) hidden.push(n);
  return { mine: spans(mine.map((v) => v.version)), hidden: spans(hidden) };
}
