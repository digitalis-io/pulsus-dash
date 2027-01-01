/**
 * A corpus case decoded and checked (#578 §2; test support only): the TS twin of Go's
 * `decodeCase` (`server/internal/alertcore/corpus_test.go`). It enforces the case schema
 * (`wire/schemas/alert-core-case.schema.json`: keys, types, patterns, enums and bounds) by hand,
 * since the client takes no JSON-schema dependency (ADR-0014), then the core's checks: the rule
 * maps (`fromSpec`), tick times increase, expected flags are in their fixed order.
 */
import { fromSpec } from './rule';
import { newInstance } from './step';
import {
  DATA_STATUSES,
  FLAG_NAMES,
  HEALTHS,
  RESULT_KINDS,
  STATES,
  UNSEEN,
  type CoreRule,
  type DataStatus,
  type Flags,
  type Held,
  type Health,
  type InstanceState,
  type Result,
  type State,
  type TickInput,
  type Transition,
  type Unseen,
} from './types';

export interface CorpusCase {
  readonly name: string;
  readonly rule: CoreRule;
  readonly initial: InstanceState;
  readonly ticks: readonly TickInput[];
  /** Per tick; null = not asserted. */
  readonly health: readonly (Health | null)[];
  readonly expect: readonly Transition[];
}

const TIME = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$/;
const NAME = /^[a-z0-9-]{1,64}$/;
const INTERVAL = /^[1-9][0-9]{0,4}[smh]$/;
const DURATION = /^(0|[1-9][0-9]{0,4}[smh])$/;
const OVER = /^[1-9][0-9]{0,4}[smhd]$/;
const KINDS = [
  'threshold',
  'sloBurn',
  'entityTemplate',
  'anomaly',
  'absence',
  'journey',
  'composite',
];
const COND_TYPES = ['threshold', 'range', 'change', 'noData', 'anomaly', 'sloBurn'];
const OPS = ['above', 'below', 'inside', 'outside', 'increase', 'decrease'];
const SEVERITIES = ['SEV1', 'SEV2', 'SEV3', 'SEV4'];
const POLICIES = ['alert', 'ignore', 'keepLast', 'ok'];
const RULE_KEYS = [
  'kind',
  'condition',
  'interval',
  'for',
  'keepFiringFor',
  'severity',
  'noData',
  'error',
  'damping',
];
const CONDITION_KEYS = [
  'type',
  'ref',
  'op',
  'value',
  'low',
  'high',
  'by',
  'byMode',
  'over',
  'minScore',
  'objective',
  'windows',
];
const INSTANCE_KEYS = [
  'state',
  'since',
  'lastEval',
  'activeAt',
  'firedAt',
  'resolvedAt',
  'keepFiringSince',
  'absentSince',
  'noDataSince',
  'missed',
  'errors',
  'flags',
  'data',
  'flaps',
  'notified',
  'notifiedFlags',
  'notifiedData',
];
const TRANSITION_KEYS = ['t', 'from', 'to', 'flags', 'data', 'history', 'outbox'];

type Obj = Readonly<Record<string, unknown>>;

class CaseError extends Error {}

function fail(path: string, msg: string): never {
  throw new CaseError(`${path === '' ? '/' : path}: ${msg}`);
}

function object(v: unknown, path: string): Obj {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) fail(path, 'not an object');
  return v as Obj;
}

function array(v: unknown, path: string): readonly unknown[] {
  if (!Array.isArray(v)) fail(path, 'not an array');
  return v as readonly unknown[];
}

function keysWithin(
  o: Obj,
  allowed: readonly string[],
  required: readonly string[],
  path: string,
): void {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) fail(`${path}/${k}`, 'key not allowed');
  for (const k of required) if (!(k in o)) fail(`${path}/${k}`, 'key missing');
}

function str(v: unknown, path: string): string {
  if (typeof v !== 'string') fail(path, 'not a string');
  return v;
}

