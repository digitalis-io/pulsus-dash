// Package pdbsource is the alert evaluator's production QuerySource (#570).
package pdbsource

import (
	"context"
	"errors"
	"log/slog"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	promplan "github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/prom"
)

// Options configure a Source.
type Options struct {
	PulsusDB *pulsusdb.Client
	Types    promplan.TypesSource
	Scope    func(owner uuid.UUID) core.DataScope
	Logger   *slog.Logger
}

// Source answers rule ticks from PulsusDB.
type Source struct{ o Options }

// New returns a source.
func New(o Options) *Source { return &Source{o: o} }

// Planned is a rule's planned condition query.
type Planned struct {
	Ref, Lang, Query string
	StepMs           int64
}

// PlanError is a refused plan.
type PlanError struct{ Ref, Key, Message string }

func (e *PlanError) Error() string { return "pdbsource: plan refused: " + e.Key }

// QueryError is a failed query.
type QueryError struct {
	Ref string
	At  time.Time
	Err error
}

func (e *QueryError) Error() string { return "pdbsource: query failed" }

// Unwrap is the cause.
func (e *QueryError) Unwrap() error { return e.Err }

// The result errors.
var (
	ErrResultType           = errors.New("pdbsource: result type")
	ErrTruncated            = errors.New("pdbsource: truncated")
	ErrDuplicateSeries      = errors.New("pdbsource: duplicate series")
	ErrTypesUnavailable     = errors.New("pdbsource: types unavailable")
	ErrHistogramUnsupported = errors.New("pdbsource: query.histogramUnsupported")
)

var errStub = errors.New("pdbsource: not implemented")

// Eval implements eval.QuerySource.
func (s *Source) Eval(ctx context.Context, r *eval.Rule, at time.Time) (eval.Answer, error) {
	return eval.Answer{}, errStub
}

// Plan plans the rule's condition ref.
func (s *Source) Plan(ctx context.Context, r *eval.Rule) (Planned, error) {
	return Planned{}, errStub
}
