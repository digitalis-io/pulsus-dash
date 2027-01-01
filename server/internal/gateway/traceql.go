package gateway

import (
	"context"
	"net/http"
	"strconv"

	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	traceplan "github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/traces"
)

// The TraceQL range route (T06-031): POST /api/dash/v1/query/traceql/range. Every input is
// validated and the raw text planned by traces.Plan before any I/O (tenant resolution included);
// the plan says whether it is a search or numbers over time (ADR-0021: the browser plans nothing).
// Both are written in one go after the source's body was read and its place given back. Every error
// after planning carries planned.

// traceqlRequest is the request body; logCommon's fields are promoted, so the body is flat.
type traceqlRequest struct {
	logCommon
	Limit     *int64 `json:"limit"`
	MinStepMs *int64 `json:"min_step_ms"`
}

const defaultTraceLimit = 50

// serveTraceqlRange is POST /api/dash/v1/query/traceql/range.
func (q *dataRoutes) serveTraceqlRange(w http.ResponseWriter, r *http.Request) {
	var req traceqlRequest
	limit := int64(defaultTraceLimit)
	lw, ok := q.readLogWindow(w, r, &req, &req.logCommon, func() (logIntervals, *reqError) {
		if req.Limit != nil {
			limit = *req.Limit
		}
		var own logIntervals
		if req.MinStepMs != nil {
			own.minStepMs = *req.MinStepMs
		}
		return own, firstError(rangeIf(limit < 1 || limit > pulsusdb.MaxTraceLimit, "/limit", "limit must be between 1 and 1000"),
			rangeIf(req.MinStepMs != nil && (own.minStepMs < minStepMs || own.minStepMs > maxStepMs), "/min_step_ms", "min_step_ms must be between 1000 and 86400000"))
	})
	if !ok {
		return
	}
	planned, e := q.tracePlanFor(r.Context(), traceplan.Inputs{Query: lw.query, Vars: lw.vars, StepMs: lw.grid.Step,
		RangeMs: lw.to - lw.from, Filters: lw.filters})
	if e != nil {
		writeReqError(w, e)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), lw.timeout)
	defer cancel()
	tc, e := resolveTenant(ctx, q.d, lw.tenant)
	if e != nil {
		writeReqError(w, withTracePlanned(e, planned))
		return
	}
	if q.d.PulsusDB == nil {
		q.failTracePlanned(w, r, &pulsusdb.Error{Kind: pulsusdb.KindConfig}, planned)
		return
	}
	rc := dataRequestCtx(r, tc)
	head := appendTracePlanned(nil, planned.Wire())
	var b []byte
	if planned.Class.Kind == traceplan.KindMetrics {
		series, c, err := q.d.PulsusDB.TraceMetricsRange(ctx, rc, pulsusdb.TraceMetricsQuery{Query: planned.Query, Grid: lw.grid,
			OfSteps: planned.Class.OfSteps(), Time: planned.Class.Time, Ranked: planned.Class.Ranked})
		if err != nil {
			q.failTracePlanned(w, r, err, planned)
			return
		}
		b = appendTraceSeries(head, lw.grid, series)
		b = append(appendCompleteness(b, c, q.dataAge(c)), '}')
	} else {
		res, err := q.d.PulsusDB.TraceSearch(ctx, rc, pulsusdb.TraceSearchQuery{Query: planned.Query,
			StartNs: lw.from * 1_000_000, EndNs: lw.to * 1_000_000, Limit: int(limit), Status: planned.Status})
		if err != nil {
			q.failTracePlanned(w, r, err, planned)
			return
		}
		b = appendTraces(head, lw.from, lw.to, res)
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(b) // #nosec G705 -- JSON the service encoded, served as application/json
}

// appendTraceHead begins an answer: its kind, the plan and its time.
func appendTraceHead(b []byte, kind string, planned []byte, start, end int64) []byte {
	b = append(b, `{"kind":"`+kind+`","planned":`...)
	b = append(b, planned...)
	b = append(b, `,"start":`...)
	b = strconv.AppendInt(b, start, 10)
	b = append(b, `,"end":`...)
	return strconv.AppendInt(b, end, 10)
}

// appendTraceSeries is a TraceqlSeriesResponse up to its completeness, members in schema order.
func appendTraceSeries(planned []byte, g pulsusdb.Grid, series []*pulsusdb.TraceSeries) []byte {
	b := appendTraceHead(make([]byte, 0, 4096+len(planned)), "series", planned, g.Start, g.End)
	b = append(b, `,"step":`...)
	b = strconv.AppendInt(b, g.Step, 10)
	b = append(b, `,"frames":[`...)
	for i, s := range series {
		if i > 0 {
			b = append(b, ',')
		}
		b = appendFrame(b, &s.Series)
		b = appendTypes(b[:len(b)-1], s)
		b = append(b, '}')
	}
	return append(b, `],"completeness":`...)
}

// appendTypes appends the member types: of the labels that aren't text; nothing when all are.
func appendTypes(b []byte, s *pulsusdb.TraceSeries) []byte {
	n := 0
	for i, t := range s.Types {
		if t == "string" {
			continue
		}
		if n++; n == 1 {
			b = append(b, `,"types":{`...)
		} else {
			b = append(b, ',')
		}
		b = appendString(b, s.Labels[i].Name)
		b = append(b, ':')
		b = appendString(b, t)
	}
	if n > 0 {
		b = append(b, '}')
	}
	return b
}

// appendTraces is a TraceqlTracesResponse, members in schema order. A search has no sample time, so its completeness has no
// data_age_ms.
func appendTraces(planned []byte, from, to int64, res *pulsusdb.TraceSearchResult) []byte {
	b := appendTraceHead(make([]byte, 0, 512+len(planned)+200*len(res.Traces)), "traces", planned, from, to)
	b = append(b, `,"traces":[`...)
	for i, t := range res.Traces {
		if i > 0 {
			b = append(b, ',')
		}
		b = append(b, `{"trace_id":"`+t.TraceID+`","name":`...)
		if t.Name == "" {
			b = append(b, `null`...)
		} else {
			b = appendString(b, t.Name)
		}
		b = append(b, `,"start_ns":"`...)
		b = strconv.AppendInt(b, t.StartNs, 10)
		b = append(b, `","duration_ns":`...)
		b = strconv.AppendInt(b, t.DurationNs, 10)
		b = append(b, `,"matched":`...)
		b = strconv.AppendInt(b, int64(t.Matched), 10)
		b = append(b, `,"failed":`...)
		switch t.Failed {
		case pulsusdb.FailedYes:
			b = append(b, `true}`...)
		case pulsusdb.FailedNo:
			b = append(b, `false}`...)
		default:
			b = append(b, `null}`...)
		}
	}
	b = append(b, `],"completeness":`...)
	return append(appendCompleteness(b, res.Completeness, -1), '}')
}
