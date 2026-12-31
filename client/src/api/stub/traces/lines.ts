/** The stub's traces: the lines that `tracegen` of the server's tests wrote (`wire/fixtures/trace-lines`). */
import other from '../../../../../wire/fixtures/trace-lines/other.ndjson?raw';
import plain from '../../../../../wire/fixtures/trace-lines/plain.ndjson?raw';
import quick from '../../../../../wire/fixtures/trace-lines/quick.ndjson?raw';
import typical from '../../../../../wire/fixtures/trace-lines/typical.ndjson?raw';
import type { TraceLine } from '../../traces';
import { DREW, madeAt, MS, REGIONS, type Made } from './made';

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
  const scale = r.slow ? 1 : r.ns / (DREW.quick * MS);
  const at = (ns: number): number => Math.round(ns * scale);
  switch (line.t) {
    case 'head':
      return { ...line, trace_id: id, start_ns: `${String(r.sec)}000000000` };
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
