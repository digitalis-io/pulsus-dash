package core

import "context"

// The incident history a backtest matches its firings to (#578 §3.4, T16 §4.5 step 3). The
// incidents are the grouper's (#678, T16 §4.6): production reads them through incidents.Source.

// IncidentQuery asks for the incidents of Entities (entity_id values) overlapping [FromMs, ToMs],
// at most Limit (1000 for a backtest).
type IncidentQuery struct {
	Entities     []string
	FromMs, ToMs int64
	Limit        int
}

// Incident is one past incident: its id, its start, its end (nil while it is open) and its
// entities.
type Incident struct {
	ID       string
	StartMs  int64
	EndMs    *int64
	Entities []string
}

// IncidentHistory is a query's answer: Available false when the organisation's history may be
// incomplete over the window (the grouper is failed, or its gap reaches into the window, #678
// §4.4) or there is no incident source; otherwise the incidents overlapping the window with at least one entity of the
// query, Truncated when Limit cut them.
type IncidentHistory struct {
	Available, Truncated bool
	Items                []Incident
}

// IncidentSource reads past incidents. It is tenant-scoped: an implementation reads under
// rc.Org's row-level security only. An error fails the read (503).
type IncidentSource interface {
	History(ctx context.Context, rc *RequestCtx, q IncidentQuery) (IncidentHistory, error)
}
