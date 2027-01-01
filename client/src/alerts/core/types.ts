/**
 * The alert core's types (T16 §4.4; #578 §3.1): the TS twin of `server/internal/alertcore/types.go`.
 * Names follow the Go JSON names; times are unix ms and 0 is unset. The flags are Go's bits
 * (`FLAPPING` 1, `MAINTENANCE` 2, `SILENCED` 4, `STALE` 8). Both cores run the corpus
 * `wire/fixtures/alert-core/` and must write identical records (T16-001).
 */

/** An instance's lifecycle state, by its Table 3.2 API name. */
export type State = 'normal' | 'pending' | 'firing' | 'resolved' | 'nodata' | 'error' | 'paused';

export const STATES: readonly State[] = [
  'normal',
  'pending',
  'firing',
  'resolved',
  'nodata',
  'error',
  'paused',
];

/** The alert of an end that nobody saw. */
export type Unseen = 'firing' | 'nodata';

export const UNSEEN: readonly Unseen[] = ['firing', 'nodata'];

/** What a pause holds: '' nothing. */
export type Held = Unseen | 'error' | '';

/** The core's instance flags, a bit set (not acked: the API owns the ack). */
export type Flags = number;

export const FLAPPING = 1;
export const MAINTENANCE = 2;
export const SILENCED = 4;
export const STALE = 8;

/** The JSON names of the flags, in bit order. */
export const FLAG_NAMES = ['flapping', 'maintenance', 'silenced', 'stale'] as const;

/** A rule's Error policy (T16-003). */
export type Policy = 'alert' | 'ignore' | 'keepLast' | 'ok';

export const POLICIES: readonly Policy[] = ['alert', 'ignore', 'keepLast', 'ok'];

export type Severity = 'SEV1' | 'SEV2' | 'SEV3' | 'SEV4';

export const SEVERITIES: readonly Severity[] = ['SEV1', 'SEV2', 'SEV3', 'SEV4'];

/** The client's HealthState of an instance or a severity (T16-005). */
export type Health = 'ok' | 'watch' | 'degraded' | 'failing' | 'unknown';

export const HEALTHS: readonly Health[] = ['ok', 'watch', 'degraded', 'failing', 'unknown'];

/** The last tick's data (T16-003), independent of the lifecycle state. */
export type DataStatus = 'ok' | 'noData' | 'error';

export const DATA_STATUSES: readonly DataStatus[] = ['ok', 'noData', 'error'];

/** What one tick's evaluation returned for an instance. */
export type ResultKind = 'value' | 'noSeries' | 'error' | 'paused';

export const RESULT_KINDS: readonly ResultKind[] = ['value', 'noSeries', 'error', 'paused'];

/** One tick's evaluation of an instance; `past` absent is unknown (change conditions). */
export interface Result {
  readonly kind: ResultKind;
  /** NaN and ±Infinity allowed. */
  readonly value: number;
  readonly past?: number;
}

/** One scheduled tick of an instance. */
export interface TickInput {
  readonly t: number;
  readonly result: Result;
  readonly silenced: boolean;
  readonly maintenance: boolean;
}

/** An instance's state. All times are unix ms; 0 is unset. */
export interface InstanceState {
  readonly state: State;
  readonly since: number;
  readonly lastEval: number;
  readonly activeAt: number;
  readonly firedAt: number;
  readonly resolvedAt: number;
  readonly keepFiringSince: number;
  readonly absentSince: number;
  /** Any kind but absence: the first tick of the current run without data, and its ticks, saturating at 3. */
  readonly noDataSince: number;
  readonly missed: number;
  /** Consecutive failed evaluations, saturating at 2. */
  readonly errors: number;
  /** Firing for an alert that fired, NoData for one of missing data, until a value says that it is over. */
  readonly unseen: Unseen | '';
  /** `activeAt` of the alert that fired and then went into Error, NoData or a pause; 0: none did. */
  readonly openSince: number;
  /** The state that a pause holds. */
  readonly held: Held;
  /** The state that was told before the pause that was told last, until something else is. */
  readonly toldOpen: State | '';
  readonly flags: Flags;
  readonly data: DataStatus;
  /** The newest ≤ 16 counted state-change times, ascending. */
  readonly flaps: readonly number[];
  readonly notified: State;
  readonly notifiedFlags: Flags;
  readonly notifiedData: DataStatus;
  /** `toldUnseen` of the last outbox event. */
  readonly notifiedUnseen: Unseen | '';
}

/** One record: `history` an alert_transitions row, `outbox` an alert_events row. */
export interface Transition {
  readonly t: number;
  readonly from: State;
  readonly to: State;
  readonly flags: Flags;
  readonly data: DataStatus;
  readonly history: boolean;
  readonly outbox: boolean;
  /**
   * On a record to Normal, Pending or Resolved: the alert that was open in this state is over for the
   * evaluator, but nobody saw it fine. So nobody may be told that it is.
   */
  readonly unseen?: Unseen;
}

/** The rule kinds the core evaluates. */
export type Kind = 'threshold' | 'absence' | 'sloBurn';

/** The supported condition types. */
export type CondType = 'threshold' | 'range' | 'change' | 'noData' | 'sloBurn';

/** One window pair of an SLO burn condition, in ticks of the rule's interval; factor × 1000. */
export interface BurnWindow {
  readonly longTicks: number;
  readonly shortTicks: number;
  readonly factorQ: number;
}

/** A rule's condition, reduced to what decides it. */
export interface Condition {
  readonly type: CondType;
  /** above|below, inside|outside, increase|decrease; '' for noData. */
  readonly op: string;
  readonly value: number;
  readonly low: number;
  readonly high: number;
  readonly by: number;
  /** byMode percent. */
  readonly percent: boolean;
  /** The change window or the noData duration. */
  readonly overMs: number;
  /** sloBurn: 100 000 000 − round(objective × 10⁶), the budget in 10⁻⁸ units. */
  readonly budgetQ?: number;
  /** sloBurn: the window pairs. */
  readonly windows?: readonly BurnWindow[];
}

/** What of a rule changes a transition; `intervalMs` is not read by `step`. */
export interface CoreRule {
  readonly kind: Kind;
  readonly cond: Condition;
  readonly intervalMs: number;
  readonly forMs: number;
  readonly keepFiringMs: number;
  readonly severity: Severity;
  /** Missing data is an alert of its own, NoData. */
  readonly noDataAlert: boolean;
  readonly error: Policy;
  readonly damping: boolean;
  /** The query counts log lines, and a series without a sample is certainly 0 (`data/logCount.ts`). */
  readonly counts?: true;
}
