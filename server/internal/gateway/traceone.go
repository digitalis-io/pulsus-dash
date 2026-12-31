package gateway

import (
	"context"
	"errors"
	"net/http"
	"os"
	"regexp"
	"runtime/debug"
	"strconv"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	"github.com/digitalis-io/pulsus-dash/server/internal/tracefacts"
)

// One trace (T06-031, T04-020): GET /api/dash/v1/traces/trace/{id}. It is read to its end or to a limit, then its tree is
// worked out, then it is written line by line. From before the source is asked until the last line is written the request
// has a place (BigReads), and every wait on the way has an end.

// traceTimes are the bounds in time of one trace; zero ones are the defaults. Only tests set them.
type traceTimes struct {
	all, line       time.Duration // the whole request, but for the piece that is being written then; taking a piece of a line
	wait, waitLarge time.Duration // for a place
}

func (t traceTimes) orDefault() traceTimes {
	set := func(d *time.Duration, def time.Duration) {
		if *d == 0 {
			*d = def
		}
	}
	set(&t.all, 120*time.Second)
	set(&t.line, 10*time.Second)
	set(&t.wait, 5*time.Second)
	set(&t.waitLarge, 10*time.Second)
	return t
}

// The bounds of what is sent of a trace.
const (
	mostSteps = 100_000 // of the steps
	mostHeld  = 20_000  // of those that held it, which are sent first
	// maxExact is where a page can no longer hold ns exactly: 2^53, 104 days.
	maxExact = 1 << 53
)

var traceIDPattern = regexp.MustCompile(`^([0-9a-fA-F]{16}|[0-9a-fA-F]{32})$`)

type oneTraceRoutes struct {
	q     *dataRoutes
	reads *BigReads
	times traceTimes
}

func newOneTraceRoutes(q *dataRoutes) *oneTraceRoutes {
	t := &oneTraceRoutes{q: q, times: q.d.traces.orDefault()}
	calls := 16
	if q.d.PulsusDB != nil {
		calls = q.d.PulsusDB.PerTenant()
	}
	t.reads = newBigReads(bigReadLimits{places: 16, tenant: max(1, min(8, calls/2)), large: 2, waiting: 4, tenantLarge: 1, tenantWaiting: 2, wait: t.times.wait, waitLarge: t.times.waitLarge}, q.d.Registerer)
	return t
}

func (t *oneTraceRoutes) mount(r chi.Router) {
	r.Get("/api/dash/v1/traces/trace/{id}", t.serveTrace)
}

// traceAsk reads what is asked for. The id is checked before it is used for anything.
func traceAsk(r *http.Request) (tenant string, q pulsusdb.TraceQuery, e *reqError) {
	tenant, e = tenantParam(r)
	if e != nil {
		return "", q, e
	}
	q.ID, q.AtMs = strings.ToLower(chi.URLParam(r, "id")), -1
	if !traceIDPattern.MatchString(q.ID) || strings.Trim(q.ID, "0") == "" {
		return "", q, fieldError("/id", "field.pattern", "id must be the 16 or 32 hex digits of a trace")
	}
	if at := r.URL.Query().Get("at"); at != "" {
		ms, err := strconv.ParseInt(at, 10, 64)
		if err != nil {
			return "", q, fieldError("/at", "field.type", "at must be milliseconds since the epoch")
		}
		if ms < 0 || ms > maxLogTimeMs {
			return "", q, fieldError("/at", "field.range", "at must be between 0 and 9223372036854")
		}
		q.AtMs = ms
	}
	return tenant, q, nil
}

// serveTrace is GET /api/dash/v1/traces/trace/{id}.
func (t *oneTraceRoutes) serveTrace(w http.ResponseWriter, r *http.Request) {
	slug, ask, e := traceAsk(r)
	if e != nil {
		writeReqError(w, e)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), t.times.all)
	defer cancel()
	tc, e := resolveTenant(ctx, t.q.d, slug)
	if e == nil && t.q.d.PulsusDB == nil {
		e = t.q.failure(ctx, pulsusdb.NewError(pulsusdb.KindConfig))
	}
	if e != nil {
		writeReqError(w, e)
		return
	}
	rc := dataRequestCtx(r, tc)
	if !rc.Scope.IsFullTenant() { // before it takes a place
		writeReqError(w, t.q.failure(ctx, pulsusdb.NewError(pulsusdb.KindScopeDenied)))
		return
	}
	place, err := t.reads.Enter(ctx, tc.Binding.ID, rc.Actor.Token != uuid.Nil)
	if err != nil {
		writeReqError(w, t.q.failure(ctx, err))
		return
	}
	defer place.Release()
	ask.Large = place.Large
	tr, err := t.q.d.PulsusDB.Trace(ctx, rc, ask)
	switch {
	case errors.Is(err, pulsusdb.ErrNoTrace):
		writeReqError(w, &reqError{status: http.StatusNotFound, body: api.ErrorBody{Code: api.NotFound, Message: "there is no such trace, or it is no longer kept",
			Fields: &[]api.FieldError{{Pointer: "/id", MessageKey: "trace.not_found"}}}})
		return
	case err != nil:
		writeReqError(w, t.q.failure(ctx, err))
		return
	}
	tree := tracefacts.NewTree(tr.Len(), tr.Step)
	if tree.Length >= maxExact {
		writeReqError(w, &reqError{status: http.StatusUnprocessableEntity, body: api.ErrorBody{Code: api.TooBroad, Message: "the trace is longer than 104 days, or one of its times is wrong",
			Fields: &[]api.FieldError{{Pointer: "/id", MessageKey: "trace.too_long"}}}})
		return
	}
	lines := newTraceLines(tr, tree, tree.Choose(mostSteps, mostHeld))
	t.answer(ctx, w, r, rc, lines)
}

// answer writes the lines. Once it has begun nothing can be said by a status any more: the time that ran out is the line
// `error`, and a fault of our own ends the connection, so that nobody takes the body for a whole one.
func (t *oneTraceRoutes) answer(ctx context.Context, w http.ResponseWriter, r *http.Request, rc *core.RequestCtx, lines *traceLines) {
	defer func() {
		if p := recover(); p != nil {
			if err, ok := p.(error); ok && errors.Is(err, http.ErrAbortHandler) {
				panic(p) // ours, below, which has been told
			}
			// Not p itself: it could hold a part of the trace.
			t.q.d.Logger.ErrorContext(ctx, "panic", "route", "traces_one", "stack", string(debug.Stack()), "request_id", rc.RequestID)
			panic(http.ErrAbortHandler)
		}
	}()
	out := newZipped(ctx, w, r, "application/x-ndjson", t.times.line)
	err := lines.each(out)
	switch {
	case err == nil:
		_ = out.close() // a caller that has gone has all lines, or knows that it hasn't
	case errors.Is(err, os.ErrDeadlineExceeded): // it took nothing for too long
		t.q.d.Logger.WarnContext(ctx, "trace_reader_stopped", "tenant", rc.Tenant.Binding.Slug, "request_id", rc.RequestID)
		panic(http.ErrAbortHandler)
	case r.Context().Err() != nil: // it went away
	case errors.Is(err, context.DeadlineExceeded):
		out.ctx = r.Context()
		if out.last(appendErrorLine(nil, t.q.failure(ctx, err).body)) == nil {
			_ = out.close()
		}
	default:
		panic(http.ErrAbortHandler)
	}
}
