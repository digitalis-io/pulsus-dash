/**
 * The alert rule spec (T16 §5.3 `AlertRuleSpec`, #524 Part A) and its validator: the TS mirror of
 * `server/internal/alerting/spec`. Three passes, each stopping the later ones, with the same keys
 * and order as the Go validator (both read `wire/fixtures/alert-rule-spec/`):
 *
 * 1. Raw: the bytes are UTF-8 with no leading BOM, the text holds no lone UTF-16 surrogate, and
 *    every surrogate escape inside a string literal is part of a `\uHIGH\uLOW` pair; otherwise
 *    `"" rule.text.malformed`. So no text is ever rewritten to U+FFFD on either side.
 * 2. Shape: a token walk over the text in document order (never `JSON.parse` key order): one
 *    object, exact keys, the §5.3 types, finite numbers, no U+0000 in any key or string
 *    (`rule.text.nul`), and the integers (`planStepMs`, `scrapeMs`, `source.boardVersion`) checked on
 *    their raw token: no `.`/`e`/`E`, and within [minimum, maximum], 2^53 − 1 without one.
 * 3. Rules: the `rule.<prefix>.<reason>` keys, lists by index and maps by byte-sorted key. A
 *    fan-out variable's uses are read by the planner mirrors' scanners (`varUses`, T16-034).
 */
import type { FieldError } from '../api/types';
import { varUses as logVarUses } from '../api/stub/logsPlan';
import { varUses as promVarUses } from '../api/stub/plan';
import { Tracker } from '../api/stub/vars';
import { MAX_SELECTION_BYTES, selectionBytes } from '../api/stub/varsCore';
import { referencedRefs } from '../boards/refRuns';

/** RuleQuery: a ref A–D, its language and text, and its planning inputs. */
export interface RuleQuery {
  readonly ref: string;
  readonly lang: string;
  readonly text: string;
  readonly rate?: string;
  readonly planStepMs?: number;
  /** The data interval of the query in ms (#888); an expression without one takes the largest of the queries it names. */
  readonly scrapeMs?: number;
}

/** RuleCondition (product 07 Table 4.3). */
export interface RuleCondition {
  readonly type: string;
  readonly ref?: string;
  readonly op?: string;
  readonly value?: number;
  readonly low?: number;
  readonly high?: number;
  readonly by?: number;
  readonly byMode?: string;
  readonly over?: string;
  readonly minScore?: number;
  /** SLO burn: the objective in per cent (#684 §3.1). */
  readonly objective?: number;
  /** SLO burn: 1–4 window pairs. */
  readonly windows?: readonly RuleBurnWindow[];
}

/** One window pair of an SLO burn condition (#684 §3.1). */
export interface RuleBurnWindow {
  readonly long: string;
  readonly short: string;
  readonly factor: number;
}

/** RuleLink: the rule's link to one board panel (T16-032). */
export interface RuleLink {
  readonly board: string;
  readonly panel: string;
  readonly refs: readonly string[];
  readonly origin: boolean;
  readonly source: { readonly boardVersion: number; readonly queryHash: string };
}

/** AlertRuleSpec plus `tenant` (#524 §7): the binding slug the rule queries. */
export interface AlertRuleSpec {
  readonly title: string;
  readonly ownerTeam: string;
  readonly tenant?: string;
  readonly kind: string;
  readonly queries: readonly RuleQuery[];
  readonly condition: RuleCondition;
  readonly interval: string;
  readonly for: string;
  readonly keepFiringFor?: string;
  readonly severity: string;
  readonly noData?: string;
  readonly error?: string;
  readonly notify?: boolean;
  readonly damping?: boolean;
  readonly labels?: Readonly<Record<string, string>>;
  readonly annotations?: Readonly<Record<string, string>>;
  /** Literal values per variable (`$__all` included); [] when its `varAll` marker is present. */
  readonly vars?: Readonly<Record<string, readonly string[]>>;
  /** The All markers (#570): a name present is All, its value the regex the board sends. */
  readonly varAll?: Readonly<Record<string, string>>;
  readonly filters?: readonly { readonly label: string; readonly value: string }[];
  readonly fanOut?: {
    readonly variable: string;
    readonly label: string;
    readonly values: readonly string[];
    /** Present: the fan-out is over All, the regex sent; `values` is then []. */
    readonly allValue?: string;
  };
  readonly sloRef?: string;
  readonly links?: readonly RuleLink[];
}

export type RuleSpecResult =
  | { readonly ok: true; readonly spec: AlertRuleSpec }
  | { readonly ok: false; readonly fields: FieldError[] };

