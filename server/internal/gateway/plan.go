package gateway

import (
	"context"
	"errors"
	"maps"
	"net/http"
	"strconv"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	promplan "github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/prom"
)

// plannedReq is a request planned and ready to send (plan #112 §3.4): the resolved tenant, the
// request context of the data call, the plan, and whether it was made without metric types.
type plannedReq struct {
	tc           core.TenantCtx
	rc           *core.RequestCtx
	planned      promplan.Planned
	typesWarning bool
}

// planFor runs steps 3–8 of the route order (plan #112 §4.4, ADR-0021 §7, T06-029): Prepare,
// the Classify refusal and the byte guard on the substituted text (both before any I/O), the
// step and the processing cap at that step (still before any I/O), tenant resolution, the metric types when the plan depends on them, Plan, and the guard
// on the planned text. ctx carries the route deadline. (nil, nil): the browser went away. A
// non-nil scoped gets the scope headers once the tenant is resolved (#304 §A.2), so every later
// response of the route, its errors included, carries them.
func (q *dataRoutes) planFor(ctx context.Context, scoped http.ResponseWriter, tenant string, in promplan.Inputs) (*plannedReq, *reqError) {
	prepared, pe := promplan.Prepare(in)
	if pe != nil {
		return nil, planError(pe)
	}
	class := prepared.Class()
	// v1 (T07 §0): nothing resolves to a virtual source, so a reserved selector is refused.
	if class.Source != promplan.SourcePulsusDB {
		return nil, q.failure(ctx, pulsusdb.ReservedError("query", class.Reserved[0]))
	}
	if v := pulsusdb.CheckReserved("query", prepared.Substituted()); v != nil {
		return nil, q.failure(ctx, v)
	}
	step := promplan.FloorStep(in.StepMs, class.FloorMs)
	// The processing cap with the macros at that step, still before any I/O.
	if pe := prepared.CheckCap(step); pe != nil {
		return nil, planError(pe)
	}
	tc, e := resolveTenant(ctx, q.d, tenant)
	if e == errCancelled {
		return nil, nil
	}
	if e != nil {
		return nil, e
	}
	if q.d.PulsusDB == nil || q.d.Types == nil {
		return nil, q.failure(ctx, &pulsusdb.Error{Kind: pulsusdb.KindConfig})
	}
	rc := dataRequestCtxFrom(ctx, tc)
	if scoped != nil {
		setScopeHeaders(scoped, rc)
	}
	types, warn := promplan.MetricTypes{}, false
	if prepared.NeedsTypes() {
		t, err := q.d.Types.Types(ctx, rc)
		switch {
		case errors.Is(err, context.Canceled) && ctx.Err() != nil:
			return nil, nil
		case err != nil:
			// The plan degrades: only names ending in _total are rated (ADR-0021 consequences).
			warn = true
		default:
			types = t
		}
	}
	planned, pe := prepared.Plan(step, types)
	if pe != nil {
		return nil, planError(pe)
	}
	// The authoritative guard: the planned text is what is sent (rewrites add no reserved name).
	if v := pulsusdb.CheckReserved("query", planned.Query); v != nil {
		f := q.failure(ctx, v)
		f.body.Planned = promErrorPlanned(planned.Wire())
		return nil, f
	}
	return &plannedReq{tc: tc, rc: rc, planned: planned, typesWarning: warn}, nil
}

// planError is the response of a planning refusal: 400 or 413, code invalid, the refusal's
// fields; the full plan only on the final-size 413; hint {reason: processing_cap} and no plan
// on the processing cap.
func planError(e *promplan.PlanError) *reqError {
	fields := make([]api.FieldError, 0, len(e.Fields))
	for _, f := range e.Fields {
		fields = append(fields, api.FieldError{Pointer: f.Pointer, MessageKey: f.MessageKey})
	}
	body := api.ErrorBody{Code: api.Invalid, Message: e.Message, Fields: &fields}
	switch e.Kind {
	case promplan.ErrSentTooLarge:
		if e.Planned != nil {
			body.Planned = promErrorPlanned(e.Planned.Wire())
		}
	case promplan.ErrProcessingCap:
		body.Hint = hint("reason", "processing_cap")
	}
	return &reqError{status: e.Status(), body: body}
}

