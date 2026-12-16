/**
 * Decodes a `LogqlPatternsResponse` body (T26 §5.5, #376): the server source's patterns, a status
 * per sent template, or the loaded source's marker. In its own chunk, loaded with the first patterns
 * answer. Every member is checked; anything else is a `DecodeError` at the JSON pointer of the first
 * bad element. A total or bin is a finite number ≥ 0 (a saturated 2⁶³ − 1 is its nearest double);
 * `completeness.approximation` and `pattern_coverage` are read here (the shared `Completeness` keeps
 * neither), unknown members ignored.
 */
import type { PatternCoverage, PatternRow, PatternStatus, PatternsResult } from '../api/types';
import { DecodeError, decodeCompleteness, decodeLogqlPlanned } from './decode';

/** `SPARK_BINS` (T26-042): the bins of a pattern over the window. */
export const SPARK_BINS = 60;

type Obj = Readonly<Record<string, unknown>>;

const KINDS = ['patterns', 'statuses', 'pipeline'] as const;
const STATUSES: readonly PatternStatus[] = ['new', 'seen', 'unverified'];

function object(v: unknown, path: string): Obj {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) {
    throw new DecodeError(path, 'expected an object');
  }
  return v as Obj;
}

function array(v: unknown, path: string): readonly unknown[] {
  if (!Array.isArray(v)) throw new DecodeError(path, 'expected an array');
  return v;
}

function oneOf<T extends string>(v: unknown, path: string, values: readonly T[]): T {
  const x = values.find((s) => s === v);
  if (x === undefined) throw new DecodeError(path, `expected one of ${values.join(', ')}`);
  return x;
}

function boolean(v: unknown, path: string): boolean {
  if (typeof v !== 'boolean') throw new DecodeError(path, 'expected a boolean');
  return v;
}

/** A count: finite and ≥ 0 (not necessarily a safe integer). */
function count(v: unknown, path: string): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) {
    throw new DecodeError(path, 'expected a finite number ≥ 0');
  }
  return v;
}

function positiveInteger(v: unknown, path: string): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v <= 0) {
    throw new DecodeError(path, 'expected an integer > 0');
  }
  return v;
}

function pattern(v: unknown, path: string): PatternRow {
  const p = object(v, path);
  const template = p['template'];
  if (typeof template !== 'string') throw new DecodeError(`${path}/template`, 'expected a string');
  const bins = array(p['bins'], `${path}/bins`);
  if (bins.length !== SPARK_BINS) {
    throw new DecodeError(`${path}/bins`, `expected ${String(SPARK_BINS)} bins`);
  }
  return {
    template,
    total: count(p['total'], `${path}/total`),
    bins: bins.map((b, i) => count(b, `${path}/bins/${String(i)}`)),
    status: oneOf(p['status'], `${path}/status`, STATUSES),
  };
}

function coverage(v: unknown, path: string): PatternCoverage {
  const c = object(v, path);
  const n = (k: string) => count(c[k], `${path}/${k}`);
  return {
    listCap: n('list_cap'),
    verifyCap: n('verify_cap'),
    candidates: n('candidates'),
    verifiedNew: n('verified_new'),
    verifiedSeen: n('verified_seen'),
    unverified: n('unverified'),
    saturated: boolean(c['saturated'], `${path}/saturated`),
  };
}

export function decodePatterns(body: unknown): PatternsResult {
  const b = object(body, '');
  const kind = oneOf(b['kind'], '/kind', KINDS);
  const planned = decodeLogqlPlanned(b['planned'], '/planned');
  if (kind === 'pipeline') return { kind, planned };
  const raw = object(b['completeness'], '/completeness');
  const diff = {
    planned,
    baselineEmpty: boolean(b['baseline_empty'], '/baseline_empty'),
    truncated: boolean(b['truncated'], '/truncated'),
    completeness: decodeCompleteness(raw, '/completeness'),
    approximation:
      raw['approximation'] === undefined
        ? null
        : oneOf(raw['approximation'], '/completeness/approximation', ['pattern_diff'] as const),
    coverage:
      raw['pattern_coverage'] === undefined
        ? null
        : coverage(raw['pattern_coverage'], '/completeness/pattern_coverage'),
  };
  if (kind === 'statuses') {
    const statuses = array(b['statuses'], '/statuses').map((s, i) =>
      oneOf(s, `/statuses/${String(i)}`, STATUSES),
    );
    return { kind, statuses, ...diff };
  }
  const patterns = array(b['patterns'], '/patterns').map((p, i) =>
    pattern(p, `/patterns/${String(i)}`),
  );
  return { kind, stepMs: positiveInteger(b['step_ms'], '/step_ms'), patterns, ...diff };
}
