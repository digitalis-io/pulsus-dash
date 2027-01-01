package gateway

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"strconv"
	"time"

	"golang.org/x/sync/errgroup"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/labelfilter"
	traceplan "github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/traces"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/vars"
)

// The lists of the find page (T06-031, T07-039): POST /api/dash/v1/traces/{splits,groups,compare,held}. Each answers one question
// by a few small reads of the source, in the places of analysis.go: a tenant has few of them, a request at most half, identical
// requests are one run, and a run ends when nobody waits for it or its time is over. What isn't known by then is left out and
// said, never guessed.

const (
	// wholeTraces is how many traces one request reads whole, and wholeWait how long for each, so that a slow one keeps none of
	// the others out.
	wholeTraces = 10
	wholeWait   = 3 * time.Second
	// wholeSteps is the longest trace that is read whole for a list.
	wholeSteps = 5_000
	// aroundTraces is how far beyond the time asked for the steps of a trace are looked for: the source finds steps by their own time.
	aroundTraces = time.Hour
	dayMs        = int64(24 * time.Hour / time.Millisecond)
)

// errLargeTrace: a trace would keep more than a list may. It isn't read on, and never takes a large place.
var errLargeTrace = errors.New("the trace is too large for a list")

// errTooLongAsked: with what the request adds the query is longer than the source takes.
var errTooLongAsked = errors.New("the query to send is too long")

// traceListCommon are the members that the requests about a query share.
type traceListCommon struct {
	Query     *string              `json:"query"`
	From      *int64               `json:"from"`
	To        *int64               `json:"to"`
	Vars      vars.Map             `json:"vars"`
	Filters   []labelfilter.Filter `json:"filters"`
	TimeoutMs *int64               `json:"timeout_ms"`
}

func (c *traceListCommon) rawQuery() *string { return c.Query }

// listWindow is the time of a request, in ms, and how long its work may take.
type listWindow struct {
	from, to int64
	within   time.Duration
}

func (w listWindow) key() string {
	return strconv.FormatInt(w.from, 10) + "-" + strconv.FormatInt(w.to, 10) + "/" + w.within.String()
}

// window checks a request's time.
func (a *analysisRoutes) window(from, to, timeoutMs *int64) (listWindow, *reqError) {
	if e := firstError(required("from", from != nil), required("to", to != nil)); e != nil {
		return listWindow{}, e
	}
	most := analysisDeadline.Milliseconds()
	ms := most
	if timeoutMs != nil {
		ms = *timeoutMs
	}
	return listWindow{*from, *to, min(a.within, time.Duration(ms)*time.Millisecond)},
		firstError(rangeIf(*from < 0, "/from", "from must be at least 0"), toBeyond(*to), rangeIf(*from >= *to, "/to", "to must be after from"),
			rangeIf(ms < minTimeoutMs || ms > most, "/timeout_ms", "timeout_ms must be between 200 and 20000"))
}

// tracesAsked is a request about a query that was checked and planned.
type tracesAsked struct {
	listWindow
	rc      *core.RequestCtx
	planned traceplan.Planned
	steps   traceplan.Steps
}

// readTraces is what the routes about a query do first: the body, its checks (check has the route's own), the plan, which steps
// it is about, and the tenant. False: the refusal is written.
func (a *analysisRoutes) readTraces(w http.ResponseWriter, r *http.Request, dst any, c *traceListCommon, check func(listWindow) *reqError) (tracesAsked, bool) {
	refuse := func(e *reqError) (tracesAsked, bool) {
		writeReqError(w, e)
		return tracesAsked{}, false
	}
	tenant, e := tenantParam(r)
	if e == nil {
		e = readBody(w, r, dst)
	}
	if e == nil {
		e = required("query", c.Query != nil)
	}
	var q tracesAsked
	if e == nil {
		q.listWindow, e = a.window(c.From, c.To, c.TimeoutMs)
	}
	if e == nil {
		e = check(q.listWindow)
	}
	if e != nil {
		return refuse(e)
	}
	step := max(1000, (q.to-q.from)/100/1000*1000) // for $__interval alone: nothing here is on a grid
	if q.planned, e = a.q.tracePlanFor(r.Context(), traceplan.Inputs{Query: *c.Query, Vars: c.Vars, StepMs: step, RangeMs: q.to - q.from, Filters: c.Filters}); e != nil {
		return refuse(e)
	}
	var pe *traceplan.PlanError
	if q.steps, pe = traceplan.StepsOf(q.planned); pe != nil {
		return refuse(tracePlanError(pe))
	}
	rc, ok := a.prepared(w, r, tenant, func(e *reqError) { writeReqError(w, e) })
	q.rc = rc
	return q, ok
}