// toAPIPlanned is the OpenAPI PlannedQuery of a plan.
func toAPIPlanned(w promplan.PlannedWire) *api.PlannedQuery {
	p := &api.PlannedQuery{Query: w.Query, Expanded: w.Expanded, Bytes: w.Bytes, ValueType: api.PlannedQueryValueType(w.ValueType),
		RateCandidate: w.RateCandidate, RateApplied: w.RateApplied, Histogram: w.Histogram}
	if w.Partition {
		v := true
		p.Partition = &v
	}
	if w.StepMs != 0 {
		v := w.StepMs
		p.StepMs = &v
	}
	if w.RateWindowMs != 0 {
		v := w.RateWindowMs
		p.RateWindowMs = &v
	}
	if r := w.Rank; r != nil {
		p.Rank = toAPIRank(*r)
	}
	if t := w.Top; t != nil {
		p.Top = &api.PlannedTop{K: t.K, By: api.PlannedTopBy(t.By), Series: t.Series}
		if t.Partial {
			v := true
			p.Top.Partial = &v
		}
		if t.AsOf != 0 {
			v := t.AsOf
			p.Top.AsOf = &v
		}
		if t.Chosen != 0 {
			v := t.Chosen
			p.Top.Chosen = &v
		}
		if t.Rest != "" {
			v := api.PlannedTopRest(t.Rest)
			p.Top.Rest = &v
		}
	}
	return p
}

// toAPIRank is the OpenAPI PlannedRank of a plan's rank: the members RankWire writes.
func toAPIRank(r promplan.RankWire) *api.PlannedRank {
	out := &api.PlannedRank{Applied: r.Applied, By: api.PlannedRankBy(r.By)}
	if r.Op != "" {
		op, k := api.PlannedRankOp(r.Op), r.K
		out.Op, out.K = &op, &k
	}
	if r.Grouped {
		g := true
		out.Grouped = &g
	}
	if r.Reason != "" {
		reason := api.PlannedRankReason(r.Reason)
		out.Reason = &reason
	}
	if r.Series != 0 {
		n := r.Series
		out.Series = &n
	}
	return out
}

// appendPlanned appends the planned member's object, members in PlannedWire order.
func appendPlanned(b []byte, w promplan.PlannedWire) []byte {
	b = append(b, `{"query":`...)
	b = appendString(b, w.Query)
	b = append(b, `,"expanded":`...)
	b = appendString(b, w.Expanded)
	b = append(b, `,"bytes":`...)
	b = strconv.AppendInt(b, int64(w.Bytes), 10)
	b = append(b, `,"value_type":`...)
	b = appendString(b, w.ValueType)
	b = append(b, `,"rate_candidate":`...)
	b = strconv.AppendBool(b, w.RateCandidate)
	b = append(b, `,"rate_applied":`...)
	b = strconv.AppendBool(b, w.RateApplied)
	b = append(b, `,"histogram":`...)
	b = strconv.AppendBool(b, w.Histogram)
	// Only true is written (#175): an older client reads no `partition`, a false one is absent.
	if w.Partition {
		b = append(b, `,"partition":true`...)
	}
	if w.StepMs != 0 {
		b = append(b, `,"step_ms":`...)
		b = strconv.AppendInt(b, w.StepMs, 10)
	}
	if w.RateWindowMs != 0 {
		b = append(b, `,"rate_window_ms":`...)
		b = strconv.AppendInt(b, w.RateWindowMs, 10)
	}
	if r := w.Rank; r != nil {
		b = appendRank(append(b, `,"rank":`...), *r)
	}
	if t := w.Top; t != nil {
		b = append(b, `,"top":{"k":`...)
		b = strconv.AppendInt(b, int64(t.K), 10)
		b = append(b, `,"by":`...)
		b = appendString(b, t.By)
		b = append(b, `,"series":`...)
		b = strconv.AppendInt(b, int64(t.Series), 10)
		if t.Partial {
			b = append(b, `,"partial":true`...)
		}
		if t.AsOf != 0 {
			b = append(b, `,"as_of":`...)
			b = strconv.AppendInt(b, t.AsOf, 10)
		}
		if t.Chosen != 0 {
			b = append(b, `,"chosen":`...)
			b = strconv.AppendInt(b, int64(t.Chosen), 10)
		}
		if t.Rest != "" {
			b = append(b, `,"rest":`...)
			b = appendString(b, t.Rest)
		}
		b = append(b, '}')
	}
	return append(b, '}')
}

