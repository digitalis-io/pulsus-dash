package eval

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alertcore"
	rulespec "github.com/digitalis-io/pulsus-dash/server/internal/alerting/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/keyhash"
)

// QuerySource answers a rule's queries for one tick (#570 is the PulsusDB source; tests use
// evaltest.FakeSource).
type QuerySource interface {
	// Eval runs the rule's queries as instant queries at `at`, the scheduled tick. An error is a
	// rule-level query error; an empty Series is no series. Contract: Eval MUST return promptly
	// once ctx is cancelled; the evaluator still survives one that does not (abandoned calls).
	Eval(ctx context.Context, r *Rule, at time.Time) (Answer, error)
}

// Answer is one tick's result of a rule's queries: one value per series.
type Answer struct {
	Series []Series
	// Counts: the query counts log lines, and a series without a sample is certainly 0 (alertcore.CoreRule).
	Counts bool
	// PastOnly are, for a change condition, the series that had a value at t − over and have none now, with Past alone.
	PastOnly []Series
}

// Series is one series of an answer: its labels, its value and, for a change condition, its value
// at t − over (nil when unknown).
type Series struct {
	Labels []keyhash.Label
	Value  float64
	Past   *float64
}

// ErrQueryDeadline is the rule-level error of a query that did not answer within its deadline.
var ErrQueryDeadline = errors.New("eval: query deadline")

// Rule is a compiled rule of the cache. It is immutable once in a snapshot: a refresh builds a new
// value whenever its version, metadata or binding changes.
type Rule struct {
	Org       core.OrgID
	ID        uuid.UUID
	UID       string
	Version   int64
	Paused    bool
	OwnerSA   uuid.UUID
	OwnerTeam *uuid.UUID
	Spec      rulespec.Rule // Links always nil (T16-030)
	Core      alertcore.CoreRule
	Interval  time.Duration
	Offset    time.Duration      // xxh3(ID) mod Interval, whole ms (ADR-0073 §6)
	Binding   uuid.UUID          // spec.tenant's binding, else the organisation's first by slug
	Tenant    core.TenantBinding // the row of Binding this refresh read (Binding == Tenant.ID): the source queries through it (#570)
	Notify    bool               // spec.notify, default true
	// Heartbeat marks the organisation's synthetic heartbeat rule (#645 §4.1): no row, no spec, no
	// query; its tick commits the organisation's heartbeat event.
	Heartbeat bool
}