// runWithin is run with a time of its own.
func (a *analysisRoutes) runWithin(ctx context.Context, within time.Duration, key string, work func(context.Context) (any, error)) (any, error) {
	return a.flights.do(ctx, key, within, func(ctx context.Context) (v any, err error) {
		err = a.caught(ctx, func() error {
			v, err = work(ctx)
			return err
		})
		return v, err
	})
}

// failTraces answers an error of the reads.
func (a *analysisRoutes) failTraces(w http.ResponseWriter, r *http.Request, err error) {
	if r.Context().Err() != nil {
		return
	}
	if errors.Is(err, errTooLongAsked) {
		e := fieldError("/query", "query.sent_too_large", "the query is over 7168 bytes once URL-encoded, with what this request adds to it")
		e.status = http.StatusRequestEntityTooLarge
		writeReqError(w, e)
		return
	}
	writeReqError(w, a.q.failure(r.Context(), err))
}

// all does the reads at once, each in a place of t, and stops at the first error.
func (a *analysisRoutes) all(ctx context.Context, t *turns, reads ...func(context.Context) error) error {
	g, gctx := errgroup.WithContext(ctx)
	for _, read := range reads {
		g.Go(func() error { return a.one(gctx, t, read) })
	}
	return g.Wait()
}

func (a *analysisRoutes) one(ctx context.Context, t *turns, read func(context.Context) error) error {
	return a.caught(ctx, func() error { return t.read(ctx, func() error { return read(ctx) }) })
}

// some does n reads that the answer can do without, each in a place of t, and tells how each of them failed: for want of time or of a
// place, or because the source couldn't. Its error is that nobody waits any more.
func (a *analysisRoutes) some(ctx context.Context, t *turns, n int, read func(ctx context.Context, i int) error) (failed []error, err error) {
	failed = make([]error, n)
	var g errgroup.Group
	for i := range n {
		g.Go(func() error {
			failed[i] = a.one(ctx, t, func(ctx context.Context) error { return read(ctx, i) })
			return nil
		})
	}
	_ = g.Wait()
	if errors.Is(ctx.Err(), context.Canceled) {
		return nil, ctx.Err()
	}
	return failed, nil
}

// counting is how many reads failed, and how the first of them did.
func counting(failed []error) (n int, first error) {
	for _, err := range failed {
		if err != nil {
			if n++; n == 1 {
				first = err
			}
		}
	}
	return n, first
}

// inPlan puts the place that the source found a fault at where the user wrote it.
func (q tracesAsked) inPlan(err error, asked traceplan.Asked) error {
	var pe *pulsusdb.Error
	if !errors.As(err, &pe) || pe.Position == nil {
		return err
	}
	mapped := *pe
	mapped.Position = nil
	if at, ok := asked.InPlan(pe.Position.Offset); ok {
		if raw, ok := q.planned.ToSource(at); ok {
			mapped.Position = &pulsusdb.Position{Offset: raw}
			mapped.Message = traceplan.RewriteAtByte(pe.Message, raw)
		}
	}
	return &mapped
}

