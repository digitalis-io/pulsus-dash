/** How the stub pairs two metrics (T07-037): the server's rules, over few series and without its order of dropping. */
import type { Pairing, PromMatcher } from '../promBrowse';

export type Labels = Readonly<Record<string, string>>;

export function holds(l: Labels, m: PromMatcher): boolean {
  const v = l[m.label] ?? '';
  const same = m.op.endsWith('~') ? new RegExp(`^(?:${m.value})$`, 's').test(v) : v === m.value;
  return same !== m.op.startsWith('!');
}

export const under = (series: readonly Labels[], ms: readonly PromMatcher[]) =>
  series.filter((l) => ms.every((m) => holds(l, m)));

interface Side {
  readonly all: readonly Labels[];
  readonly under: readonly PromMatcher[];
}

const valuesOf = (s: readonly Labels[], label: string) =>
  new Set(s.flatMap((l) => (l[label] === undefined ? [] : [l[label]])));

function groupsBy(series: readonly Labels[], on: readonly string[]): Map<string, Labels[]> {
  const out = new Map<string, Labels[]>();
  for (const s of series) {
    const key = JSON.stringify(on.map((l) => s[l] ?? ''));
    out.set(key, [...(out.get(key) ?? []), s]);
  }
  return out;
}

/** `on`: pairs by just these; else by the labels with a value in common in all series, whatever the filters. */
export function pairingOf(
  metric: string,
  one: Side,
  other: Side,
  asked?: readonly string[],
): Pairing {
  const [left, right] = [under(one.all, one.under), under(other.all, other.under)];
  const has = (s: readonly Labels[], l: string) => s.some((x) => l in x);
  const both = [...new Set(one.all.flatMap(Object.keys))].filter((l) => has(other.all, l)).sort();
  const meets = (l: string) => {
    const mine = valuesOf(one.all, l);
    return [...valuesOf(other.all, l)].some((v) => mine.has(v));
  };
  const on = asked ?? both.filter(meets);
  const [mine, theirs] = [groupsBy(left, on), groupsBy(right, on)];
  // Nothing in common pairs nothing, unless that is asked for.
  const isApart = asked === undefined && on.length === 0;
  const paired = isApart
    ? 0
    : left.filter((s) => theirs.has(JSON.stringify(on.map((l) => s[l] ?? '')))).length;
  const isOne = (label: string, pairs: boolean) =>
    [...theirs].every(
      ([key, all]) => mine.has(key) !== pairs || new Set(all.map((s) => s[label])).size < 2,
    );
  const more = [...new Set(right.flatMap(Object.keys))]
    .filter((l) => paired > 0 && !on.includes(l) && isOne(l, true))
    .sort();
  const [many, manyToo] = [mine, theirs].map((g) => [...g.values()].some((s) => s.length > 1));
  return {
    metric,
    on: [...on],
    dropped: [],
    shared: both.filter(meets).map((label) => {
      const [l, r] = [valuesOf(left, label), valuesOf(right, label)];
      return { label, both: [...l].filter((v) => r.has(v)).length, left: l.size, right: r.size };
    }),
    differ: both.filter((l) => !meets(l)),
    brings: more.filter((l) => isOne(l, false)),
    clash: more.filter((l) => !isOne(l, false)),
    left: left.length,
    paired,
    many: isApart
      ? 'none'
      : many === true
        ? manyToo === true
          ? 'both'
          : 'left'
        : manyToo === true
          ? 'right'
          : 'none',
  };
}
