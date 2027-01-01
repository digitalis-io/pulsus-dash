package pdbsource_test

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"math"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/pdbsource"
	rulespec "github.com/digitalis-io/pulsus-dash/server/internal/alerting/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	promplan "github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/prom"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusfake/fakeharness"
)

// failingTypes is a TypesSource that always fails.
type failingTypes struct{}

func (failingTypes) Types(context.Context, *core.RequestCtx) (promplan.MetricTypes, error) {
	return nil, &pulsusdb.Error{Kind: pulsusdb.KindUnavailable}
}

// TestTypesUnavailable (§4.1): a plan that needs metric types fails when they cannot be read,
// never planned without them; a plan that needs none is sent.
func TestTypesUnavailable(t *testing.T) {
	u := newUpstream(t, func(w http.ResponseWriter, _ *http.Request) { reply(w, 200, emptyVector) })
	src, _ := source(failingTypes{})
	// A bare selector whose name has no _total suffix: its rate rewrite depends on its type.
	_, err := src.Eval(ctxWithin(t, 5*time.Second), ruleOf(t, spec("promql", "http_requests"), u.URL), tick)
	if !errors.Is(err, pdbsource.ErrTypesUnavailable) {
		t.Errorf("Eval: %v, want ErrTypesUnavailable", err)
	}
	if n := len(u.requests()); n != 0 {
		t.Errorf("%d requests without types, want 0", n)
	}
	if _, err := src.Eval(ctxWithin(t, 5*time.Second), ruleOf(t, spec("promql", "sum(rate(x[5m]))"), u.URL), tick); err != nil {
		t.Errorf("a rule without types: %v", err)
	}
	if n := len(u.requests()); n != 1 {
		t.Errorf("%d requests for a rule without types, want 1", n)
	}
}

// bodies are the instant answers of TestResultMapping and TestHistogramSamples, by metric name.
var bodies = map[string]string{
	"vec2":      `{"status":"success","data":{"resultType":"vector","result":[{"metric":{"job":"b","code":"5"},"value":[1767229200,"2"]},{"metric":{"job":"a"},"value":[1767229200,"1"]}]}}`,
	"empty":     emptyVector,
	"scalar":    `{"status":"success","data":{"resultType":"scalar","result":[1767229200,"3"]}}`,
	"matrix":    `{"status":"success","data":{"resultType":"matrix","result":[{"metric":{"job":"a"},"values":[[1767229200,"1"]]}]}}`,
	"truncated": `{"status":"success","warnings":["results truncated due to limit"],"data":{"resultType":"vector","result":[{"metric":{"job":"a"},"value":[1767229200,"1"]}]}}`,
	"dup":       `{"status":"success","data":{"resultType":"vector","result":[{"metric":{"job":"a"},"value":[1767229200,"1"]},{"metric":{"job":"a"},"value":[1767229200,"2"]}]}}`,
	"nan":       `{"status":"success","data":{"resultType":"vector","result":[{"metric":{"job":"a"},"value":[1767229200,"NaN"]}]}}`,
	"histonly": `{"status":"success","data":{"resultType":"vector","result":[` +
		`{"metric":{"job":"a"},"histogram":[1767229200,{"count":"2","sum":"3","buckets":[]}]},` +
		`{"metric":{"job":"b"},"histogram":[1767229200,{"count":"1","sum":"1","buckets":[]}]}]}}`,
	"mixed": `{"status":"success","data":{"resultType":"vector","result":[` +
		`{"metric":{"job":"a"},"value":[1767229200,"4"]},` +
		`{"metric":{"job":"b"},"histogram":[1767229200,{"count":"1","sum":"1","buckets":[]}]}]}}`,
}

// byName answers `sum(<name>)` with bodies[name].
func byName(t *testing.T) *upstream {
	return newUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		name := strings.TrimSuffix(strings.TrimPrefix(r.Form.Get("query"), "sum("), ")")
		b, ok := bodies[name]
		if !ok {
			reply(w, 400, `{"status":"error","errorType":"bad_data","error":"unknown"}`)
			return
		}
		reply(w, 200, b)
	})
}

