// Package pdbsource is the alert evaluator's production QuerySource (#570, ADR-0073 §3): per tick
// it plans a rule's condition ref with the panels' planners (prom, logs) and runs it as an
// instant query at the tick, through the PulsusDB client's alerting lane (T16-010), under the
// rule's organisation, tenant binding and owner scope (T16-023). A change condition also queries
// t − over. It reads only: no PulsusDB write path is ever called (ALR-087, T16-008). Nothing here
// logs a query text or an upstream message.
package pdbsource

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strconv"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"

	"github.com/digitalis-io/pulsus-dash/server/internal/alertcore"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/keyhash"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	logplan "github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/logs"
	promplan "github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/prom"
)

// failLogEvery bounds alerting_query_failed to one record per rule in this window.
const failLogEvery = 5 * time.Minute

// Options configure a Source.
type Options struct {
	// PulsusDB is the process's client (the gateway's): one lane set per process.
	PulsusDB *pulsusdb.Client
	// Types are the metric types of the PromQL planner; nil is the source's own per-binding cache
	// over the metadata route, read in the alerting lane.
	Types promplan.TypesSource
	// Scope is the data scope of a rule owner's queries; nil is the full tenant (D12, until T10).
	Scope func(owner uuid.UUID) core.DataScope
	// Logger receives alerting_rule_plan_refused, alerting_query_failed and
	// alerting_query_recovered; nil discards them.
	Logger *slog.Logger
	// BurnBudgetBytes bounds the SLO burn buffers; BurnMaxSeries is S. Registerer takes the burn
	// metrics (#684 §3.3).
	BurnBudgetBytes int64
	BurnMaxSeries   int
	Registerer      prometheus.Registerer
	// Health receives every call's outcome (#593): headers at receipt, no response at the call's
	// end. nil records nothing.
	Health *Health
}

// Source answers rule ticks from PulsusDB. It is safe for concurrent use.
type Source struct {
	o   Options
	log *slog.Logger

	mu      sync.Mutex
	refused map[uuid.UUID]int64     // rule → the version whose refusal was logged
	failing map[uuid.UUID]time.Time // rule → its last alerting_query_failed record

	burn burnState
}

// New returns a source over o.PulsusDB.
func New(o Options) *Source {
	if o.Logger == nil {
		o.Logger = slog.New(slog.DiscardHandler)
	}
	if o.Scope == nil {
		o.Scope = func(uuid.UUID) core.DataScope { return core.FullTenantScope() }
	}
	if o.Types == nil {
		o.Types = promplan.NewTypesCache(promplan.MetadataFetch(o.PulsusDB), promplan.CacheOptions{Logger: o.Logger})
	}
	s := &Source{o: o, log: o.Logger, refused: map[uuid.UUID]int64{}, failing: map[uuid.UUID]time.Time{}}
	s.burn.init(o, o.Logger)
	return s
}

// Planned is a rule's planned condition query: its ref, its language (promql or logql), the text
// sent and the step it was planned at; the substituted text before any rate rewrite, whether the
// rewrite applied (PromQL) and the sent text's length in bytes, which the rule preview answers
// (#528 §3.6).
type Planned struct {
	Ref, Lang, Query string
	StepMs           int64
	Expanded         string
	RateApplied      bool
	Bytes            int
}

// PlanError is a rule whose query cannot be planned: the first refusal's message key (a planner
// key, queries.expression.*, rule.rate.invalid, rule.binding.org, query.reserved) and message. It
// is a rule-level error every tick.
type PlanError struct{ Ref, Key, Message string }

func (e *PlanError) Error() string {
	return "pdbsource: the plan of ref " + e.Ref + " was refused: " + e.Key
}

// QueryError is a query of a tick that failed: its ref, the time it queried (the tick, or t − over)
// and the cause, a *pulsusdb.Error, a context error or one of the sentinels below.
type QueryError struct {
	Ref string
	At  time.Time
	Err error
}

func (e *QueryError) Error() string {
	return "pdbsource: the query of ref " + e.Ref + " at " + e.At.UTC().Format(time.RFC3339Nano) + " failed: " + kindOf(e.Err)
}

// Unwrap is the cause.
func (e *QueryError) Unwrap() error { return e.Err }

// The result refusals (§4.3): each fails the tick rather than give a wrong answer.
var (
	// ErrResultType: the query answered a matrix, a string or log streams, not an instant value.
	ErrResultType = errors.New("pdbsource: the query did not answer an instant vector or a scalar")
	// ErrTruncated: the answer was cut, so missing instances would read as gone.
	ErrTruncated = errors.New("pdbsource: the answer was truncated")
	// ErrDuplicateSeries: two series of the answer have the same label set.
	ErrDuplicateSeries = errors.New("pdbsource: two series have the same labels")
	// ErrTypesUnavailable: the plan needs metric types and they could not be read; it is never
	// planned without them.
	ErrTypesUnavailable = errors.New("pdbsource: metric types unavailable")
	// ErrHistogramUnsupported (query.histogramUnsupported): native-histogram samples were skipped.
	ErrHistogramUnsupported = errors.New("pdbsource: native histogram samples are not supported (query.histogramUnsupported)")
)