const MAX_FIELD_ERRORS = 50;
const MAX_SAFE = '9007199254740991';

// ---- pass 1: raw ----

const MALFORMED: FieldError = { pointer: '', messageKey: 'rule.text.malformed' };

const HEX4 = /^[0-9a-fA-F]{4}$/;

/** Whether every surrogate escape inside a string literal of `s` is part of a pair (Go `escapesPaired`). */
function escapesPaired(s: string): boolean {
  let inString = false;
  let pendingHigh = false;
  for (let i = 0; i < s.length;) {
    const c = s.charAt(i);
    if (!inString) {
      if (c === '"') inString = true;
      i++;
      continue;
    }
    if (c === '"') {
      if (pendingHigh) return false;
      inString = false;
      i++;
    } else if (c === '\\' && s.charAt(i + 1) === 'u' && HEX4.test(s.slice(i + 2, i + 6))) {
      const v = parseInt(s.slice(i + 2, i + 6), 16);
      if (v >= 0xd800 && v <= 0xdbff) {
        if (pendingHigh) return false;
        pendingHigh = true;
      } else if (v >= 0xdc00 && v <= 0xdfff) {
        if (!pendingHigh) return false;
        pendingHigh = false;
      } else if (pendingHigh) {
        return false;
      }
      i += 6;
    } else {
      if (pendingHigh) return false;
      i += c === '\\' ? 2 : 1;
    }
  }
  return !pendingHigh;
}