// TestResultMapping (T16-003, §4.3).
func TestResultMapping(t *testing.T) {
	u := byName(t)
	src, _ := source(promplan.StaticTypes{})
	ev := func(name string) (eval.Answer, error) {
		return src.Eval(ctxWithin(t, 5*time.Second), ruleOf(t, spec("promql", "sum("+name+")"), u.URL), tick)
	}
	a, err := ev("vec2")
	if err != nil || len(a.Series) != 2 {
		t.Fatalf("vec2: %+v, %v", a, err)
	}
	// Sorted by their label pairs: {code="5", job="b"} before {job="a"}.
	first, second := a.Series[0], a.Series[1]
	if len(first.Labels) != 2 || first.Labels[0].Name != "code" || first.Labels[1].Name != "job" || first.Value != 2 || first.Past != nil ||
		len(second.Labels) != 1 || second.Labels[0].Value != "a" || second.Value != 1 {
		t.Errorf("vec2: %+v, want 2 series sorted, labels sorted", a.Series)
	}
	if a, err := ev("empty"); err != nil || len(a.Series) != 0 {
		t.Errorf("empty: %+v, %v; want Answer{}, nil", a, err)
	}
	if a, err := ev("scalar"); err != nil || len(a.Series) != 1 || a.Series[0].Labels != nil || a.Series[0].Value != 3 {
		t.Errorf("scalar: %+v, %v; want one series, nil labels, 3", a, err)
	}
	for name, want := range map[string]error{"matrix": pdbsource.ErrResultType, "truncated": pdbsource.ErrTruncated,
		"dup": pdbsource.ErrDuplicateSeries} {
		_, err := ev(name)
		var qe *pdbsource.QueryError
		if !errors.Is(err, want) || !errors.As(err, &qe) || qe.Ref != "A" || !qe.At.Equal(tick) {
			t.Errorf("%s: %v, want QueryError{A, tick, %v}", name, err, want)
		}
	}
	if a, err := ev("nan"); err != nil || len(a.Series) != 1 || !math.IsNaN(a.Series[0].Value) {
		t.Errorf("nan: %+v, %v; want NaN kept", a, err)
	}
}

// TestHistogramSamples (source half, §4.3): skipped native-histogram samples fail the tick,
// never an empty or partial answer.
func TestHistogramSamples(t *testing.T) {
	u := byName(t)
	src, _ := source(promplan.StaticTypes{})
	for _, name := range []string{"histonly", "mixed"} {
		a, err := src.Eval(ctxWithin(t, 5*time.Second), ruleOf(t, spec("promql", "sum("+name+")"), u.URL), tick)
		if !errors.Is(err, pdbsource.ErrHistogramUnsupported) || len(a.Series) != 0 {
			t.Errorf("%s: %+v, %v; want ErrHistogramUnsupported", name, a, err)
		}
	}
}

// changeSpec is `increase by 10 over 1h` on query A.
func changeSpec(text string) rulespec.Rule {
	s := spec("promql", text)
	s.Condition = rulespec.Condition{Type: "change", Ref: ptr("A"), Op: ptr("increase"), By: ptr(10.0), ByMode: ptr("absolute"), Over: ptr("1h")}
	return s
}

// TestChangePast: a change condition also queries t − over; Past is the value of the same label
// set there, else nil; a failed past query fails the tick.
func TestChangePast(t *testing.T) {
	past := tick.Add(-time.Hour)
	var failPast bool
	var mu sync.Mutex
	secs := func(t time.Time) string { return strconv.FormatInt(t.Unix(), 10) }
	u := newUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		fail := failPast
		mu.Unlock()
		switch r.Form.Get("time") {
		case secs(tick):
			reply(w, 200, `{"status":"success","data":{"resultType":"vector","result":[{"metric":{"job":"a"},"value":[1767229200,"20"]},{"metric":{"job":"b"},"value":[1767229200,"7"]}]}}`)
		case secs(past):
			if fail {
				reply(w, 503, `{"status":"error","errorType":"unavailable","error":"x"}`)
				return
			}
			reply(w, 200, `{"status":"success","data":{"resultType":"vector","result":[{"metric":{"job":"a"},"value":[1767225600,"5"]}]}}`)
		default:
			reply(w, 400, `{"status":"error","errorType":"bad_data","error":"time"}`)
		}
	})
	src, _ := source(promplan.StaticTypes{})
	r := ruleOf(t, changeSpec("sum by (job) (up)"), u.URL)
	a, err := src.Eval(ctxWithin(t, 5*time.Second), r, tick)
	if err != nil || len(a.Series) != 2 {
		t.Fatalf("Eval: %+v, %v", a, err)
	}
	for _, s := range a.Series {
		switch s.Labels[0].Value {
		case "a":
			if s.Past == nil || *s.Past != 5 || s.Value != 20 {
				t.Errorf("a: %+v, want value 20, past 5", s)
			}
		case "b":
			if s.Past != nil {
				t.Errorf("b: past %v, want nil", *s.Past)
			}
		}
	}
	var times []string
	for _, q := range u.requests() {
		times = append(times, q.Time)
	}
	slices.Sort(times)
	if want := []string{secs(past), secs(tick)}; !slices.Equal(times, want) {
		t.Errorf("request times %v, want %s and %s", times, secs(tick), secs(past))
	}
	mu.Lock()
	failPast = true
	mu.Unlock()
	_, err = src.Eval(ctxWithin(t, 5*time.Second), r, tick)
	var qe *pdbsource.QueryError
	var pe *pulsusdb.Error
	if !errors.As(err, &qe) || !qe.At.Equal(past) || !errors.As(err, &pe) || pe.Kind != pulsusdb.KindUnavailable {
		t.Errorf("past 503: %v, want QueryError at t − 1h wrapping unavailable", err)
	}
}

