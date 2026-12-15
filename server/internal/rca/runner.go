package rca

import (
	"context"
	"errors"
	"log/slog"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/incidents"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/leader"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// Writer is a fenced writer of one term (leader.Writer).
type Writer = incidents.Writer

// GraphFunc is an organisation's entity graph.
type GraphFunc func(ctx context.Context, org core.OrgID) (incidents.Graph, error)

// Options are the runner's dependencies.
type Options struct {
	DB         *store.Db
	Graph      GraphFunc
	Workers    int
	Queue      int
	Sweep      time.Duration
	Page       int
	Logger     *slog.Logger
	Registerer prometheus.Registerer
	TestNow    func() time.Time
	TestHook   func(stage string)
}

// Outcome is how one run ended.
type Outcome string

// The outcomes.
const (
	Written     Outcome = "written"
	Cleared     Outcome = "cleared"
	NoCandidate Outcome = "no_candidate"
	Unchanged   Outcome = "unchanged"
	Stale       Outcome = "stale"
	NotOpen     Outcome = "not_open"
	Timeout     Outcome = "timeout"
	Fenced      Outcome = "fenced"
	Ambiguous   Outcome = "ambiguous"
	Error       Outcome = "error"
)

// key is a job's key.
type key struct {
	org core.OrgID
	id  uuid.UUID
}

// Runner runs stage 1.
type Runner struct {
	o       Options
	dropped prometheus.Counter
}

// New returns a runner.
func New(o Options) (*Runner, error) {
	if o.DB == nil {
		return nil, errors.New("rca: the runner needs a database")
	}
	return &Runner{o: o, dropped: prometheus.NewCounter(prometheus.CounterOpts{Name: "dash_rca_stage1_dropped_total"})}, nil
}

// Run runs the workers.
func (r *Runner) Run(ctx context.Context) { <-ctx.Done() }

// Enqueue queues a job per incident.
func (r *Runner) Enqueue(w Writer, org core.OrgID, ids []uuid.UUID) {}

// Work is the sweep step.
func (r *Runner) Work(ctx context.Context, w *leader.Writer) error { return nil }

// EndTerm ends the term.
func (r *Runner) EndTerm() {}

// Analyse reads and ranks an incident's inputs.
func (r *Runner) Analyse(ctx context.Context, org core.OrgID, id uuid.UUID) (Inputs, []Candidate, bool, error) {
	return Inputs{}, nil, false, nil
}

// RunOne runs stage 1 for one incident.
func (r *Runner) RunOne(ctx context.Context, w Writer, org core.OrgID, id uuid.UUID) (Outcome, error) {
	return Error, nil
}

// Drain runs the queued jobs inline.
func (r *Runner) Drain(ctx context.Context) error { return nil }

// sweep is the sweep step with any writer (tests).
func (r *Runner) sweep(ctx context.Context, w Writer) error { return nil }

// queued is the queue in order (tests).
func (r *Runner) queued() []key { return nil }
