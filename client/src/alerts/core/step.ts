/**
 * The alert core's state machine (T16 §4.4, T16-001 to T16-005; #578 §3.1): the TS twin of
 * `server/internal/alertcore/step.go`, branch for branch with the same helper names, and Go's
 * float operation order. `step` never mutates its input: `flaps` is copied when it changes.
 */
import {
  FLAPPING,
  MAINTENANCE,
  SILENCED,
  STALE,
  type Condition,
  type CoreRule,
  type DataStatus,
  type Flags,
  type InstanceState,
  type Policy,
  type Result,
  type ResultKind,
  type State,
  type TickInput,
  type Transition,
  type Unseen,
} from './types';

/** T16-002: Resolved is held this long before Normal. */
export const RESOLVED_HOLD_MS = 15 * 60 * 1000;
/** T16-004: the flapping window (t − FLAP_WINDOW_MS, t]. */
export const FLAP_WINDOW_MS = 60 * 60 * 1000;
/** T16-004: state changes in the window that set flapping. */
export const FLAP_THRESHOLD = 6;
/** T16 §4.3 RingBuf<Ts, 16>. */
const FLAP_CAP = 16;
/** T16-003: consecutive failures before Error under alert. */
const ERRORS_TO_ENTER = 2;
/** T16-003: consecutive ticks without data before it counts. */
const MISSES_TO_ACT = 3;
/** T16-003: a firing alert is held this long without data. */
export const GONE_HOLD_MS = 60 * 60 * 1000;

/** What one tick's result means for the lifecycle (plan #567 §4.2). */
type Outcome = 'true' | 'false' | 'skip' | 'keepLast' | 'missing' | 'error' | 'pause';

/** A new instance: Normal, nothing notified. */
export function newInstance(): InstanceState {
  return {
    state: 'normal',
    since: 0,
    lastEval: 0,
    activeAt: 0,
    firedAt: 0,
    resolvedAt: 0,
    keepFiringSince: 0,
    absentSince: 0,
    noDataSince: 0,
    missed: 0,
    errors: 0,
    flags: 0,
    data: 'ok',
    flaps: [],
    notified: 'normal',
    notifiedFlags: 0,
    notifiedData: 'ok',
    unseen: '',
    openSince: 0,
    held: '',
    toldOpen: '',
    notifiedUnseen: '',
  };
}

/** The mutable copy `step` works on. */
type Mut = { -readonly [K in keyof InstanceState]: InstanceState[K] };

/**
 * One tick of one instance. A tick at or before `prev.lastEval` is a re-run of a done tick and
 * returns `prev` with no record (T16-007). Any result kind other than value, noSeries and paused
 * is read as an error.
 */