// TestCountsLines (T16-003, T27-002): the answer says whether its query counts log lines, so that a series without a sample is 0; and for a change it
// has the series that had lines then and have none now. A PromQL rate is no such query, though it reads like one, nor is what only may be one.
func TestCountsLines(t *testing.T) {
	now := strconv.FormatInt(tick.UnixNano(), 10)
	u := newUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		if at := r.Form.Get("time"); at == now || at == strconv.FormatInt(tick.Unix(), 10) {
			reply(w, 200, emptyVector)
			return
		}
		reply(w, 200, `{"status":"success","data":{"resultType":"vector","result":[{"metric":{"job":"a"},"value":[1767225600,"5"]}]}}`)
	})
	src, _ := source(promplan.StaticTypes{})
	for _, c := range []struct {
		lang, text string
		want       bool
	}{
		{"logql", `sum by (job) (count_over_time({app="x"} |= "error" [5m]))`, true},
		{"logql", `topk(5, sum by (job) (rate({app="x"}[5m])))`, false},
		{"logql", `avg_over_time({app="x"} | unwrap ms [5m])`, false},
		{"logql", `100 - count_over_time({app="x"}[5m])`, false},
		{"promql", `rate(errors_total[5m])`, false},
	} {
		s := changeSpec(c.text)
		s.Queries[0].Lang = c.lang
		a, err := src.Eval(ctxWithin(t, 5*time.Second), ruleOf(t, s, u.URL), tick)
		if err != nil || a.Counts != c.want || len(a.Series) != 0 {
			t.Errorf("%s: %+v, %v; want counts %v and no series", c.text, a, err, c.want)
		}
		if len(a.PastOnly) != 1 || a.PastOnly[0].Labels[0].Value != "a" || a.PastOnly[0].Past == nil || *a.PastOnly[0].Past != 5 {
			t.Errorf("%s: the series of then: %+v, want a with 5", c.text, a.PastOnly)
		}
	}
}

// logSink collects JSON log records.
type logSink struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (s *logSink) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.buf.Write(p)
}

func (s *logSink) String() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.buf.String()
}

// TestRequestCtx (T16-023, D12): a tick runs under the rule's binding with the alerting priority
// and the request id alert/<uid>/<tick ms>; the owner's scope seam fails closed.
func TestRequestCtx(t *testing.T) {
	u := newUpstream(t, func(w http.ResponseWriter, _ *http.Request) { reply(w, 200, emptyVector) })
	logs := &logSink{}
	c := pulsusdb.New(pulsusdb.Options{Logger: slog.New(slog.NewJSONHandler(logs, &slog.HandlerOptions{Level: slog.LevelDebug}))})
	var owners []uuid.UUID
	src := pdbsource.New(pdbsource.Options{PulsusDB: c, Types: promplan.StaticTypes{}, Scope: func(o uuid.UUID) core.DataScope {
		owners = append(owners, o)
		return core.FullTenantScope()
	}})
	if _, err := src.Eval(ctxWithin(t, 5*time.Second), ruleOf(t, spec("promql", "sum(rate(x[5m]))"), u.URL), tick); err != nil {
		t.Fatal(err)
	}
	line := logs.String()
	for _, want := range []string{`"request_id":"alert/r-1/1767229200000"`, `"class":"alerting"`, `"tenant":"demo"`} {
		if !strings.Contains(line, want) {
			t.Errorf("client log %s lacks %s", line, want)
		}
	}
	if len(owners) == 0 || owners[0] != ownerSA {
		t.Errorf("scope asked for %v, want the rule's owner %v", owners, ownerSA)
	}
	if n := len(u.requests()); n != 1 {
		t.Errorf("%d requests, want 1", n)
	}
	u.reset()
	scoped := pdbsource.New(pdbsource.Options{PulsusDB: c, Types: promplan.StaticTypes{},
		Scope: func(uuid.UUID) core.DataScope { return core.ScopedTenant() }})
	_, err := scoped.Eval(ctxWithin(t, 5*time.Second), ruleOf(t, spec("promql", "sum(rate(x[5m]))"), u.URL), tick)
	var pe *pulsusdb.Error
	if !errors.As(err, &pe) || pe.Kind != pulsusdb.KindScopeDenied {
		t.Errorf("scoped: %v, want KindScopeDenied", err)
	}
	if n := len(u.requests()); n != 0 {
		t.Errorf("scoped: %d requests, want 0", n)
	}
}