// numbers asks for one number a group over [from, to) ms.
func (a *analysisRoutes) numbers(ctx context.Context, q tracesAsked, asked traceplan.Asked, from, to int64) ([]pulsusdb.TraceNumber, pulsusdb.Completeness, error) {
	if traceplan.EncodedTooLong(asked.Query) {
		return nil, pulsusdb.Completeness{}, errTooLongAsked
	}
	ns, c, err := a.q.d.PulsusDB.TraceNumbers(ctx, q.rc, pulsusdb.TraceNumbersQuery{Query: asked.Query, StartNs: from * 1e6, EndNs: to * 1e6})
	return ns, c, q.inPlan(err, asked)
}

// search asks for the most recent traces that began in [from, to) ms, at most limit. That there are more is no loss to a list, so its
// Completeness says only whether the source stopped early.
func (a *analysisRoutes) search(ctx context.Context, q tracesAsked, asked traceplan.Asked, from, to int64, limit int) (*pulsusdb.TraceSearchResult, error) {
	if traceplan.EncodedTooLong(asked.Query) {
		return nil, errTooLongAsked
	}
	r, err := a.q.d.PulsusDB.TraceSearch(ctx, q.rc, pulsusdb.TraceSearchQuery{Query: asked.Query, StartNs: from * 1e6, EndNs: to * 1e6, Limit: limit, PerTrace: 1})
	if err != nil {
		return nil, q.inPlan(err, asked)
	}
	r.Completeness.Truncated, r.Completeness.Infos = r.Completeness.Stopped, []string{}
	return r, nil
}

// stepsOf asks for all steps of traces found in w, with the attributes as; no two of those may have one key. When the source stopped
// early, which is known at the end only, the steps of any of them may be a part.
func (a *analysisRoutes) stepsOf(ctx context.Context, rc *core.RequestCtx, w listWindow, ids []string, as []traceplan.Attribute, each func(*pulsusdb.StepsOf)) (pulsusdb.Completeness, error) {
	is := make([]func(string) bool, len(as))
	for i, at := range as {
		is[i] = at.Answered
	}
	startNs, endNs := w.around()
	return a.q.d.PulsusDB.TraceSteps(ctx, rc, pulsusdb.TraceStepsQuery{Query: traceplan.OfIDs(ids, as), Traces: len(ids), Attributes: is, StartNs: startNs, EndNs: endNs}, each)
}

// around is the time in which the steps of traces found in w are looked for.
func (w listWindow) around() (startNs, endNs int64) {
	far := aroundTraces.Milliseconds()
	return max(0, w.from-far) * 1e6, min(maxLogTimeMs, w.to+far) * 1e6
}

// whole reads a trace to its end if it is small enough for a list and comes in time.
func (a *analysisRoutes) whole(ctx context.Context, rc *core.RequestCtx, id string, startNs int64) (*pulsusdb.Trace, error) {
	ctx, cancel := context.WithTimeout(ctx, a.wholeIn)
	defer cancel()
	t, err := a.q.d.PulsusDB.Trace(ctx, rc, pulsusdb.TraceQuery{ID: id, AtMs: startNs / 1e6, Large: func(context.Context) error { return errLargeTrace }})
	if err == nil && t.Cut != "" {
		return nil, errLargeTrace
	}
	return t, err
}

// attributeIn is a TraceAttribute as a request has it.
type attributeIn struct {
	Scope     *string `json:"scope"`
	Key       *string `json:"key"`
	Intrinsic *string `json:"intrinsic"`
}