export function step(
  prev: InstanceState,
  tick: TickInput,
  rule: CoreRule,
): [InstanceState, Transition[]] {
  if (tick.t <= prev.lastEval) return [prev, []];
  const s: Mut = { ...prev };
  const from = s.state;
  if (s.unseen === '' && (from === 'firing' || from === 'nodata')) s.unseen = from;
  const result = readOf(s, tick.result, rule);
  const input: TickInput = result === tick.result ? tick : { ...tick, result };
  const fromFlags = s.flags;
  const fromData = toldData(s);
  const fromUnseen = toldUnseen(s);
  const { notified, notifiedFlags, notifiedData, notifiedUnseen } = s;

  const out = classify(input, rule, s);
  s.data = dataOf(input.result, rule);
  const b = base(from, out, input.result.kind, rule, s);
  let to = b;
  if (out !== 'skip') {
    to = apply(out, b, s, input.t, rule);
  } else if (b === from) {
    // Only the lifecycle timers freeze; flags and the data status still update. Otherwise a resume
    // leaves Paused even when its first result is skipped (#616), and a NoData of a rule that no
    // longer tells of it goes to Normal.
    const d = input.t - prev.lastEval;
    s.activeAt = shift(s.activeAt, d);
    s.keepFiringSince = shift(s.keepFiringSince, d);
    s.resolvedAt = shift(s.resolvedAt, d);
    s.openSince = shift(s.openSince, d);
  }
  if (to === 'firing' && s.firedAt === 0) s.firedAt = input.t;
  seen(from, to, out, input.result.kind, s);
  s.lastEval = input.t;
  if (to !== from) {
    s.state = to;
    s.since = input.t;
    s.flaps = addFlap(s.flaps, input.t);
  }

  let flags: Flags = 0;
  if (input.silenced) flags |= SILENCED;
  if (input.maintenance) flags |= MAINTENANCE;
  if (out === 'keepLast') flags |= STALE;
  if (flapCount(s.flaps, input.t) >= FLAP_THRESHOLD) flags |= FLAPPING;
  s.flags = flags;
  const data = toldData(s);
  const unseen = toldUnseen(s);

  // Records (§4.5).
  const stateChanged = to !== from;
  const marksChanged = flags !== fromFlags || data !== fromData;
  const held =
    notified !== from ||
    notifiedFlags !== fromFlags ||
    notifiedData !== fromData ||
    notifiedUnseen !== fromUnseen;
  const damp = held || (rule.damping && (flags & FLAPPING) !== 0);
  const agree = out !== 'skip' && !stateChanged;
  const recs: Transition[] = [];
  const history = stateChanged || marksChanged;
  const push = (since: State, kept: boolean, outbox: boolean): void => {
    const rec = { t: input.t, from: since, to, flags, data, history: kept, outbox };
    recs.push(unseen === '' ? rec : { ...rec, unseen });
  };
  const tell = (): void => {
    if (to !== 'paused') s.toldOpen = '';
    else if (s.notified !== 'paused') s.toldOpen = s.notified;
    s.notified = to;
    s.notifiedFlags = flags;
    s.notifiedData = data;
    s.notifiedUnseen = unseen;
  };
  if (!damp) {
    // That an alert which ended unseen is fine after all is told, and is no line of the history.
    if (history || unseen !== fromUnseen) push(from, history, true);
    tell();
  } else {
    if (history) push(from, true, false);
    const same = notified === to && notifiedFlags === flags && notifiedData === data;
    if (agree && !(same && notifiedUnseen === unseen)) {
      push(notified, false, true);
      tell();
    }
  }
  return [s, recs];
}

/** The state told last, and before a pause that was told. */
function toldOpen(s: Pick<InstanceState, 'notified' | 'toldOpen'>): State | '' {
  return s.notified === 'paused' ? s.toldOpen : s.notified;
}

/**
 * A tick's result as the instance takes it (Go's `Read`). For an alert that fired and wasn't seen
 * fine since, a count of log lines without a sample is 0, and so is an older value that is missing,
 * unless the rule tells of missing data (T27-002); and any other value that says nothing of the
 * condition is no more than no data. For any other instance it is `r`.
 */
function readOf(s: Pick<InstanceState, 'unseen'>, r: Result, rule: CoreRule): Result {
  if (s.unseen !== 'firing' || rule.kind === 'absence') return r;
  let read = r;
  if (rule.counts === true && !rule.noDataAlert && rule.kind === 'threshold') {
    if (r.kind === 'noSeries') read = { ...r, kind: 'value', value: 0 };
    if (read.kind === 'value') read = { ...read, past: r.past ?? 0 };
  }
  return read.kind === 'value' && unknown(rule.cond, read) ? { kind: 'noSeries', value: 0 } : read;
}

/**
 * The data status as the records tell it: missing data is told of only as the state NoData. Until
 * then, and always when the rule doesn't tell of it, it is a fact of the instance alone (`data`).
 */
export function toldData(s: Pick<InstanceState, 'state' | 'data'>): DataStatus {
  return s.data === 'noData' && s.state !== 'nodata' ? 'ok' : s.data;
}

/**
 * `unseen` as the records tell it: of an alert that is over, in Normal, Pending or Resolved. One
 * that is open tells it by its state, and a pause says nothing.
 */
