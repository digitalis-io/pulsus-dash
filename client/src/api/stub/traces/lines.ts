/** The stub's traces: the lines that `tracegen` of the server's tests wrote (`wire/fixtures/trace-lines`). */
import other from '../../../../../wire/fixtures/trace-lines/other.ndjson?raw';
import plain from '../../../../../wire/fixtures/trace-lines/plain.ndjson?raw';
import typical from '../../../../../wire/fixtures/trace-lines/typical.ndjson?raw';
import type { TraceLine } from '../../traces';

/** The id of a request of the stub: when it began, in seconds. */
const REQUEST = '7ace000000000001';

export const requestId = (sec: number): string => REQUEST + sec.toString(16).padStart(16, '0');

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
  [typical, plain, other].map((raw) => [idOf(raw), raw]),
);

/** The lines of trace `id`, or null. Each request of the stub is `typical`, under its own id and time. */
export function traceLines(id: string): string | null {
  const raw = NAMED.get(id);
  if (raw !== undefined) return raw;
  if (!/^[0-9a-f]{32}$/.test(id) || !id.startsWith(REQUEST)) return null;
  const [, ...rest] = typical.split('\n');
  const head = linesOf(typical)[0];
  const start = `${String(parseInt(id.slice(16), 16))}000000000`;
  return [JSON.stringify({ ...head, trace_id: id, start_ns: start }), ...rest].join('\n');
}
