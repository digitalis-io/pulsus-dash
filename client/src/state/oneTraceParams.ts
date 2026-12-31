/**
 * What the page of one trace shows, in the address (IA-022, T09-023): `split`, `step`, `view`, `at`. An attribute stands as
 * TraceQL writes it. A key that can't be read says nothing. Other keys stay as they are.
 */
import { attributeText, type TraceAttribute } from '../api/traces';
import type { SearchParamPair } from './contextSearch';

type Pairs = readonly SearchParamPair[];

export interface OneAsks {
  readonly split: TraceAttribute | null;
  /** The id of the open step, 16 hex digits. */
  readonly step: string | null;
  /** The part in view, in µs after the trace began. */
  readonly view: { readonly from: number; readonly to: number } | null;
  /** About when it was, in ms since the epoch. */
  readonly at: number | null;
}

const KEYS = ['split', 'step', 'view', 'at'];

const INTRINSIC = /^(?:name|kind|status)$/;
const PLAIN = /^(resource|span|event|scope)\.([A-Za-z_][\w./-]*)$/;
const QUOTED = /^(resource|span|event|scope)\.(".*")$/s;

/** An attribute from its text, null when it is none. */
export function readAttribute(text: string): TraceAttribute | null {
  if (INTRINSIC.test(text)) return { intrinsic: text } as TraceAttribute;
  const plain = PLAIN.exec(text);
  const quoted = QUOTED.exec(text);
  const [, scope = '', key = ''] = plain ?? quoted ?? [];
  if (key === '') return null;
  if (plain !== null) return { scope, key } as TraceAttribute;
  try {
    const own: unknown = JSON.parse(key);
    return typeof own === 'string' && own !== '' ? ({ scope, key: own } as TraceAttribute) : null;
  } catch {
    return null;
  }
}

/** A whole number from 0 on, null when it is none. */
function whole(text: string | undefined): number | null {
  if (text === undefined || !/^(?:0|[1-9]\d{0,15})$/.test(text)) return null;
  const n = Number(text);
  return Number.isSafeInteger(n) ? n : null;
}

export function readOne(rest: Pairs): OneAsks {
  const first = (key: string): string => rest.find(([k]) => k === key)?.[1] ?? '';
  const [from, to, ...more] = first('view').split('-');
  const [a, b] = [whole(from), whole(to)];
  const step = first('step');
  return {
    split: readAttribute(first('split')),
    step: /^[0-9a-f]{16}$/i.test(step) ? step.toLowerCase() : null,
    view: a !== null && b !== null && a < b && more.length === 0 ? { from: a, to: b } : null,
    at: whole(first('at')),
  };
}

export function writeOne(rest: Pairs, { split, step, view, at }: OneAsks): SearchParamPair[] {
  const out = rest.filter(([k]) => !KEYS.includes(k));
  if (split !== null) out.push(['split', attributeText(split)]);
  if (step !== null) out.push(['step', step]);
  if (view !== null) out.push(['view', `${String(view.from)}-${String(view.to)}`]);
  if (at !== null) out.push(['at', String(at)]);
  return out.sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0));
}