// appendRank appends a plan's rank object (T07-032), members in RankWire order, the empty ones
// left out.
func appendRank(b []byte, r promplan.RankWire) []byte {
	b = append(b, `{"applied":`...)
	b = strconv.AppendBool(b, r.Applied)
	if r.Op != "" {
		b = append(b, `,"op":`...)
		b = appendString(b, r.Op)
		b = append(b, `,"k":`...)
		b = strconv.AppendInt(b, int64(r.K), 10)
	}
	if r.Grouped {
		b = append(b, `,"grouped":true`...)
	}
	b = append(b, `,"by":`...)
	b = appendString(b, r.By)
	if r.Reason != "" {
		b = append(b, `,"reason":`...)
		b = appendString(b, r.Reason)
	}
	if r.Series != 0 {
		b = append(b, `,"series":`...)
		b = strconv.AppendInt(b, int64(r.Series), 10)
	}
	return append(b, '}')
}

// failurePlanned is the response of an error after planning (plan #112 §4.6): PulsusDB's
// position is mapped from the sent text to the raw text (mapPosition), then the unchanged mapping
// of failure, with the plan.
func (q *dataRoutes) failurePlanned(ctx context.Context, err error, p promplan.Planned) *reqError {
	f := q.failure(ctx, mapPosition(err, p))
	if f != errCancelled {
		f.body.Planned = promErrorPlanned(p.Wire())
		// The next request needn't find out again that the source doesn't give all series (T07-043).
		if t := p.Top; t != nil && t.Partial {
			h := map[string]any{}
			if f.body.Hint != nil {
				h = maps.Clone(*f.body.Hint)
			}
			h["many"] = map[string]any{"series": t.Series}
			f.body.Hint = &h
		}
	}
	return f
}

// mapPosition maps PulsusDB's position from the sent text to the raw text (none inside a
// rewrite); an error without a position is returned as it is. The JSON envelope and the DSF
// error/1 row both report the mapped offset (plan #68 D1 §3.2 step 5).
func mapPosition(err error, p promplan.Planned) error {
	var pe *pulsusdb.Error
	if !errors.As(err, &pe) || pe.Position == nil {
		return err
	}
	mapped := *pe
	mapped.Position = nil
	if raw, ok := p.ToSource(pe.Position.Offset); ok {
		mapped.Position = &pulsusdb.Position{Offset: raw}
	}
	return &mapped
}

// failPlanned writes failurePlanned's response; a cancel by the browser writes nothing.
func (q *dataRoutes) failPlanned(w http.ResponseWriter, r *http.Request, err error, p promplan.Planned) {
	if errors.Is(err, context.Canceled) && r.Context().Err() != nil {
		return
	}
	writeReqError(w, q.failurePlanned(r.Context(), err, p))
}

// withTypesWarning puts WarnTypesUnavailable first in the warnings of a plan made without types.
func withTypesWarning(c pulsusdb.Completeness, warn bool) pulsusdb.Completeness {
	if warn {
		c.Warnings = append([]string{promplan.WarnTypesUnavailable}, c.Warnings...)
	}
	return c
}