export function toldUnseen(s: Pick<InstanceState, 'state' | 'unseen'>): Unseen | '' {
  return s.state === 'normal' || s.state === 'pending' || s.state === 'resolved' ? s.unseen : '';
}

/**
 * Updates `unseen` after a tick that led from `from` to `to`. Only a value tells that an alert is
 * fine, or a failed query of one that is open under the error policy OK.
 */
function seen(from: State, to: State, out: Outcome, kind: ResultKind, s: Mut): void {
  if (to !== 'paused') s.held = '';
  switch (to) {
    case 'firing':
      s.unseen = 'firing';
      s.openSince = 0;
      return;
    case 'nodata':
      if (s.unseen !== 'firing') s.unseen = 'nodata';
      return;
    case 'error':
    case 'paused':
      return;
    default:
  }
  s.openSince = 0;
  const open = from !== 'normal' && from !== 'pending' && from !== 'resolved';
  const fine = kind === 'value' && (out === 'false' || s.unseen === 'nodata');
  const failed = kind !== 'value' && kind !== 'noSeries' && kind !== 'paused';
  if (fine || (failed && out === 'false' && open)) s.unseen = '';
}

/** A policy as the core reads it: anything but ignore, keepLast and ok is alert. */
export function policyOf(p: Policy): Policy {
  return p === 'ignore' || p === 'keepLast' || p === 'ok' ? p : 'alert';
}

function shift(at: number, d: number): number {
  return at !== 0 ? at + d : at;
}

/** `flaps` plus t in a new array, keeping the newest FLAP_CAP. */
function addFlap(flaps: readonly number[], t: number): number[] {
  const kept = flaps.length >= FLAP_CAP ? flaps.slice(flaps.length - FLAP_CAP + 1) : flaps.slice();
  kept.push(t);
  return kept;
}

/** The number of state changes in (t − FLAP_WINDOW_MS, t]. */
export function flapCount(flaps: readonly number[], t: number): number {
  let n = 0;
  for (const f of flaps) if (f > t - FLAP_WINDOW_MS && f <= t) n++;
  return n;
}

/** The data status a result sets (T16-003). */
function dataOf(r: Result, rule: CoreRule): DataStatus {
  switch (r.kind) {
    case 'value':
    case 'paused':
      return 'ok';
    case 'noSeries':
      return rule.kind === 'absence' ? 'ok' : 'noData';
    default:
      return 'error';
  }
}

/**
 * §4.2: the outcome of a result, updating errors, absentSince and the run without data, which a
 * value ends, and the second failed query in a row. A single one is left out of it, with its time.
 */
function classify(input: TickInput, rule: CoreRule, s: Mut): Outcome {
  const kind = input.result.kind;
  if (kind !== 'noSeries' && kind !== 'value' && kind !== 'paused' && s.errors === 0) {
    s.noDataSince = shift(s.noDataSince, input.t - s.lastEval);
  } else if (kind !== 'noSeries') {
    s.noDataSince = 0;
    s.missed = 0;
  }
  switch (kind) {
    case 'paused':
      s.errors = 0;
      s.absentSince = 0;
      return 'pause';
    case 'value':
      s.errors = 0;
      if (rule.kind === 'absence') {
        s.absentSince = 0;
        return 'false';
      }
      return holds(rule.cond, input.result) ||
        (s.unseen === 'firing' && fromNothing(rule.cond, input.result))
        ? 'true'
        : 'false';
    case 'noSeries':
      s.errors = 0;
      if (rule.kind === 'absence') {
        if (s.absentSince === 0) s.absentSince = input.t;
        // What is absent still doesn't end an alert that is open, however short it was looked for
        // since a failed query or a pause.
        const open = s.state === 'firing' || s.openSince !== 0;
        return open || input.t - s.absentSince >= rule.cond.overMs ? 'true' : 'false';
      }
      if (s.missed === 0) s.noDataSince = input.t;
      s.missed = Math.min(s.missed + 1, MISSES_TO_ACT);
      return 'missing';
    default:
  }
  // An error: absence must be observed continuously, so every policy restarts its interval.
  s.errors = Math.min(s.errors + 1, ERRORS_TO_ENTER);
  s.absentSince = 0;
  switch (policyOf(rule.error)) {
    case 'ignore':
      return 'skip';
    case 'keepLast':
      return 'keepLast';
    case 'ok':
      return 'false';
    default:
      return s.errors >= ERRORS_TO_ENTER ? 'error' : 'skip';
  }
}

