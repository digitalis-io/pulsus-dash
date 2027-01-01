// Package alertcore is the alert instance state machine of T16 §4.4 (T16-001 to T16-005): one
// pure function, Step, from an instance's previous state, one tick's input and the rule's
// evaluation settings to the next state and the transition records to persist.
//
// The package does no I/O, reads no clock, starts no goroutine and has no package state: time
// enters only as TickInput.T. The live evaluator and the backtest service share it, and the TS
// twin (client/src/alerts/core/) implements the same rules. Both run the committed transition
// corpus wire/fixtures/alert-core/ and must produce identical transitions.
package alertcore

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
)

// State is an instance's lifecycle state, by its Table 3.2 API name (product 07).
type State string

// The lifecycle states. Acked, silenced, maintenance, flapping and stale are flags, not states.
const (
	Normal   State = "normal"
	Pending  State = "pending"
	Firing   State = "firing"
	Resolved State = "resolved"
	NoData   State = "nodata"
	Error    State = "error"
	Paused   State = "paused"
)

// Flags are the core's instance flags. Not acked: the API owns the ack columns (T16-007).
type Flags uint8

// The core flags, in their fixed JSON order.
const (
	FlagFlapping Flags = 1 << iota
	FlagMaintenance
	FlagSilenced
	FlagStale
)

// flagNames are the JSON names of the flags, in bit order.
var flagNames = [...]string{"flapping", "maintenance", "silenced", "stale"}

// MarshalJSON writes the flags as an array of names in the fixed order flapping, maintenance,
// silenced, stale; [] when none is set.
func (f Flags) MarshalJSON() ([]byte, error) {
	names := make([]string, 0, len(flagNames))
	for i, n := range flagNames {
		if f&(1<<i) != 0 {
			names = append(names, n)
		}
	}
	return json.Marshal(names)
}

// errFlags is the error of a flags array with an unknown or repeated name.
var errFlags = errors.New("alertcore: invalid flags")

// UnmarshalJSON reads an array of flag names in any order; an unknown or repeated name is an
// error.
func (f *Flags) UnmarshalJSON(b []byte) error {
	if bytes.Equal(bytes.TrimSpace(b), []byte("null")) {
		return fmt.Errorf("%w: null", errFlags)
	}
	var names []string
	if err := json.Unmarshal(b, &names); err != nil {
		return fmt.Errorf("%w: %w", errFlags, err)
	}
	var out Flags
	for _, n := range names {
		bit, ok := flagBit(n)
		if !ok {
			return fmt.Errorf("%w: unknown flag %q", errFlags, n)
		}
		if out&bit != 0 {
			return fmt.Errorf("%w: repeated flag %q", errFlags, n)
		}
		out |= bit
	}
	*f = out
	return nil
}

func flagBit(name string) (Flags, bool) {
	for i, n := range flagNames {
		if n == name {
			return 1 << i, true
		}
	}
	return 0, false
}

// Policy is a rule's Error policy (T16-003).
type Policy string

// The Error policies. An absent policy in the spec is PolicyAlert.
const (
	PolicyAlert    Policy = "alert"
	PolicyIgnore   Policy = "ignore"
	PolicyKeepLast Policy = "keepLast"
	PolicyOK       Policy = "ok"
)

// Severity is a rule's severity, SEV1 (highest) to SEV4.
type Severity string

// The severities.
const (
	SEV1 Severity = "SEV1"
	SEV2 Severity = "SEV2"
	SEV3 Severity = "SEV3"
	SEV4 Severity = "SEV4"
)

// Health is the client's HealthState of an instance or a severity (T16-005).
type Health string

// The health states.
const (
	HealthOK       Health = "ok"
	HealthWatch    Health = "watch"
	HealthDegraded Health = "degraded"
	HealthFailing  Health = "failing"
	HealthUnknown  Health = "unknown"
)

// DataStatus is the last tick's data, set from every result whatever the rule says (T16-003):
// value → ok; noSeries → noData (for kind absence ok: absence is its condition); error → error;
// paused → ok. It is independent of the lifecycle State; "" reads as ok. What the records say of it is told (step.go).
type DataStatus string

// The data statuses.
const (
	DataOK     DataStatus = "ok"
	DataNoData DataStatus = "noData"
	DataError  DataStatus = "error"
)

// ResultKind is what one tick's evaluation returned for an instance.
type ResultKind string

// The result kinds. Step reads any other kind as ResultError.
const (
	ResultValue    ResultKind = "value"
	ResultNoSeries ResultKind = "noSeries"
	ResultError    ResultKind = "error"
	ResultPaused   ResultKind = "paused"
)

// Result is one tick's evaluation of an instance.
type Result struct {
	Kind  ResultKind `json:"kind"`
	Value float64    `json:"value"`          // NaN and ±Inf allowed
	Past  *float64   `json:"past,omitempty"` // change condition: v(t − over); nil = unknown. Of noSeries, too, when it is known
}