function oneOf<T extends string>(v: unknown, set: readonly T[], path: string): T {
  const s = str(v, path);
  const x = set.find((e) => e === s);
  if (x === undefined) fail(path, `${JSON.stringify(s)} is not one of ${set.join(', ')}`);
  return x;
}

function matching(v: unknown, re: RegExp, path: string): string {
  const s = str(v, path);
  if (!re.test(s)) fail(path, `${JSON.stringify(s)} does not match ${re.source}`);
  return s;
}

function num(v: unknown, path: string): number {
  if (typeof v !== 'number') fail(path, 'not a number');
  return v;
}

function bool(v: unknown, path: string): boolean {
  if (typeof v !== 'boolean') fail(path, 'not a boolean');
  return v;
}

/** A unix ms time of an instance: an integer in [0, 2^53 − 1]. */
function ms(v: unknown, path: string): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) fail(path, 'not a ms time');
  return v;
}

/** A corpus number: a JSON number, or "NaN", "+Inf" or "-Inf". */
function corpusNumber(v: unknown, path: string): number {
  if (typeof v === 'number') return v;
  switch (v) {
    case 'NaN':
      return NaN;
    case '+Inf':
      return Infinity;
    case '-Inf':
      return -Infinity;
    default:
      return fail(path, 'not a number, NaN, +Inf or -Inf');
  }
}

/** An RFC 3339 UTC time with Z and whole seconds, as unix ms. */
function time(v: unknown, path: string): number {
  const s = matching(v, TIME, path);
  const t = Date.parse(s);
  if (Number.isNaN(t) || new Date(t).toISOString().replace('.000Z', 'Z') !== s) {
    fail(path, `${s} is not a time`);
  }
  return t;
}

/** Flag names in any order (unique, known) as bits; `ordered` also needs the fixed order. */
function flags(v: unknown, path: string, ordered: boolean): Flags {
  const names = array(v, path);
  if (names.length > FLAG_NAMES.length) fail(path, 'too many flags');
  let out = 0;
  let last = -1;
  names.forEach((n, i) => {
    const bit = FLAG_NAMES.indexOf(oneOf(n, FLAG_NAMES, `${path}/${String(i)}`));
    if ((out & (1 << bit)) !== 0) fail(path, `repeated flag ${String(n)}`);
    if (ordered && bit < last)
      fail(path, 'flags not in the order flapping, maintenance, silenced, stale');
    last = bit;
    out |= 1 << bit;
  });
  return out;
}

function checkRule(v: unknown): void {
  const r = object(v, '/rule');
  keysWithin(r, RULE_KEYS, ['kind', 'condition', 'interval', 'for', 'severity'], '/rule');
  oneOf(r['kind'], KINDS, '/rule/kind');
  const c = object(r['condition'], '/rule/condition');
  keysWithin(c, CONDITION_KEYS, ['type'], '/rule/condition');
  oneOf(c['type'], COND_TYPES, '/rule/condition/type');
  if ('op' in c) oneOf(c['op'], OPS, '/rule/condition/op');
  for (const k of ['value', 'low', 'high', 'by']) if (k in c) num(c[k], `/rule/condition/${k}`);
  if ('byMode' in c) oneOf(c['byMode'], ['absolute', 'percent'], '/rule/condition/byMode');
  if ('over' in c) matching(c['over'], OVER, '/rule/condition/over');
  if ('minScore' in c) {
    const m = num(c['minScore'], '/rule/condition/minScore');
    if (m < 0 || m > 1) fail('/rule/condition/minScore', 'outside [0, 1]');
  }
  if ('ref' in c) oneOf(c['ref'], ['A', 'B', 'C', 'D'], '/rule/condition/ref');
  if ('objective' in c) num(c['objective'], '/rule/condition/objective');
  if ('windows' in c) {
    const ws = array(c['windows'], '/rule/condition/windows');
    if (ws.length === 0 || ws.length > 4) fail('/rule/condition/windows', 'not 1 to 4 pairs');
    ws.forEach((v, i) => {
      const path = `/rule/condition/windows/${String(i)}`;
      const w = object(v, path);
      keysWithin(w, ['long', 'short', 'factor'], ['long', 'short', 'factor'], path);
      matching(w['long'], OVER, `${path}/long`);
      matching(w['short'], OVER, `${path}/short`);
      num(w['factor'], `${path}/factor`);
    });
  }
  matching(r['interval'], INTERVAL, '/rule/interval');
  matching(r['for'], DURATION, '/rule/for');
  if ('keepFiringFor' in r) matching(r['keepFiringFor'], DURATION, '/rule/keepFiringFor');
  oneOf(r['severity'], SEVERITIES, '/rule/severity');
  if ('noData' in r) oneOf(r['noData'], ['ignore', 'alert'], '/rule/noData');
  if ('error' in r) oneOf(r['error'], POLICIES, '/rule/error');
  if ('damping' in r) bool(r['damping'], '/rule/damping');
}

