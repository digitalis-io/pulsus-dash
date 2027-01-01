/** The steps of a trace as rows, in the order of the calls (T23-042). */
import type { TraceColumns, TraceRows } from './protocol';
import type { Tree } from './tree';

export function callsOf(
  c: TraceColumns,
  _tree: Tree,
  _held: Float64Array,
  _split: boolean,
): TraceRows {
  return {
    line: new Int32Array(0),
    depth: new Uint32Array(0),
    end: new Uint32Array(0),
    at: new Int32Array(c.n).fill(-1),
    of: new Uint32Array(0),
    until: new Float64Array(0),
    runsAt: new Uint32Array(1),
    runTook: new Float64Array(0),
    runHeld: new Float64Array(0),
    runFailed: new Uint32Array(0),
    closed: 0,
    tells: 'kind',
    hueOf: new Uint8Array(c.n),
  };
}