// read checks the attribute at pointer. ofSteps: it must be one of a step or its resource, or what every step has.
func (in attributeIn) read(pointer string, ofSteps bool) (traceplan.Attribute, *reqError) {
	switch {
	case in.Intrinsic != nil && in.Scope == nil && in.Key == nil:
		return traceplan.Attribute{Key: *in.Intrinsic}, rangeIf(!slices.Contains([]string{"name", "kind", "status"}, *in.Intrinsic), pointer+"/intrinsic", "intrinsic must be name, kind or status")
	case in.Intrinsic == nil && in.Scope != nil && in.Key != nil:
		at := traceplan.Attribute{Scope: *in.Scope, Key: *in.Key}
		scopes := []string{"resource", "span", "event", "scope"}
		e := firstError(rangeIf(!slices.Contains(scopes, at.Scope), pointer+"/scope", "scope must be resource, span, event or scope"),
			rangeIf(at.Key == "" || len(at.Key) > traceplan.MaxKeyBytes, pointer+"/key", "key must be 1 to 1024 bytes"))
		if e == nil && ofSteps && at.Scope != "resource" && at.Scope != "span" {
			e = fieldError(pointer+"/scope", "traces.no_split", "attributes of events and of the instrumentation scope can't tell the steps of a trace apart")
		}
		return at, e
	}
	return traceplan.Attribute{}, fieldError(pointer, "field.type", "an attribute has a scope and a key, or is an intrinsic")
}

func toAPIAttribute(at traceplan.Attribute) (out api.TraceAttribute) {
	// Neither fails: both are plain objects of text.
	if at.Scope == "" {
		_ = out.FromTraceIntrinsicAttribute(api.TraceIntrinsicAttribute{Intrinsic: api.TraceIntrinsicAttributeIntrinsic(at.Key)})
	} else {
		_ = out.FromTraceKeyAttribute(api.TraceKeyAttribute{Scope: api.TraceScope(at.Scope), Key: at.Key})
	}
	return out
}

// toAPIValue is a value, nil for that of a step without the attribute.
func toAPIValue(v pulsusdb.TraceValue) *api.TraceValue {
	if v.Type == "" {
		return nil
	}
	return &api.TraceValue{Type: api.TraceValueType(v.Type), Value: v.Value}
}

// leftOut collects what an answer leaves out.
type leftOut struct{ c pulsusdb.Completeness }

func newLeftOut(cs ...pulsusdb.Completeness) *leftOut { return &leftOut{mergeCompleteness(cs...)} }

// merge adds what reads say of themselves.
func (s *leftOut) merge(cs ...pulsusdb.Completeness) {
	s.c = mergeCompleteness(append([]pulsusdb.Completeness{s.c}, cs...)...)
}

// missing says that something that was asked for isn't there.
func (s *leftOut) missing(text string) {
	s.c.Truncated = true
	s.c.Warnings = append(s.c.Warnings, text)
}

func (s *leftOut) info(text string) { s.c.Infos = append(s.c.Infos, text) }

// unusable says how many steps of traces were left out because nothing can be worked out from them.
func (s *leftOut) unusable(n int) {
	if n > 0 {
		s.info(counted(n, "step without a usable id or beginning was left out", "steps without a usable id or beginning were left out"))
	}
}

// reserved says how many attributes weren't asked for because no query may name them.
func (s *leftOut) reserved(n int) {
	if n > 0 {
		s.info(counted(n, "attribute wasn't looked at: this server keeps a word in its name for itself", "attributes weren't looked at: this server keeps a word in their names for itself"))
	}
}

// askable reports whether a query may name an attribute that was found in the data: the guard would refuse the whole read.
func askable(at traceplan.Attribute) bool { return pulsusdb.CheckReserved("", at.Text()) == nil }

func counted(n int, one, many string) string {
	if n == 1 {
		return "1 " + one
	}
	return strconv.Itoa(n) + " " + many
}

// stretchJSON is a stretch of a strip as the API has it: [value, from, to].
func stretchJSON(v pulsusdb.TraceValue, from, to int64) json.RawMessage {
	b := []byte(`[null,`)
	if v.Type != "" {
		b = append(b[:1], `{"type":`...)
		b = appendString(b, v.Type)
		b = append(b, `,"value":`...)
		b = append(appendString(b, v.Value), '}', ',')
	}
	b = strconv.AppendInt(b, from, 10)
	b = strconv.AppendInt(append(b, ','), to, 10)
	return append(b, ']')
}
