package gateway

import (
	"context"
	"errors"
	"net/http"
	"strconv"

	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	traceplan "github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/traces"
)

// tracePlanFor plans a TraceQL query (ADR-0021 §7, T06-029): Prepare; the byte guard on the
// substituted text; Plan at the step; and the byte guard on the planned text. It is pure and runs
// before any I/O, tenant resolution included; ctx is only for failure's request-id log.
func (q *dataRoutes) tracePlanFor(ctx context.Context, in traceplan.Inputs) (traceplan.Planned, *reqError) {
	prepared, pe := traceplan.Prepare(in)
	if pe != nil {
		return traceplan.Planned{}, tracePlanError(pe)
	}
	// v1 (T07 §0): nothing resolves to a virtual source, so a reserved name is refused.
	if v := pulsusdb.CheckReserved("query", prepared.Substituted()); v != nil {
		return traceplan.Planned{}, q.failure(ctx, v)
	}
	planned, pe := prepared.Plan(in.StepMs)
	if pe != nil {
		return traceplan.Planned{}, tracePlanError(pe)
	}
	// A macro at the step or a filter can change the text: the guard again on the text sent.
	if v := pulsusdb.CheckReserved("query", planned.Query); v != nil {
		return traceplan.Planned{}, withTracePlanned(q.failure(ctx, v), planned)
	}
	return planned, nil
}

// tracePlanError is the response of a TraceQL planning refusal, as logPlanError's: 400 or 413,
// code invalid, the refusal's fields; the plan only on the final-size 413; hint {reason:
// processing_cap} and no plan on the processing cap.
func tracePlanError(e *traceplan.PlanError) *reqError {
	fields := make([]api.FieldError, 0, len(e.Fields))
	for _, f := range e.Fields {
		fields = append(fields, api.FieldError{Pointer: f.Pointer, MessageKey: f.MessageKey})
	}
	body := api.ErrorBody{Code: api.Invalid, Message: e.Message, Fields: &fields}
	switch e.Kind {
	case traceplan.ErrSentTooLarge:
		if e.Planned != nil {
			body.Planned = traceErrorPlanned(e.Planned.Wire())
		}
	case traceplan.ErrProcessingCap:
		body.Hint = hint("reason", "processing_cap")
	}
	return &reqError{status: e.Status(), body: body}
}

// appendTracePlanned appends the planned member's object, members in PlannedWire order.
func appendTracePlanned(b []byte, w traceplan.PlannedWire) []byte {
	b = append(b, `{"query":`...)
	b = appendString(b, w.Query)
	b = append(b, `,"expanded":`...)
	b = appendString(b, w.Expanded)
	b = append(b, `,"bytes":`...)
	b = strconv.AppendInt(b, int64(w.Bytes), 10)
	b = append(b, `,"step_ms":`...)
	b = strconv.AppendInt(b, w.StepMs, 10)
	return append(b, '}')
}

// traceErrorPlanned is the ErrorBody planned union holding a TraceQL plan; nil if it cannot be
// built (unreachable: the object always marshals).
func traceErrorPlanned(w traceplan.PlannedWire) *api.ErrorBody_Planned {
	var u api.ErrorBody_Planned
	if err := u.FromTraceqlPlannedQuery(api.TraceqlPlannedQuery{Query: w.Query, Expanded: w.Expanded, Bytes: w.Bytes, StepMs: w.StepMs}); err != nil {
		return nil
	}
	return &u
}

// withTracePlanned is e with the plan in its body: errCancelled as is (nothing is written), else a
// copy, so a shared error value is never changed.
func withTracePlanned(e *reqError, p traceplan.Planned) *reqError {
	if e == nil || e == errCancelled {
		return e
	}
	c := *e
	c.body.Planned = traceErrorPlanned(p.Wire())
	return &c
}

// failTracePlanned writes the response of an error after TraceQL planning: PulsusDB's position
// is mapped from the sent text to the raw text and the first "at byte N" of its message follows;
// then the mapping of failure, with the plan. A cancel by the browser writes nothing.
func (q *dataRoutes) failTracePlanned(w http.ResponseWriter, r *http.Request, err error, p traceplan.Planned) {
	if errors.Is(err, context.Canceled) && r.Context().Err() != nil {
		return
	}
	var pe *pulsusdb.Error
	if errors.As(err, &pe) && pe.Position != nil {
		mapped := *pe
		mapped.Position = nil
		if raw, ok := p.ToSource(pe.Position.Offset); ok {
			mapped.Position = &pulsusdb.Position{Offset: raw}
			mapped.Message = traceplan.RewriteAtByte(pe.Message, raw)
		}
		err = &mapped
	}
	writeReqError(w, withTracePlanned(q.failure(r.Context(), err), p))
}
