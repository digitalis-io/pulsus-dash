export function decimate(
  _startMs: number,
  _stepMs: number,
  _v: Float64Array,
  _buckets: number,
): { ts: Float64Array; vs: Float64Array } {
  return { ts: new Float64Array(0), vs: new Float64Array(0) };
}