/** How far a value moved from a known older one in the direction that the condition looks for. */
const moved = (c: Condition, v: number, past: number): number =>
  c.op === 'decrease' ? past - v : v - past;

/**
 * Whether a value says nothing of the condition: NaN, or a change from an older value that isn't
 * known, or whose size isn't (Inf since Inf, or by percent from ±Inf in the direction that is
 * looked for). `holds` is false for all of them.
 */
export function unknown(c: Condition, r: Result): boolean {
  if (Number.isNaN(r.value)) return true;
  if (c.type !== 'change') return false;
  const past = r.past ?? NaN;
  if (Number.isNaN(past)) return true;
  const d = moved(c, r.value, past);
  return Number.isNaN(d) || (c.percent && Math.abs(past) === Infinity && d > 0);
}

/**
 * A change by percent from 0 in the direction that is looked for. `holds` is false, since it has no
 * percentage, and so no alert begins with it; but it is more than any, so an alert that fired goes on.
 */
export function fromNothing(c: Condition, r: Result): boolean {
  return c.type === 'change' && c.percent && r.past === 0 && moved(c, r.value, 0) > 0;
}

/**
 * The condition on a value (product 07 Table 4.3). NaN anywhere is false; an unknown past, or a
 * past of 0 in percent mode, is false.
 */
export function holds(c: Condition, r: Result): boolean {
  const v = r.value;
  if (Number.isNaN(v)) return false;
  switch (c.type) {
    case 'threshold':
      if (c.op === 'above') return v > c.value;
      if (c.op === 'below') return v < c.value;
      return false;
    case 'range':
      if (c.op === 'inside') return c.low <= v && v <= c.high;
      if (c.op === 'outside') return v < c.low || v > c.high;
      return false;
    case 'change': {
      if (r.past === undefined || Number.isNaN(r.past)) return false;
      const past = r.past;
      let d = v - past;
      if (c.op === 'decrease') d = past - v;
      else if (c.op !== 'increase') return false;
      if (c.percent) {
        if (past === 0) return false;
        return (d / Math.abs(past)) * 100 > c.by;
      }
      return d > c.by;
    }
    case 'sloBurn':
      // The burn score (T16-041): above 1 exactly when some pair's windows both burn faster than
      // its factor.
      return v > 1;
    default:
      return false;
  }
}

/**
 * §4.3: the state a tick starts from. What was open before a pause goes on after it as if there had
 * been none. An alert that fired and went into Error, NoData or a pause is Firing again when the
 * condition holds: it is the same alert, without a new `for`. Without data after an Error it stays
 * in it, as it would in Firing; an Error that no alert was open before is over when the query works.
 */
function base(from: State, out: Outcome, kind: ResultKind, rule: CoreRule, s: Mut): State {
  let cur = from;
  if (cur === 'paused' && out !== 'pause') cur = s.held === '' ? 'normal' : s.held;
  if (cur === 'error' && kind === 'noSeries') {
    if (s.unseen === 'nodata' && rule.noDataAlert) {
      cur = 'nodata';
    } else if (s.openSince === 0 && (s.unseen !== 'firing' || !rule.noDataAlert)) {
      cur = 'normal';
      // The rule no longer tells of missing data: only the Error was open, if it was told, and the
      // query works.
      if (s.unseen === 'nodata' && toldOpen(s) === 'error') s.unseen = '';
    }
  }
  if ((cur === from && cur !== 'error' && cur !== 'nodata') || cur === 'normal') return cur;
  if (s.openSince !== 0 && (out === 'true' || (cur === 'firing' && kind !== 'value'))) {
    s.activeAt = s.openSince;
    s.openSince = 0;
    return 'firing';
  }
  return kind === 'value' || (cur === 'nodata' && !rule.noDataAlert) ? 'normal' : cur;
}