/** Whether `s` holds a UTF-16 surrogate code unit that is not part of a pair. */
function hasLoneSurrogate(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const u = s.charCodeAt(i);
    if (u >= 0xd800 && u <= 0xdbff) {
      const n = s.charCodeAt(i + 1);
      if (!(n >= 0xdc00 && n <= 0xdfff)) return true;
      i++;
    } else if (u >= 0xdc00 && u <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function rawProblem(text: string): boolean {
  return text.startsWith('﻿') || hasLoneSurrogate(text) || !escapesPaired(text);
}

// ---- pass 2: shape ----

type ValueType =
  | { readonly kind: 'string' | 'bool' | 'number' }
  | {
      readonly kind: 'int';
      readonly min: string;
      /** Absent: 2^53 − 1. */
      readonly max?: string;
      readonly notInt: string;
      readonly range: string;
    }
  | { readonly kind: 'array'; readonly elem: ValueType }
  | { readonly kind: 'object'; readonly shape: readonly Field[] }
  | { readonly kind: 'map'; readonly elem: ValueType };

interface Field {
  readonly name: string;
  readonly required: boolean;
  readonly type: ValueType;
}

const tString: ValueType = { kind: 'string' };
const tBool: ValueType = { kind: 'bool' };
const tNumber: ValueType = { kind: 'number' };
const tStrings: ValueType = { kind: 'array', elem: tString };
const fld = (name: string, required: boolean, type: ValueType): Field => ({ name, required, type });
const obj = (shape: readonly Field[]): ValueType => ({ kind: 'object', shape });

const QUERY_SHAPE = [
  fld('ref', true, tString),
  fld('lang', true, tString),
  fld('text', true, tString),
  fld('rate', false, tString),
  fld('planStepMs', false, {
    kind: 'int',
    min: '1000',
    notInt: 'rule.queries.planStepMs.notInteger',
    range: 'rule.queries.planStepMs.outOfRange',
  }),
  fld('scrapeMs', false, {
    kind: 'int',
    min: '15000',
    max: '86400000',
    notInt: 'rule.queries.scrapeMs.notInteger',
    range: 'rule.queries.scrapeMs.outOfRange',
  }),
];
const CONDITION_SHAPE = [
  fld('type', true, tString),
  fld('ref', false, tString),
  fld('op', false, tString),
  fld('value', false, tNumber),
  fld('low', false, tNumber),
  fld('high', false, tNumber),
  fld('by', false, tNumber),
  fld('byMode', false, tString),
  fld('over', false, tString),
  fld('minScore', false, tNumber),
  fld('objective', false, tNumber),
  fld('windows', false, {
    kind: 'array',
    elem: obj([
      fld('long', true, tString),
      fld('short', true, tString),
      fld('factor', true, tNumber),
    ]),
  }),
];
const SOURCE_SHAPE = [
  fld('boardVersion', true, {
    kind: 'int',
    min: '1',
    notInt: 'rule.links.source.boardVersion.notInteger',
    range: 'rule.links.source.boardVersion.outOfRange',
  }),
  fld('queryHash', true, tString),
];
const LINK_SHAPE = [
  fld('board', true, tString),
  fld('panel', true, tString),
  fld('refs', true, tStrings),
  fld('origin', true, tBool),
  fld('source', true, obj(SOURCE_SHAPE)),
];
const RULE: ValueType = obj([
  fld('title', true, tString),
  fld('ownerTeam', true, tString),
  fld('tenant', false, tString),
  fld('kind', true, tString),
  fld('queries', true, { kind: 'array', elem: obj(QUERY_SHAPE) }),
  fld('condition', true, obj(CONDITION_SHAPE)),
  fld('interval', true, tString),
  fld('for', true, tString),
  fld('keepFiringFor', false, tString),
  fld('severity', true, tString),
  fld('noData', false, tString),
  fld('error', false, tString),
  fld('notify', false, tBool),
  fld('damping', false, tBool),
  fld('labels', false, { kind: 'map', elem: tString }),
  fld('annotations', false, { kind: 'map', elem: tString }),
  fld('vars', false, { kind: 'map', elem: tStrings }),
  fld('varAll', false, { kind: 'map', elem: tString }),
  fld('filters', false, {
    kind: 'array',
    elem: obj([fld('label', true, tString), fld('value', true, tString)]),
  }),
  fld(
    'fanOut',
    false,
    obj([
      fld('variable', true, tString),
      fld('label', true, tString),
      fld('values', true, tStrings),
      fld('allValue', false, tString),
    ]),
  ),
  fld('sloRef', false, tString),
  fld('links', false, { kind: 'array', elem: obj(LINK_SHAPE) }),
]);

const escapePointer = (key: string) => key.replaceAll('~', '~0').replaceAll('/', '~1');

/** Compares two non-negative decimal digit strings without leading zeros. */
function cmpDecimal(a: string, b: string): number {
  if (a.length !== b.length) return a.length < b.length ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

const NUMBER = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;
const WS = ' \t\n\r';

/** A walk over text that `JSON.parse` accepted, in document order (Go's shapeChecker). */
class ShapeWalk {
  readonly fields: FieldError[] = [];
  private i = 0;

  constructor(private readonly s: string) {}

  private add(pointer: string, messageKey: string): void {
    if (this.fields.length < MAX_FIELD_ERRORS) this.fields.push({ pointer, messageKey });
  }

  /** The next character after white space, not consumed. */
  private peek(): string {
    while (this.i < this.s.length && WS.includes(this.s.charAt(this.i))) this.i++;
    return this.s.charAt(this.i);
  }

  /** Reads a string literal and returns its value. */
  private string(): string {
    this.peek();
    const start = this.i++;
    while (this.s.charAt(this.i) !== '"') this.i += this.s.charAt(this.i) === '\\' ? 2 : 1;
    this.i++;
    return JSON.parse(this.s.slice(start, this.i)) as string;
  }

  /** Reads a number token and returns it as written. */
  private numberToken(): string {
    NUMBER.lastIndex = this.i;
    const tok = NUMBER.exec(this.s)?.[0] ?? '';
    this.i = NUMBER.lastIndex;
    return tok;
  }

  /** Reads the members of an object or the items of an array after its opening delimiter. */
  private members(close: string, member: () => void): void {
    this.i++;
    if (this.peek() === close) {
      this.i++;
      return;
    }
    for (;;) {
      member();
      const c = this.peek();
      this.i++;
      if (c !== ',') return;
    }
  }

  /** Reads one value of any type. */
  private skip(): void {
    const c = this.peek();
    if (c === '{') {
      this.members('}', () => {
        this.string();
        this.peek();
        this.i++; // ':'
        this.skip();
      });
    } else if (c === '[') {
      this.members(']', () => {
        this.skip();
      });
    } else if (c === '"') {
      this.string();
    } else if (c === 't' || c === 'n') {
      this.i += 4;
    } else if (c === 'f') {
      this.i += 5;
    } else {
      this.numberToken();
    }
  }

  value(pointer: string, t: ValueType): void {
    const c = this.peek();
    if (c === 'n') {
      this.i += 4;
      this.add(pointer, 'rule.json.null');
    } else if (c === '{' && t.kind === 'object') {
      this.object(pointer, t.shape);
    } else if (c === '{' && t.kind === 'map') {
      this.map(pointer, t.elem);
    } else if (c === '[' && t.kind === 'array') {
      let n = 0;
      this.members(']', () => {
        this.value(`${pointer}/${String(n++)}`, t.elem);
      });
    } else if (c === '{' || c === '[') {
      this.add(pointer, 'rule.json.type');
      this.skip();
    } else if (c === '"') {
      const v = this.string();
      if (v.includes('\u0000')) this.add(pointer, 'rule.text.nul');
      else if (t.kind !== 'string') this.add(pointer, 'rule.json.type');
    } else if (c === 't' || c === 'f') {
      this.skip();
      if (t.kind !== 'bool') this.add(pointer, 'rule.json.type');
    } else {
      this.number(pointer, this.numberToken(), t);
    }
  }

  private number(pointer: string, tok: string, t: ValueType): void {
    if (t.kind === 'number') {
      if (!Number.isFinite(Number(tok))) this.add(pointer, 'rule.json.type');
    } else if (t.kind === 'int') {
      if (/[.eE]/.test(tok)) this.add(pointer, t.notInt);
      else if (
        tok.startsWith('-') ||
        cmpDecimal(tok, t.min) < 0 ||
        cmpDecimal(tok, t.max ?? MAX_SAFE) > 0
      ) {
        this.add(pointer, t.range);
      }
    } else {
      this.add(pointer, 'rule.json.type');
    }
  }

  /** One member's key and the problems that skip its value; the key and its pointer. */
  private key(pointer: string): { key: string; p: string } {
    const key = this.string();
    this.peek();
    this.i++; // ':'
    return { key, p: `${pointer}/${escapePointer(key)}` };
  }

  /** The members of an object; pointer "" is the spec (a repeated fanOut is T16-034's tooMany). */
  private object(pointer: string, shape: readonly Field[]): void {
    const seen = new Set<string>();
    this.members('}', () => {
      const { key, p } = this.key(pointer);
      const field = shape.find((x) => x.name === key);
      if (key.includes('\u0000')) {
        this.add(p, 'rule.text.nul');
        this.skip();
      } else if (seen.has(key) && pointer === '' && key === 'fanOut') {
        this.add(p, 'rule.fanout.tooMany');
        this.skip();
      } else if (seen.has(key)) {
        this.add(p, 'rule.json.duplicateKey');
        this.skip();
      } else if (field === undefined) {
        this.add(p, 'rule.json.unknownKey');
        this.skip();
      } else {
        this.value(p, field.type);
      }
      seen.add(key);
    });
    for (const x of shape) {
      if (x.required && !seen.has(x.name)) {
        this.add(`${pointer}/${escapePointer(x.name)}`, 'rule.json.required');
      }
    }
  }

  private map(pointer: string, elem: ValueType): void {
    const seen = new Set<string>();
    this.members('}', () => {
      const { key, p } = this.key(pointer);
      if (key.includes('\u0000')) {
        this.add(p, 'rule.text.nul');
        this.skip();
      } else if (seen.has(key)) {
        this.add(p, 'rule.json.duplicateKey');
        this.skip();
      } else {
        this.value(p, elem);
      }
      seen.add(key);
    });
  }
}

// ---- pass 3: rules ----

const UID = /^[a-z0-9-]{1,40}$/;
const INTERVAL = /^[1-9][0-9]{0,4}[smh]$/;
const DURATION = /^(0|[1-9][0-9]{0,4}[smh])$/;
const OVER = /^[1-9][0-9]{0,4}[smhd]$/;
const LABEL = /^[A-Za-z_][A-Za-z0-9_]*$/;
const VAR_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const QUERY_HASH = /^sha256:[0-9a-f]{64}$/;
const REFS = ['A', 'B', 'C', 'D'];
const KINDS = [
  'threshold',
  'sloBurn',
  'entityTemplate',
  'anomaly',
  'absence',
  'journey',
  'composite',
];
const UNSUPPORTED_KINDS = ['entityTemplate', 'anomaly', 'journey', 'composite'];
const CONDITION_TYPES = ['threshold', 'range', 'change', 'noData', 'anomaly', 'sloBurn'];
const SEVERITIES = ['SEV1', 'SEV2', 'SEV3', 'SEV4'];
const ERROR_MODES = ['alert', 'ignore', 'keepLast', 'ok'];
// Lookups keyed by spec input are Maps, never object literals: an input such as `constructor`
// or `__proto__` must not reach an inherited property (Go maps have none).
const CONDITION_OPS: ReadonlyMap<string, readonly string[]> = new Map([
  ['threshold', ['above', 'below']],
  ['range', ['inside', 'outside']],
  ['change', ['increase', 'decrease']],
  ['noData', []],
  ['sloBurn', []],
]);
const CONDITION_FIELDS: ReadonlyMap<string, readonly string[]> = new Map([
  ['threshold', ['value']],
  ['range', ['low', 'high']],
  ['change', ['by', 'byMode', 'over']],
  ['noData', ['over']],
  ['sloBurn', ['objective', 'windows']],
]);
const VALUE_FIELDS = [
  'value',
  'low',
  'high',
  'by',
  'byMode',
  'over',
  'minScore',
  'objective',
  'windows',
] as const;
const KIND_CONDITIONS: ReadonlyMap<string, readonly string[]> = new Map([
  ['threshold', ['threshold', 'range', 'change']],
  ['absence', ['noData']],
  ['sloBurn', ['sloBurn']],
]);

const encoder = new TextEncoder();
const bytes = (s: string) => encoder.encode(s).length;
/** The code points of `s` (a rule's text counts code points, as Go's utf8.RuneCountInString). */
const cps = (s: string): string[] => Array.from(s);
const codePoints = (s: string) => cps(s).length;
const hasCc = (s: string) =>
  cps(s).some((ch) => {
    const c = ch.codePointAt(0) ?? 0;
    return c <= 0x1f || (c >= 0x7f && c <= 0x9f);
  });
/** Blank: JSON white space only (space, tab, LF, CR), or empty (Go `blank`). */
const blank = (s: string) => /^[ \t\n\r]*$/.test(s);

/** Byte order of UTF-8 strings: code point order (no lone surrogate reaches this pass). */
function byteOrder(a: string, b: string): number {
  const x = cps(a);
  const y = cps(b);
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const d = (x[i]?.codePointAt(0) ?? 0) - (y[i]?.codePointAt(0) ?? 0);
    if (d !== 0) return d;
  }
  return x.length - y.length;
}

function seconds(d: string): number {
  const n = parseInt(d.slice(0, -1), 10);
  const unit = d.slice(-1);
  return unit === 'm' ? n * 60 : unit === 'h' ? n * 3600 : unit === 'd' ? n * 86400 : n;
}

const isData = (lang: string) => lang === 'promql' || lang === 'logql';

type Add = (pointer: string, key: string) => void;

function validateQueries(qs: readonly RuleQuery[], add: Add): void {
  const refOf = (ref: string) => qs.find((q) => q.ref === ref);
  if (qs.length === 0 || qs.length > 4) add('/queries', 'queries.count');
  const dataLang = qs.find((q) => isData(q.lang))?.lang ?? '';
  if (qs.length > 0 && qs.every((q) => q.lang === 'expression'))
    add('/queries', 'queries.data.none');
  qs.forEach((q, i) => {
    const p = `/queries/${String(i)}`;
    if (!REFS.includes(q.ref)) add(`${p}/ref`, 'queries.ref.invalid');
    else if (qs.slice(0, i).some((o) => o.ref === q.ref)) add(`${p}/ref`, 'queries.ref.duplicate');
    if (!isData(q.lang) && q.lang !== 'expression') add(`${p}/lang`, 'queries.lang.invalid');
    else if (isData(q.lang) && q.lang !== dataLang) add(`${p}/lang`, 'queries.lang.mixed');
    if (blank(q.text)) add(`${p}/text`, 'queries.text.empty');
    else if (bytes(q.text) > 16384) add(`${p}/text`, 'queries.text.tooLong');
    else if (q.lang === 'expression') {
      const named = referencedRefs(q.text);
      let key = named.length === 0 ? 'queries.expression.none' : '';
      for (const ref of named) {
        const o = refOf(ref);
        if (o === undefined) key = 'queries.expression.ref.unknown';
        else if (o.lang === 'expression') key = 'queries.expression.chained';
        if (key !== '') break;
      }
      if (key !== '') add(`${p}/text`, key);
    }
    if (q.rate !== undefined && bytes(q.rate) > 64) add(`${p}/rate`, 'queries.rate.invalid');
  });
}

function validateCondition(r: AlertRuleSpec, add: Add): void {
  const c = r.condition;
  let supported = false;
  if (!CONDITION_TYPES.includes(c.type)) add('/condition/type', 'condition.type.invalid');
  else if (c.type === 'anomaly') {
    add('/condition/type', 'condition.type.unsupported');
  } else {
    supported = true;
    const allowed = KIND_CONDITIONS.get(r.kind);
    if (allowed !== undefined && !allowed.includes(c.type)) {
      add('/condition/type', 'condition.kind.mismatch');
    }
  }
  if (c.ref === undefined) add('/condition/ref', 'condition.ref.required');
  else if (!r.queries.some((q) => q.ref === c.ref)) add('/condition/ref', 'condition.ref.unknown');
  if (!supported) return;
  const ops = CONDITION_OPS.get(c.type) ?? [];
  if (c.op === undefined ? ops.length > 0 : !ops.includes(c.op)) {
    add('/condition/op', 'condition.op.invalid');
  }
  const need = CONDITION_FIELDS.get(c.type) ?? [];
  for (const name of VALUE_FIELDS) {
    const present = Object.hasOwn(c, name);
    if (need.includes(name) && !present) add(`/condition/${name}`, `condition.${name}.required`);
    else if (!need.includes(name) && present) {
      add(`/condition/${name}`, `condition.${name}.unexpected`);
    }
  }
  if (c.type === 'range' && c.low !== undefined && c.high !== undefined && c.low >= c.high) {
    add('/condition/high', 'condition.range.order');
  }
  if (c.type === 'change' && c.by !== undefined && c.by <= 0)
    add('/condition/by', 'condition.by.invalid');
  if (
    c.type === 'change' &&
    c.byMode !== undefined &&
    c.byMode !== 'absolute' &&
    c.byMode !== 'percent'
  ) {
    add('/condition/byMode', 'condition.byMode.invalid');
  }
  if (need.includes('over') && c.over !== undefined && !OVER.test(c.over)) {
    add('/condition/over', 'condition.over.invalid');
  }
  if (c.type === 'sloBurn') validateBurn(r, add);
}

/** The SLO burn limits (#684 §3.1, T16-041; Go's `validator.burn`). */
const MAX_OBJECTIVE = 99.9999;
const MAX_WINDOW_POINTS = 10_000;
const MAX_BURN_PRODUCT = 100_000_000_000;

/** Two pairs of the same long and short windows: by duration when both read, else by text. */
function sameWindow(a: RuleBurnWindow, b: RuleBurnWindow): boolean {
  if (OVER.test(a.long) && OVER.test(a.short) && OVER.test(b.long) && OVER.test(b.short)) {
    return seconds(a.long) === seconds(b.long) && seconds(a.short) === seconds(b.short);
  }
  return a.long === b.long && a.short === b.short;
}

/**
 * The SLO burn checks after the condition's field checks: the objective's range, the number of
 * pairs, then each pair's long, short, order, grid, points, factor range and reachability, and a
 * repeated pair.
 */
function validateBurn(r: AlertRuleSpec, add: Add): void {
  const c = r.condition;
  const obj = c.objective;
  const objOK = obj !== undefined && obj > 0 && obj <= MAX_OBJECTIVE;
  if (obj !== undefined && !objOK) add('/condition/objective', 'condition.objective.range');
  const ws = c.windows;
  if (ws === undefined) return;
  if (ws.length === 0 || ws.length > 4) add('/condition/windows', 'condition.windows.count');
  const iv = INTERVAL.test(r.interval) && seconds(r.interval) >= 30 ? seconds(r.interval) : 0;
  ws.forEach((w, i) => {
    const p = `/condition/windows/${String(i)}`;
    const longOK = OVER.test(w.long);
    const shortOK = OVER.test(w.short);
    if (!longOK) add(`${p}/long`, 'condition.windows.long.invalid');
    if (!shortOK) add(`${p}/short`, 'condition.windows.short.invalid');
    if (longOK && shortOK && seconds(w.short) >= seconds(w.long)) {
      add(`${p}/short`, 'condition.windows.order');
    }
    if (iv > 0 && longOK) {
      if (seconds(w.long) % iv !== 0) add(`${p}/long`, 'condition.windows.grid');
      else if (seconds(w.long) / iv > MAX_WINDOW_POINTS)
        add(`${p}/long`, 'condition.windows.points');
    }
    if (iv > 0 && shortOK && seconds(w.short) % iv !== 0) {
      add(`${p}/short`, 'condition.windows.grid');
    }
    if (!(w.factor >= 0.001 && w.factor <= 1000)) {
      add(`${p}/factor`, 'condition.windows.factor.range');
    } else if (
      objOK &&
      Math.round(w.factor * 1000) * (100_000_000 - Math.round(obj * 1_000_000)) >= MAX_BURN_PRODUCT
    ) {
      add(`${p}/factor`, 'condition.windows.factor.unreachable');
    }
    if (ws.slice(0, i).some((o) => sameWindow(o, w))) add(p, 'condition.windows.duplicate');
  });
}

function validateMaps(r: AlertRuleSpec, add: Add): void {
  const stringMap = (
    name: string,
    m: Readonly<Record<string, string>> | undefined,
    maxN: number,
    maxBytes: number,
  ) => {
    if (m === undefined) return;
    // Own entries only, so a key such as `__proto__` is an ordinary key (as in a Go map).
    const entries = Object.entries(m).sort(([a], [b]) => byteOrder(a, b));
    if (entries.length > maxN) add(`/${name}`, `${name}.count`);
    for (const [k, v] of entries) {
      const p = `/${name}/${escapePointer(k)}`;
      if (!LABEL.test(k)) add(p, `${name}.key.invalid`);
      if (bytes(v) > maxBytes) add(p, `${name}.value.tooLong`);
    }
  };
  stringMap('labels', r.labels, 32, 1024);
  stringMap('annotations', r.annotations, 16, 16384);
  if (r.vars === undefined) return;
  const entries = Object.entries(r.vars).sort(([a], [b]) => byteOrder(a, b));
  if (entries.length > 32) add('/vars', 'vars.count');
  for (const [k, vals] of entries) {
    const p = `/vars/${escapePointer(k)}`;
    if (!VAR_NAME.test(k)) add(p, 'vars.name.invalid');
    if (vals.length > 200) add(p, 'vars.values.count');
    vals.forEach((v, j) => {
      if (codePoints(v) > 200) add(`${p}/${String(j)}`, 'vars.value.tooLong');
    });
    // The planners refuse a longer list, at each evaluation (Go `vars.SelectionBytes`).
    if (selectionBytes(vals) > MAX_SELECTION_BYTES) add(p, 'vars.values.tooLong');
  }
}

/** An All marker's regex: 1 to 4096 bytes, no U+0000 (Go `validAllValue`). */
const validAllValue = (s: string): boolean =>
  bytes(s) >= 1 && bytes(s) <= 4096 && !s.includes('\0');

/** The All markers: each names a variable of `vars` whose list is [], with a valid regex. */
function validateVarAll(r: AlertRuleSpec, add: Add): void {
  if (r.varAll === undefined) return;
  for (const [k, v] of Object.entries(r.varAll).sort(([a], [b]) => byteOrder(a, b))) {
    const p = `/varAll/${escapePointer(k)}`;
    const list = r.vars !== undefined && Object.hasOwn(r.vars, k) ? r.vars[k] : undefined;
    if (list === undefined) add(p, 'varAll.unknown');
    if (!validAllValue(v)) add(p, 'varAll.invalid');
    if (list !== undefined && list.length > 0) add(p, 'varAll.values');
  }
}

/** The uses of a variable in a data query, by its language's scanner (Go `varUses`). */
function usesOf(lang: string, text: string, name: string): readonly { whole: boolean }[] {
  if (lang === 'promql') return promVarUses(text, name, new Tracker(false));
  if (lang === 'logql') return logVarUses(text, name, new Tracker(true));
  return [];
}

function validateLinks(r: AlertRuleSpec, add: Add): void {
  const links = r.links ?? [];
  if (links.length > 8) add('/links', 'links.tooMany');
  let origin = false;
  links.forEach((l, i) => {
    const p = `/links/${String(i)}`;
    if (!UID.test(l.board)) add(`${p}/board`, 'links.board.invalid');
    if (!UID.test(l.panel)) add(`${p}/panel`, 'links.panel.invalid');
    if (l.refs.length === 0 || l.refs.length > 4) add(`${p}/refs`, 'links.refs.count');
    l.refs.forEach((ref, j) => {
      if (l.refs.slice(0, j).includes(ref)) add(`${p}/refs/${String(j)}`, 'links.refs.duplicate');
      else if (!r.queries.some((q) => q.ref === ref))
        add(`${p}/refs/${String(j)}`, 'links.ref.unknown');
    });
    if (links.slice(0, i).some((o) => o.board === l.board && o.panel === l.panel)) {
      add(p, 'links.duplicate');
    }
    if (l.origin) {
      if (origin) add(`${p}/origin`, 'links.origin.multiple');
      origin = true;
    }
    if (!QUERY_HASH.test(l.source.queryHash)) {
      add(`${p}/source/queryHash`, 'links.source.queryHash.invalid');
    }
  });
}

/** The rules pass, in the order of plan #524 §3.2 (Go `validate`). */
function validate(r: AlertRuleSpec): FieldError[] {
  const out: FieldError[] = [];
  const add: Add = (pointer, key) => {
    if (out.length < MAX_FIELD_ERRORS) out.push({ pointer, messageKey: `rule.${key}` });
  };
  const n = codePoints(r.title);
  if (n < 1 || n > 200 || hasCc(r.title)) add('/title', 'title.invalid');
  if (!UID.test(r.ownerTeam)) add('/ownerTeam', 'ownerTeam.invalid');
  if (r.tenant !== undefined && !UID.test(r.tenant)) add('/tenant', 'tenant.invalid');
  if (!KINDS.includes(r.kind)) add('/kind', 'kind.invalid');
  else if (UNSUPPORTED_KINDS.includes(r.kind)) add('/kind', 'kind.unsupported');
  validateQueries(r.queries, add);
  validateCondition(r, add);
  if (!INTERVAL.test(r.interval)) add('/interval', 'interval.invalid');
  else if (seconds(r.interval) < 30) add('/interval', 'interval.min');
  if (!DURATION.test(r.for)) add('/for', 'for.invalid');
  if (r.keepFiringFor !== undefined && !DURATION.test(r.keepFiringFor)) {
    add('/keepFiringFor', 'keepFiringFor.invalid');
  }
  if (!SEVERITIES.includes(r.severity)) add('/severity', 'severity.invalid');
  if (r.noData !== undefined && !['ignore', 'alert'].includes(r.noData))
    add('/noData', 'noData.invalid');
  if (r.error !== undefined && !ERROR_MODES.includes(r.error)) add('/error', 'error.invalid');
  validateMaps(r, add);
  validateVarAll(r, add);
  const filters = r.filters ?? [];
  if (filters.length > 20) add('/filters', 'filters.count');
  filters.forEach((x, i) => {
    if (!LABEL.test(x.label)) add(`/filters/${String(i)}/label`, 'filters.label.invalid');
  });
  const fo = r.fanOut;
  if (fo !== undefined) {
    if (!VAR_NAME.test(fo.variable)) add('/fanOut/variable', 'fanout.variable.invalid');
    else if (r.vars === undefined || !Object.hasOwn(r.vars, fo.variable)) {
      add('/fanOut/variable', 'fanout.variable.unknown');
    }
    if (!LABEL.test(fo.label)) add('/fanOut/label', 'fanout.label.invalid');
    if (fo.allValue !== undefined && !validAllValue(fo.allValue)) {
      add('/fanOut/allValue', 'fanout.allValue.invalid');
    }
    // Over All the values are []; else 1 to 200 literal values.
    const n = fo.values.length;
    if (fo.allValue !== undefined ? n !== 0 : n === 0 || n > 200) {
      add('/fanOut/values', 'fanout.values.count');
    }
    // T16-034: the whole value of a positive selector matcher in every data query.
    if (VAR_NAME.test(fo.variable)) {
      r.queries.forEach((q, i) => {
        if (usesOf(q.lang, q.text, fo.variable).some((u) => !u.whole)) {
          add(`/queries/${String(i)}/text`, 'fanout.partialUse');
        }
      });
    }
  }
  if (r.sloRef !== undefined) add('/sloRef', 'sloRef.unsupported');
  validateLinks(r, add);
  return out;
}

// ---- entry points ----

/** The three passes over decoded text. */
export function parseRuleSpecText(text: string): RuleSpecResult {
  if (rawProblem(text)) return { ok: false, fields: [MALFORMED] };
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, fields: [{ pointer: '', messageKey: 'rule.json.invalid' }] };
  }
  const walk = new ShapeWalk(text);
  walk.value('', RULE);
  if (walk.fields.length > 0) return { ok: false, fields: walk.fields };
  const spec = value as AlertRuleSpec;
  const fields = validate(spec);
  return fields.length > 0 ? { ok: false, fields } : { ok: true, spec };
}

/** The three passes over bytes: invalid UTF-8 and a leading BOM are malformed. */
export function parseRuleSpecBytes(b: Uint8Array): RuleSpecResult {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(b);
  } catch {
    return { ok: false, fields: [MALFORMED] };
  }
  return parseRuleSpecText(text);
}

/** The field errors of a spec's bytes ([] when valid). */
export function checkRuleSpecBytes(b: Uint8Array): FieldError[] {
  const r = parseRuleSpecBytes(b);
  return r.ok ? [] : r.fields;
}

/** The field errors of a spec's text ([] when valid). */
export function checkRuleSpecText(text: string): FieldError[] {
  const r = parseRuleSpecText(text);
  return r.ok ? [] : r.fields;
}

/**
 * The field errors of a spec value, by its `JSON.stringify` text: ES2019 writes lone surrogates
 * as escapes, so the raw pass sees them (`TextEncoder` would substitute U+FFFD first).
 */
export function checkRuleSpec(value: unknown): FieldError[] {
  const text = JSON.stringify(value) as string | undefined;
  return checkRuleSpecText(text ?? '');
}