function initialOf(v: unknown): InstanceState {
  if (v === null) return newInstance();
  const o = object(v, '/initial');
  const more = ['unseen', 'openSince', 'held', 'toldOpen', 'notifiedUnseen'];
  keysWithin(o, [...INSTANCE_KEYS, ...more], INSTANCE_KEYS, '/initial');
  const flaps = array(o['flaps'], '/initial/flaps');
  if (flaps.length > 16) fail('/initial/flaps', 'more than 16 flaps');
  const errors = o['errors'];
  if (typeof errors !== 'number' || !Number.isInteger(errors) || errors < 0 || errors > 2) {
    fail('/initial/errors', 'not an integer in [0, 2]');
  }
  const missed = o['missed'];
  if (typeof missed !== 'number' || !Number.isInteger(missed) || missed < 0 || missed > 3) {
    fail('/initial/missed', 'not an integer in [0, 3]');
  }
  return {
    state: oneOf<State>(o['state'], STATES, '/initial/state'),
    since: ms(o['since'], '/initial/since'),
    lastEval: ms(o['lastEval'], '/initial/lastEval'),
    activeAt: ms(o['activeAt'], '/initial/activeAt'),
    firedAt: ms(o['firedAt'], '/initial/firedAt'),
    resolvedAt: ms(o['resolvedAt'], '/initial/resolvedAt'),
    keepFiringSince: ms(o['keepFiringSince'], '/initial/keepFiringSince'),
    absentSince: ms(o['absentSince'], '/initial/absentSince'),
    noDataSince: ms(o['noDataSince'], '/initial/noDataSince'),
    missed,
    errors,
    flags: flags(o['flags'], '/initial/flags', false),
    data: oneOf<DataStatus>(o['data'], DATA_STATUSES, '/initial/data'),
    flaps: flaps.map((f, i) => ms(f, `/initial/flaps/${String(i)}`)),
    unseen: oneOf<Unseen | ''>(o['unseen'] ?? '', ['', ...UNSEEN], '/initial/unseen'),
    openSince: ms(o['openSince'] ?? 0, '/initial/openSince'),
    held: oneOf<Held>(o['held'] ?? '', ['', ...UNSEEN, 'error'], '/initial/held'),
    toldOpen: oneOf<State | ''>(o['toldOpen'] ?? '', ['', ...STATES], '/initial/toldOpen'),
    notifiedUnseen: oneOf<Unseen | ''>(
      o['notifiedUnseen'] ?? '',
      ['', ...UNSEEN],
      '/initial/notifiedUnseen',
    ),
    notified: oneOf<State>(o['notified'], STATES, '/initial/notified'),
    notifiedFlags: flags(o['notifiedFlags'], '/initial/notifiedFlags', false),
    notifiedData: oneOf<DataStatus>(o['notifiedData'], DATA_STATUSES, '/initial/notifiedData'),
  };
}