// TickInput is one scheduled tick of an instance.
type TickInput struct {
	T           int64 // scheduled tick time, unix ms (T16-037)
	Result      Result
	Silenced    bool // a matching silence is active at T
	Maintenance bool // a matching maintenance window is active at T
}

// InstanceState is an instance's persisted state. All times are unix ms; 0 is unset.
type InstanceState struct {
	State           State `json:"state"`
	Since           int64 `json:"since"` // time of the last state change
	LastEval        int64 `json:"lastEval"`
	ActiveAt        int64 `json:"activeAt"`
	FiredAt         int64 `json:"firedAt"`
	ResolvedAt      int64 `json:"resolvedAt"`
	KeepFiringSince int64 `json:"keepFiringSince"`
	AbsentSince     int64 `json:"absentSince"` // absence kind: first tick of the current no-series run
	NoDataSince     int64 `json:"noDataSince"` // any other kind: first tick of the current run without data
	Missed          int   `json:"missed"`      // the ticks of that run, saturates at 3
	Errors          int   `json:"errors"`      // consecutive failed evaluations, saturates at 2
	// Unseen is Firing for an alert that fired, and NoData for one of missing data, until a value says that it is over; whatever State is.
	Unseen State `json:"unseen"`
	// OpenSince is ActiveAt of the alert that fired and then went into Error, NoData or a pause; 0: none did. Held is the state,
	// Firing, NoData or Error, that a pause holds.
	OpenSince int64 `json:"openSince"`
	Held      State `json:"held"`
	// ToldOpen is the state that was told before the pause that was told last, until something else is.
	ToldOpen       State      `json:"toldOpen"`
	Flags          Flags      `json:"flags"`
	Data           DataStatus `json:"data"`           // "" reads as ok
	Flaps          []int64    `json:"flaps"`          // newest ≤ 16 counted state-change times, ascending
	Notified       State      `json:"notified"`       // state of the last outbox event (damping)
	NotifiedFlags  Flags      `json:"notifiedFlags"`  // flags of the last outbox event (damping)
	NotifiedData   DataStatus `json:"notifiedData"`   // data status of the last outbox event (damping)
	NotifiedUnseen State      `json:"notifiedUnseen"` // ToldUnseen of the last outbox event
}

// Transition is one record to persist. History writes an alert_transitions row and Outbox an
// alert_events row, whose ADR-0073 §4 idempotency key is built from the rule, the label set,
// From, To and T.
type Transition struct {
	T        int64
	From, To State      // equal for a flag-only or data-only change
	Flags    Flags      // flags after the tick
	Data     DataStatus // data status after the tick: noData only in state NoData
	History  bool       // write an alert_transitions row
	Outbox   bool       // write an alert_events row
	// Unseen, on a record to Normal, Pending or Resolved: the alert that was open in this state (Firing or NoData), here or before, is over
	// for the evaluator, but nobody saw it fine. So nobody may be told that it is.
	Unseen State
}

// Kind is the rule kinds the core evaluates.
type Kind string

// The supported rule kinds.
const (
	KindThreshold Kind = "threshold"
	KindAbsence   Kind = "absence"
	KindSloBurn   Kind = "sloBurn"
)

// CondType is a condition type (product 07 Table 4.3).
type CondType string

// The supported condition types.
const (
	CondThreshold CondType = "threshold"
	CondRange     CondType = "range"
	CondChange    CondType = "change"
	CondNoData    CondType = "noData"
	CondSloBurn   CondType = "sloBurn"
)

// The condition operators.
const (
	OpAbove    = "above"
	OpBelow    = "below"
	OpInside   = "inside"
	OpOutside  = "outside"
	OpIncrease = "increase"
	OpDecrease = "decrease"
)

// Condition is a rule's condition, reduced to what decides it.
type Condition struct {
	Type                 CondType
	Op                   string // above|below (threshold), inside|outside (range), increase|decrease (change); "" for noData
	Value, Low, High, By float64
	Percent              bool  // change byMode "percent"
	OverMs               int64 // change window or noData duration
	BudgetQ              int64 // sloBurn: 100 000 000 − round(objective × 10⁶), the budget in 10⁻⁸ units
	Windows              []BurnWindow
}

// BurnWindow is one window pair of an SLO burn condition in ticks of the rule's interval, and
// its factor in thousandths.
type BurnWindow struct {
	LongTicks, ShortTicks int64
	FactorQ               int64
}

// CoreRule is what of a rule changes a transition. IntervalMs is not read by Step: the caller
// owns the tick grid.
type CoreRule struct {
	Kind                            Kind
	Cond                            Condition
	IntervalMs, ForMs, KeepFiringMs int64
	Severity                        Severity
	NoDataAlert                     bool // missing data is an alert of its own, NoData
	Error                           Policy
	Damping                         bool
	// Counts: the query counts log lines, and a series without a sample is certainly 0 (T16-003). The caller knows it from the query, FromSpec doesn't.
	Counts bool
}
