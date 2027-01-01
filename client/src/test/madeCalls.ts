/** Answers of `calls` for tests, from a few words: boxes by name, lines as `a>b`. */
import type { Calls } from '../api/traces';

type Node = Calls['nodes'][number];
type Call = Calls['calls'][number];

/** `tier` is counted from the lines when it is left out, which must then lead on. */
export function madeCalls(
  nodes: Readonly<Record<string, Partial<Node>>>,
  lines: Readonly<Record<string, Partial<Call>>>,
  more: Partial<Calls> = {},
): Calls {
  const names = Object.keys(nodes);
  const tier = new Map(names.map((n) => [n, 0]));
  const calls = Object.entries(lines).map(([k, v]): Call => {
    const [a = '', b = ''] = k.split('>');
    if (a !== b) tier.set(b, Math.max(tier.get(b) ?? 0, (tier.get(a) ?? 0) + 1));
    return {
      from: names.indexOf(a),
      to: names.indexOf(b),
      count: 100,
      rate: 1,
      failed: 0,
      waited: 1,
      ...v,
    };
  });
  return {
    nodes: names.map((name, id): Node => ({
      id,
      value: { type: 'string', value: name },
      tier: tier.get(name) ?? 0,
      count: 1000,
      rate: 1,
      failed: 0,
      p95_ns: 10e6,
      usual: { count: 1000, failed: 0, p95_ns: 10e6 },
      recorded: true,
      ...nodes[name],
    })),
    calls,
    traces: 1000,
    completeness: { truncated: false, warnings: [], infos: [] },
    ...more,
  };
}