// TestEvalHonoursDeadline (#569's contract): at the tick's deadline Eval returns promptly with a
// query error of kind timeout, and the upstream request is cancelled.
func TestEvalHonoursDeadline(t *testing.T) {
	f, url := fakeharness.Start(t)
	src, _ := source(promplan.StaticTypes{})
	ctx, cancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
	defer cancel()
	start := time.Now()
	_, err := src.Eval(ctx, ruleOf(t, spec("promql", "sum(hang_total)"), url), tick)
	if d := time.Since(start); d > 400*time.Millisecond {
		t.Errorf("Eval returned %v after it began, want ≤ 400 ms (deadline 300 ms)", d)
	}
	var qe *pdbsource.QueryError
	var pe *pulsusdb.Error
	if !errors.As(err, &qe) || !errors.As(err, &pe) || pe.Kind != pulsusdb.KindTimeout || errors.Is(err, context.Canceled) {
		t.Errorf("Eval at the deadline: %v, want a QueryError of kind timeout", err)
	}
	deadline := time.Now().Add(2 * time.Second)
	for {
		recs := f.Requests()
		if len(recs) == 1 && recs[0].Cancelled {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("fake records %+v, want one cancelled request", recs)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

// TestEvalHonoursCancel (#569's contract): Eval returns promptly once its context is cancelled,
// and the upstream request is cancelled.
func TestEvalHonoursCancel(t *testing.T) {
	f, url := fakeharness.Start(t)
	src, _ := source(promplan.StaticTypes{})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var mu sync.Mutex
	var cancelAt time.Time
	time.AfterFunc(200*time.Millisecond, func() {
		mu.Lock()
		cancelAt = time.Now()
		mu.Unlock()
		cancel()
	})
	_, err := src.Eval(ctx, ruleOf(t, spec("promql", "sum(hang_total)"), url), tick)
	returned := time.Now()
	if ctx.Err() == nil {
		t.Fatalf("Eval returned %v before the cancel", err)
	}
	mu.Lock()
	if d := returned.Sub(cancelAt); d > 100*time.Millisecond {
		t.Errorf("Eval returned %v after the cancel, want ≤ 100 ms", d)
	}
	mu.Unlock()
	if !errors.Is(err, context.Canceled) {
		t.Errorf("Eval after the cancel: %v, want context.Canceled", err)
	}
	deadline := time.Now().Add(2 * time.Second)
	for {
		recs := f.Requests()
		if len(recs) == 1 && recs[0].Cancelled {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("fake records %+v, want one cancelled request", recs)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

// TestSourceRecordsHealth (#593 issue scope 1): a tick's calls feed the health window: a transport
// error starts the streak, a 503's headers clear it, an answer keeps it clear, and a plan refusal
// sends nothing and records nothing.
func TestSourceRecordsHealth(t *testing.T) {
	var n atomic.Int32
	u := newUpstream(t, func(w http.ResponseWriter, _ *http.Request) {
		switch n.Add(1) {
		case 1:
			hijack(w)
		case 2:
			reply(w, 503, `{"status":"error","errorType":"unavailable","error":"x"}`)
		default:
			reply(w, 200, emptyVector)
		}
	})
	clk := newClock()
	h := pdbsource.NewHealth(time.Minute, clk.Now)
	src, _ := source(nil, func(o *pdbsource.Options) { o.Health = h })
	r := ruleOf(t, spec("promql", "sum(rate(x[5m]))"), u.URL)
	if _, err := src.Eval(ctxWithin(t, 5*time.Second), r, tick); err == nil {
		t.Fatal("tick 1: no error from a closed connection")
	}
	if _, ok := h.FailingSince(); !ok {
		t.Error("tick 1: a transport error did not start the streak")
	}
	if _, err := src.Eval(ctxWithin(t, 5*time.Second), r, tick); err == nil {
		t.Fatal("tick 2: no error from a 503")
	}
	if _, ok := h.FailingSince(); ok {
		t.Error("tick 2: a 503's headers did not clear the streak")
	}
	if _, err := src.Eval(ctxWithin(t, 5*time.Second), r, tick); err != nil {
		t.Fatalf("tick 3: %v", err)
	}
	if _, ok := h.FailingSince(); ok {
		t.Error("tick 3: the streak is set after an answer")
	}
	other := ruleOf(t, spec("promql", "sum(rate(x[5m]))"), u.URL)
	other.Tenant.OrgID = otherOrg
	before := len(u.requests())
	var pe *pdbsource.PlanError
	if _, err := src.Eval(ctxWithin(t, 5*time.Second), other, tick); !errors.As(err, &pe) {
		t.Fatalf("plan refusal: %v, want *PlanError", err)
	}
	if _, ok := h.FailingSince(); ok || len(u.requests()) != before {
		t.Error("a plan refusal sent a request or recorded an outcome")
	}
}