function resultOf(v: unknown, path: string): Result {
  const r = object(v, path);
  keysWithin(r, ['kind', 'value', 'past'], ['kind'], path);
  const kind = oneOf(r['kind'], RESULT_KINDS, `${path}/kind`);
  if (
    (kind === 'value') !== 'value' in r ||
    (kind !== 'value' && kind !== 'noSeries' && 'past' in r)
  ) {
    fail(path, 'value and past only for kind value, value required');
  }
  const value = 'value' in r ? corpusNumber(r['value'], `${path}/value`) : 0;
  if (!('past' in r)) return { kind, value };
  return { kind, value, past: corpusNumber(r['past'], `${path}/past`) };
}

/**
 * Decodes the case `raw` of `file` (its name must be the file's base name); throws on anything the
 * schema or the core refuses.
 */
export function decodeCase(file: string, raw: string): CorpusCase {
  const doc = object(JSON.parse(raw) as unknown, '');
  const top = ['version', 'name', 'about', 'rule', 'initial', 'ticks', 'expect'];
  keysWithin(doc, [...top, 'counts'], top, '');
  if ('counts' in doc && doc['counts'] !== true) fail('/counts', 'not true');
  if (doc['version'] !== 1) fail('/version', 'not 1');
  const name = matching(doc['name'], NAME, '/name');
  if (`${name}.json` !== file.slice(file.lastIndexOf('/') + 1))
    fail('/name', 'does not match the file');
  if (str(doc['about'], '/about') === '') fail('/about', 'empty');
  checkRule(doc['rule']);
  const read = fromSpec(doc['rule'] as Parameters<typeof fromSpec>[0]);
  const rule = 'counts' in doc ? { ...read, counts: true as const } : read;
  const initial = initialOf(doc['initial']);
  const ticksRaw = array(doc['ticks'], '/ticks');
  if (ticksRaw.length === 0) fail('/ticks', 'no ticks');
  const ticks: TickInput[] = [];
  const health: (Health | null)[] = [];
  let last = 0;
  ticksRaw.forEach((v, i) => {
    const path = `/ticks/${String(i)}`;
    const tk = object(v, path);
    keysWithin(tk, ['t', 'result', 'silenced', 'maintenance', 'health'], ['t', 'result'], path);
    const t = time(tk['t'], `${path}/t`);
    if (i > 0 && (t < last || (t === last && name !== 'rerun-same-tick'))) {
      fail(`${path}/t`, 'not after the previous tick');
    }
    last = t;
    ticks.push({
      t,
      result: resultOf(tk['result'], `${path}/result`),
      silenced: 'silenced' in tk ? bool(tk['silenced'], `${path}/silenced`) : false,
      maintenance: 'maintenance' in tk ? bool(tk['maintenance'], `${path}/maintenance`) : false,
    });
    health.push('health' in tk ? oneOf(tk['health'], HEALTHS, `${path}/health`) : null);
  });
  const expect = array(doc['expect'], '/expect').map((v, i): Transition => {
    const path = `/expect/${String(i)}`;
    const e = object(v, path);
    keysWithin(e, [...TRANSITION_KEYS, 'unseen'], TRANSITION_KEYS, path);
    return {
      t: time(e['t'], `${path}/t`),
      from: oneOf<State>(e['from'], STATES, `${path}/from`),
      to: oneOf<State>(e['to'], STATES, `${path}/to`),
      flags: flags(e['flags'], `${path}/flags`, true),
      data: oneOf<DataStatus>(e['data'], DATA_STATUSES, `${path}/data`),
      history: bool(e['history'], `${path}/history`),
      outbox: bool(e['outbox'], `${path}/outbox`),
      ...('unseen' in e ? { unseen: oneOf<Unseen>(e['unseen'], UNSEEN, `${path}/unseen`) } : {}),
    };
  });
  return { name, rule, initial, ticks, health, expect };
}