// requestCtx is the request context of a rule's queries: its organisation, the server as actor and
// principal (#60), its tenant binding, its owner's scope, the alerting priority and the request
// id alert/<uid>/<what>. A binding of another organisation is refused.
func (s *Source) requestCtx(r *eval.Rule, what string) (*core.RequestCtx, error) {
	if r.Tenant.OrgID != r.Org {
		return nil, &PlanError{Ref: condRef(r), Key: "rule.binding.org", Message: "the rule's tenant binding belongs to another organisation"}
	}
	return &core.RequestCtx{Org: r.Org, Actor: core.SystemActor(), Tenant: core.TenantCtx{Org: r.Org, Binding: r.Tenant},
		Principal: core.SystemPrincipal, Scope: s.o.Scope(r.OwnerSA), Priority: core.PriorityAlerting,
		RequestID: "alert/" + r.UID + "/" + what}, nil
}

// Plan plans the rule's condition ref (§4.1) as a tick does, in the alerting class. It sends
// nothing but, when the PromQL plan depends on them, the metric types read.
func (s *Source) Plan(ctx context.Context, r *eval.Rule) (Planned, error) {
	rc, err := s.requestCtx(r, "plan")
	if err != nil {
		return Planned{}, err
	}
	return s.PlanWith(ctx, r, rc)
}

// PlanWith is the one planner of a rule's condition ref (§4.1, #528 §3.6 step 5): the tick's
// plan (expansion, rate, the RegexVars fan-out, filters, step = planStepMs ?? interval) with
// the caller's request context, so the metric types read runs in rc's class and binding. The
// evaluator calls it through Plan and Eval with its alerting rc; the rule preview route with an
// interactive one. A refusal is a *PlanError.
func (s *Source) PlanWith(ctx context.Context, r *eval.Rule, rc *core.RequestCtx) (Planned, error) {
	return s.plan(ctx, r, rc)
}

// Eval implements eval.QuerySource (§4.2): the plan, then the instant query at `at` and, for a
// change condition, at at − over, concurrently; both honour ctx, so Eval returns promptly once it
// ends (context.Canceled, or KindTimeout at the deadline). Every call of the tick (the queries,
// the burn reads, the metric types) reports its headers to Options.Health at receipt (#593).
func (s *Source) Eval(ctx context.Context, r *eval.Rule, at time.Time) (eval.Answer, error) {
	if s.o.Health != nil {
		ctx = pulsusdb.WithOnHeaders(ctx, s.o.Health.Reached)
	}
	a, err := s.eval(ctx, r, at)
	s.record(ctx, r, err)
	return a, err
}

func (s *Source) eval(ctx context.Context, r *eval.Rule, at time.Time) (eval.Answer, error) {
	burn := r.Core.Cond.Type == alertcore.CondSloBurn
	rc, err := s.requestCtx(r, strconv.FormatInt(at.UnixMilli(), 10))
	if err != nil {
		if burn {
			// Nothing read under another request context answers this one (T16-023).
			s.dropBurn(r.ID)
		}
		return eval.Answer{}, err
	}
	p, err := s.PlanWith(ctx, r, rc)
	if err != nil {
		var pe *PlanError
		if errors.As(err, &pe) {
			return eval.Answer{}, err
		}
		// The metric types read failed: a query error of the tick, not a refusal.
		return eval.Answer{}, &QueryError{Ref: condRef(r), At: at, Err: err}
	}
	if burn {
		// An SLO burn rule reads its ratio as a range and scores it in the core (#684 §4.2).
		series, err := s.evalBurn(ctx, rc, r, p, at)
		var pe *PlanError
		switch {
		case errors.As(err, &pe):
			return eval.Answer{}, err
		case err != nil:
			return eval.Answer{}, &QueryError{Ref: p.Ref, At: at, Err: err}
		}
		return eval.Answer{Series: series}, nil
	}
	type result struct {
		series []eval.Series
		err    error
	}
	var pastCh chan result
	pastAt := at
	if c := r.Core.Cond; c.Type == alertcore.CondChange && c.OverMs > 0 {
		pastAt = at.Add(-time.Duration(c.OverMs) * time.Millisecond)
		// One goroutine per change tick, ended by the query's own return (it honours ctx).
		pastCh = make(chan result, 1)
		go func() {
			ss, err := s.query(ctx, rc, p, pastAt)
			pastCh <- result{ss, err}
		}()
	}
	main, mainErr := s.query(ctx, rc, p, at)
	var past result
	if pastCh != nil {
		past = <-pastCh
	}
	switch {
	case mainErr != nil:
		return eval.Answer{}, &QueryError{Ref: p.Ref, At: at, Err: mainErr}
	case past.err != nil:
		return eval.Answer{}, &QueryError{Ref: p.Ref, At: pastAt, Err: past.err}
	}
	a := eval.Answer{Counts: p.Lang == langLogQL && logplan.ZeroWithoutLines(p.Query)}
	if len(past.series) > 0 {
		values := make(map[uint64][]eval.Series, len(past.series))
		for _, ps := range past.series {
			k := keyhash.Labels(ps.Labels)
			values[k] = append(values[k], ps)
		}
		for i := range main {
			k := keyhash.Labels(main[i].Labels)
			for j, ps := range values[k] {
				if sameLabels(ps.Labels, main[i].Labels) {
					v := ps.Value
					main[i].Past = &v
					values[k] = slices.Delete(values[k], j, j+1)
					break
				}
			}
		}
		for _, ps := range past.series {
			if slices.ContainsFunc(values[keyhash.Labels(ps.Labels)], func(o eval.Series) bool { return sameLabels(o.Labels, ps.Labels) }) {
				v := ps.Value
				a.PastOnly = append(a.PastOnly, eval.Series{Labels: ps.Labels, Past: &v})
			}
		}
	}
	a.Series = main
	return a, nil
}