/** §4.4: the next state from an outcome and a base state, updating the timers. */
function apply(out: Outcome, b: State, s: Mut, t: number, rule: CoreRule): State {
  let to: State;
  switch (out) {
    case 'missing':
      to = applyMissing(b, s, t, rule);
      break;
    case 'error':
      to = 'error';
      break;
    case 'pause':
      to = 'paused';
      break;
    case 'keepLast':
      to = b;
      break;
    case 'true':
      to = applyTrue(b, s, t, rule);
      break;
    default:
      to = applyFalse(b, s, t, rule);
  }
  if (to === b) return to;
  if (b === 'resolved') s.resolvedAt = 0;
  switch (to) {
    case 'normal':
      if (b === 'firing') {
        s.activeAt = 0;
        s.firedAt = 0;
        s.keepFiringSince = 0;
      }
      break;
    case 'resolved':
      s.resolvedAt = t;
      s.activeAt = 0;
      s.firedAt = 0;
      s.keepFiringSince = 0;
      break;
    case 'nodata':
    case 'error':
    case 'paused':
      if (b === 'firing') s.openSince = s.activeAt;
      if (to === 'paused' && (b === 'firing' || b === 'nodata' || b === 'error')) {
        // An Error of which nobody was told is still the NoData before it.
        s.held = b === 'error' && s.unseen === 'nodata' && toldOpen(s) !== 'error' ? 'nodata' : b;
      }
      s.activeAt = 0;
      s.firedAt = 0;
      s.resolvedAt = 0;
      s.keepFiringSince = 0;
      break;
    default:
  }
  return to;
}

function applyTrue(b: State, s: Mut, t: number, rule: CoreRule): State {
  switch (b) {
    case 'pending':
      if (t - s.activeAt >= rule.forMs) {
        s.firedAt = t;
        return 'firing';
      }
      return 'pending';
    case 'firing':
      s.keepFiringSince = 0;
      if (t - s.activeAt < rule.forMs) {
        s.firedAt = 0;
        return 'pending';
      }
      return 'firing';
    default:
  }
  // Normal, Resolved (and, defensively, any other base): a new activation.
  s.activeAt = t;
  if (rule.forMs === 0) {
    s.firedAt = t;
    return 'firing';
  }
  return 'pending';
}

function applyFalse(b: State, s: Mut, t: number, rule: CoreRule): State {
  switch (b) {
    case 'pending':
      s.activeAt = 0;
      return 'normal';
    case 'firing':
      if (rule.keepFiringMs > 0) {
        if (s.keepFiringSince === 0) s.keepFiringSince = t;
        if (t - s.keepFiringSince < rule.keepFiringMs) return 'firing';
      }
      return 'resolved';
    case 'resolved':
      return t - s.resolvedAt >= RESOLVED_HOLD_MS ? 'normal' : 'resolved';
    default:
      return 'normal';
  }
}

/**
 * A tick without data (T16-003). One missed tick, or two, change nothing. Once the data has been
 * gone for the rule's `for`, and for MISSES_TO_ACT ticks at least, it is NoData, if the rule tells
 * of missing data, and a Pending alert is given up. A Firing one of a rule that doesn't tell is
 * held for GONE_HOLD_MS (longer with a longer `for`) and then ends unseen; one that went
 * into Error is held just so.
 */
function applyMissing(b: State, s: Mut, t: number, rule: CoreRule): State {
  const gone = (ms: number): boolean => s.missed >= MISSES_TO_ACT && t - s.noDataSince >= ms;
  if (rule.noDataAlert && (b === 'nodata' || gone(rule.forMs))) return 'nodata';
  if (b === 'pending' && !gone(rule.forMs)) return 'pending';
  if (b === 'firing' || b === 'error') {
    const held = rule.noDataAlert || !gone(Math.max(GONE_HOLD_MS, rule.forMs));
    return held ? b : 'normal';
  }
  return applyFalse(b, s, t, rule);
}
