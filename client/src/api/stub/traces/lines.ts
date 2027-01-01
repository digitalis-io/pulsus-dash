/** The stub's traces: the lines that `tracegen` of the server's tests wrote (`wire/fixtures/trace-lines`). */
import other from '../../../../../wire/fixtures/trace-lines/other.ndjson?raw';
import plain from '../../../../../wire/fixtures/trace-lines/plain.ndjson?raw';
import quick from '../../../../../wire/fixtures/trace-lines/quick.ndjson?raw';
import typical from '../../../../../wire/fixtures/trace-lines/typical.ndjson?raw';
import type {
  TraceAttribute,
  TraceKeyAttribute,
  TraceLine,
  TraceScope,
  TraceValue,
} from '../../traces';
import { DREW, madeAt, MS, msOf, REGIONS, text, type Made } from './made';

/** The id of a request of the stub: when it began, in seconds. */
const REQUEST = '7ace000000000001';

export const requestId = (sec: number): string => REQUEST + sec.toString(16).padStart(16, '0');

/** The request with this id, or null. */
export const requestOf = (id: string): Made | null =>
  /^[0-9a-f]{32}$/.test(id) && id.startsWith(REQUEST) ? madeAt(parseInt(id.slice(16), 16)) : null;

const linesOf = (raw: string): readonly TraceLine[] =>
  raw
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as TraceLine);

const idOf = (raw: string): string => {
  const head = linesOf(raw)[0];
  return head?.t === 'head' ? head.trace_id : '';
};

const NAMED: ReadonlyMap<string, string> = new Map(
  [typical, quick, plain, other].map((raw) => [idOf(raw), raw]),
);

/** A line of the fixture as `r` has it: its id and time, its region, its duration, and whether its first step failed. */
function lineOf(line: TraceLine, id: string, r: Made): TraceLine {
  const scale = r.ns / ((r.slow ? DREW.slow : DREW.quick) * MS);
  const at = (ns: number): number => Math.round(ns * scale);
  switch (line.t) {
    case 'head':
      return { ...line, trace_id: id, start_ns: `${String(msOf(r.sec))}000000` };
    case 'texts':
      return { ...line, v: line.v.map((v) => (v === REGIONS[0] ? r.region : v)) };
    case 'tree':
      return {
        ...line,
        start: line.start.map(at),
        dur: line.dur.map((d, i) => at((line.start[i] ?? 0) + d) - at(line.start[i] ?? 0)),
        status: line.status.map((s, i) => (i === 0 && r.failed ? 2 : s)),
      };
    case 'detail':
      return {
        ...line,
        events: line.events.map((of) =>
          of.map(([ns, name, attrs]) => [ns === null ? null : at(ns), name, attrs]),
        ),
      };
    default:
      return line;
  }
}

/** The lines of trace `id`, or null. A slow request of the stub is drawn after `typical`, any other after `quick`. */
export function traceLines(id: string): string | null {
  const raw = NAMED.get(id);
  if (raw !== undefined) return raw;
  const r = requestOf(id);
  if (r === null) return null;
  const lines = linesOf(r.slow ? typical : quick).map((l) => JSON.stringify(lineOf(l, id, r)));
  return `${lines.join('\n')}\n`;
}

/** A step of a fixture, with all it says. */
export interface FixtureStep {
  readonly name: string;
  readonly kind: number;
  readonly failed: boolean;
  readonly first: boolean;
  readonly ns: number;
  readonly attrs: readonly (TraceKeyAttribute & { readonly value: TraceValue })[];
}

const TYPE = { s: 'string', i: 'int', d: 'float', b: 'bool', x: 'string' } as const;

function readSteps(raw: string): readonly FixtureStep[] {
  const lines = linesOf(raw);
  const of = <T extends TraceLine['t']>(t: T) =>
    lines.filter((l): l is Extract<TraceLine, { t: T }> => l.t === t);
  const texts = of('texts').flatMap((l) => l.v);
  const [head] = of('head');
  const [names, keys] = [head?.names ?? [], head?.keys ?? []];
  const places = of('resource').flatMap((l) => l.attrs);
  const details = of('detail');
  const [attrs, events] = [details.flatMap((l) => l.attrs), details.flatMap((l) => l.events)];
  const read = (scope: TraceScope, all: (typeof attrs)[number] = []) =>
    all.map(([key, type, at]) => ({
      scope,
      key: keys[key] ?? '',
      value: { type: TYPE[type], value: texts[at] ?? '' },
    }));
  return of('tree').flatMap((tree) =>
    tree.dur.map((ns, i) => ({
      name: names[tree.name[i] ?? 0] ?? '',
      kind: tree.kind[i] ?? 0,
      failed: tree.status[i] === 2,
      first: tree.parent[i] === -1,
      ns,
      attrs: [
        ...read('resource', places[tree.resource[i] ?? 0]),
        ...read('span', attrs[i]),
        ...(events[i] ?? []).flatMap(([, , own]) => read('event', own)),
      ],
    })),
  );
}
const FIXTURES = { slow: readSteps(typical), quick: readSteps(quick) };

/** The steps that the slow requests are drawn after, or the others. */
export const stepsIn = (slow: boolean): readonly FixtureStep[] => FIXTURES[slow ? 'slow' : 'quick'];

/** The steps of `quick` by name and by the value of an attribute of where they ran: how often, and the longest, in ns. */
export function stepsOf(by: TraceAttribute | undefined) {
  const lines = linesOf(quick);
  const head = lines.find((l) => l.t === 'head');
  const texts = lines.find((l) => l.t === 'texts')?.v ?? [];
  const places = lines.find((l) => l.t === 'resource')?.attrs ?? [];
  const tree = lines.find((l) => l.t === 'tree');
  const out = new Map<
    string,
    { name: string; value: TraceValue | null; ns: number; times: number }
  >();
  tree?.dur.forEach((ns, i) => {
    const name = head?.names[tree.name[i] ?? 0] ?? '';
    const attr = places[tree.resource[i] ?? 0]?.find(
      ([key]) => by !== undefined && 'key' in by && head?.keys[key] === by.key,
    );
    const value = attr === undefined ? null : text(texts[attr[2]] ?? '');
    const key = JSON.stringify([name, value]);
    const row = out.get(key) ?? { name, value, ns: 0, times: 0 };
    out.set(key, { ...row, ns: Math.max(row.ns, ns), times: row.times + 1 });
  });
  return [...out.values()];
}