// query runs the plan as an instant query at `at` and maps its answer (§4.3).
func (s *Source) query(ctx context.Context, rc *core.RequestCtx, p Planned, at time.Time) ([]eval.Series, error) {
	if s.o.PulsusDB == nil {
		return nil, &pulsusdb.Error{Kind: pulsusdb.KindConfig}
	}
	var rs *pulsusdb.ResultStream
	var err error
	if p.Lang == langLogQL {
		rs, err = s.o.PulsusDB.LogQuery(ctx, rc, pulsusdb.LogInstantQuery{Query: p.Query, At: at})
	} else {
		rs, err = s.o.PulsusDB.Query(ctx, rc, pulsusdb.InstantQuery{Query: p.Query, At: at})
	}
	s.o.Health.Record(Classify(err))
	if err != nil {
		return nil, err
	}
	defer func() { _ = rs.Close() }()
	return mapResult(rs)
}

// record logs a tick's outcome: a plan refusal once per rule version; a query failure at most once
// per rule every 5 min, and the first answer after one. A cancel by the evaluator is not logged.
func (s *Source) record(ctx context.Context, r *eval.Rule, err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var pe *PlanError
	switch {
	case err == nil:
		// Only rules that are refused or failing keep an entry.
		delete(s.refused, r.ID)
		if _, ok := s.failing[r.ID]; ok {
			delete(s.failing, r.ID)
			s.log.InfoContext(ctx, "alerting_query_recovered", "rule", r.ID.String())
		}
	case errors.As(err, &pe):
		if v, ok := s.refused[r.ID]; !ok || v != r.Version {
			s.refused[r.ID] = r.Version
			s.log.WarnContext(ctx, "alerting_rule_plan_refused", "rule", r.ID.String(), "version", r.Version, "ref", pe.Ref, "key", pe.Key)
		}
	case errors.Is(err, context.Canceled):
	default:
		now := time.Now()
		if last, ok := s.failing[r.ID]; ok && now.Sub(last) < failLogEvery {
			return
		}
		s.failing[r.ID] = now
		status, qid := 0, ""
		var de *pulsusdb.Error
		if errors.As(err, &de) {
			status, qid = de.Status, de.QueryID
		}
		ref := condRef(r)
		var qe *QueryError
		if errors.As(err, &qe) {
			ref = qe.Ref
		}
		s.log.WarnContext(ctx, "alerting_query_failed", "rule", r.ID.String(), "ref", ref, "kind", kindOf(err),
			"status", status, "query_id_hash", pulsusdb.QueryIDHash(qid))
	}
}

// kindOf is the log's kind of a failure: the PulsusDB kind, or the sentinel's name; never a text.
func kindOf(err error) string {
	var de *pulsusdb.Error
	switch {
	case errors.As(err, &de):
		return de.Kind.String()
	case errors.Is(err, ErrResultType):
		return "result_type"
	case errors.Is(err, ErrTruncated):
		return "truncated"
	case errors.Is(err, ErrDuplicateSeries):
		return "duplicate_series"
	case errors.Is(err, ErrTypesUnavailable):
		return "types_unavailable"
	case errors.Is(err, ErrHistogramUnsupported):
		return "histogram_unsupported"
	case errors.Is(err, ErrBurnTooLarge):
		return "burn_too_large"
	case errors.Is(err, ErrBurnBudget):
		return "burn_budget"
	case errors.Is(err, context.Canceled):
		return "cancelled"
	case errors.Is(err, context.DeadlineExceeded):
		return "timeout"
	}
	return "internal"
}

// typesError is a failed metric types read: the caller's cancel or deadline as the client maps
// them, else ErrTypesUnavailable with its cause.
func typesError(ctx context.Context, err error) error {
	switch {
	case errors.Is(ctx.Err(), context.Canceled):
		return context.Canceled
	case ctx.Err() != nil:
		return &pulsusdb.Error{Kind: pulsusdb.KindTimeout, Message: "the query timed out"}
	}
	return fmt.Errorf("%w: %w", ErrTypesUnavailable, err)
}
