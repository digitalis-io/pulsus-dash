package pdbsource_test

import (
	"bufio"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/pdbsource"
	rulespec "github.com/digitalis-io/pulsus-dash/server/internal/alerting/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	promplan "github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/prom"
)

const previewPath = "/api/dash/v1/alerting/rules/preview"

// rangeUpstream answers every query_range (PromQL and LogQL) with an empty matrix, every instant
// query with an empty vector and the metadata route with one counter.
func rangeUpstream(t *testing.T) *upstream {
	return newUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasSuffix(r.URL.Path, "/metadata"):
			reply(w, http.StatusOK, `{"status":"success","data":{"http_requests_total":[{"type":"counter","help":"","unit":""}]}}`)
		case strings.HasSuffix(r.URL.Path, "/query_range"):
			reply(w, http.StatusOK, `{"status":"success","data":{"resultType":"matrix","result":[]}}`)
		default:
			reply(w, http.StatusOK, emptyVector)
		}
	})
}

// previewResult is what the preview route answered: its planned query and step, or its refusal.
type previewResult struct {
	status   int
	query    string
	stepMs   int64
	pointers []string
	keys     []string
}

// draftOf is the preview draft of s: the members AlertRulePreviewDraft takes.
func draftOf(s rulespec.Rule) map[string]any {
	d := map[string]any{"kind": s.Kind, "queries": s.Queries, "condition": map[string]any{"ref": *s.Condition.Ref},
		"interval": s.Interval}
	if s.Vars != nil {
		d["vars"] = s.Vars
	}
	if s.VarAll != nil {
		d["varAll"] = s.VarAll
	}
	if s.Filters != nil {
		d["filters"] = s.Filters
	}
	if s.FanOut != nil {
		d["fanOut"] = s.FanOut
	}
	return d
}

func postPreview(t *testing.T, h http.Handler, s rulespec.Rule) previewResult {
	t.Helper()
	body := map[string]any{"draft": draftOf(s), "from": tick.UnixMilli() - 3_600_000, "to": tick.UnixMilli()}
	b, err := json.Marshal(body)
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodPost, previewPath, strings.NewReader(string(b)))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	var doc struct {
		Planned *struct {
			Query  string `json:"query"`
			StepMs int64  `json:"stepMs"`
		} `json:"planned"`
		Error *struct {
			Fields []struct {
				Pointer    string `json:"pointer"`
				MessageKey string `json:"message_key"`
			} `json:"fields"`
		} `json:"error"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &doc); err != nil {
		t.Fatalf("preview: %d %q: %v", rec.Code, rec.Body.String(), err)
	}
	out := previewResult{status: rec.Code}
	if doc.Planned != nil {
		out.query, out.stepMs = doc.Planned.Query, doc.Planned.StepMs
	}
	if doc.Error != nil {
		for _, f := range doc.Error.Fields {
			out.pointers = append(out.pointers, f.Pointer)
			out.keys = append(out.keys, f.MessageKey)
		}
	}
	return out
}

// unit:rule-preview-plan-parity (#528 §3.6 step 5, ALR-099): the preview route plans a draft as the
// evaluator plans the saved rule (Source.Plan): bound variables, a fan-out over values and over
// All, the rate rewrite of a bare counter (auto and off), LogQL, and the refusal of $__range.
func TestRulePreviewPlanParity(t *testing.T) {
	u := rangeUpstream(t)
	h := panelGateway(u.URL, nil, counterTypes)
	src, _ := source(counterTypes)
	all := "prod-.+"
	type tc struct {
		name    string
		rule    rulespec.Rule
		contain string // a part of the planned text, "" for none
	}
	bound := spec("promql", `sum(up{service=~"$service"})`)
	bound.Vars = map[string][]string{"service": {"a"}}
	fan := spec("promql", `x{service="$service"}`)
	fan.Vars = map[string][]string{"service": {"x"}}
	fan.FanOut = &rulespec.FanOut{Variable: "service", Label: "service", Values: []string{"a", "b"}}
	fanAll := spec("promql", `x{service="$service"}`)
	fanAll.Vars = map[string][]string{"service": {"x"}}
	fanAll.FanOut = &rulespec.FanOut{Variable: "service", Label: "service", Values: []string{}, AllValue: &all}
	rateAuto := spec("promql", `http_requests_total`)
	rateAuto.Queries[0].Rate = ptr("auto")
	rateOff := spec("promql", `http_requests_total`)
	rateOff.Queries[0].Rate = ptr("off")
	logs := spec("logql", `sum(count_over_time({app="checkout"}[1m]))`)
	for _, c := range []tc{
		{"bound [a]", bound, ""},
		{"fan-out [a,b]", fan, `=~"(?-i:(?:a|b))"`},
		{"fan-out All", fanAll, `=~"`},
		{"rate auto", rateAuto, `rate(http_requests_total[`},
		{"rate off", rateOff, ""},
		{"logql", logs, "count_over_time"},
	} {
		p, err := src.Plan(ctxWithin(t, 5e9), ruleOf(t, c.rule, u.URL))
		if err != nil {
			t.Fatalf("%s: Plan: %v", c.name, err)
		}
		got := postPreview(t, h, c.rule)
		if got.status != http.StatusOK || got.query != p.Query || got.stepMs != p.StepMs {
			t.Errorf("%s: preview %d %q @%d (%v), want the tick's %q @%d", c.name, got.status, got.query, got.stepMs, got.keys, p.Query, p.StepMs)
		}
		if c.contain != "" && !strings.Contains(got.query, c.contain) {
			t.Errorf("%s: planned %q lacks %q", c.name, got.query, c.contain)
		}
	}
	if q := postPreview(t, h, rateOff).query; q != "http_requests_total" {
		t.Errorf("rate off: planned %q, want the bare text", q)
	}
	window := spec("promql", `sum(rate(x[$__range]))`)
	_, err := src.Plan(ctxWithin(t, 5e9), ruleOf(t, window, u.URL))
	var pe *pdbsource.PlanError
	if !errors.As(err, &pe) || pe.Key != "query.no_window" {
		t.Errorf("$__range: Plan %v, want query.no_window", err)
	}
	got := postPreview(t, h, window)
	if got.status != http.StatusBadRequest || len(got.keys) != 1 || got.keys[0] != "query.no_window" || got.pointers[0] != "/draft/queries/0/text" {
		t.Errorf("$__range: preview %d %v %v, want 400 /draft/queries/0/text query.no_window", got.status, got.pointers, got.keys)
	}
}

// logRecords is the pulsusdb call records of a JSON log: route and class.
type logRecords struct {
	mu  sync.Mutex
	buf strings.Builder
}

func (l *logRecords) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.buf.Write(p)
}

// calls are the (route, class) pairs of the client's call records so far.
func (l *logRecords) calls(t *testing.T) [][2]string {
	t.Helper()
	l.mu.Lock()
	defer l.mu.Unlock()
	var out [][2]string
	sc := bufio.NewScanner(strings.NewReader(l.buf.String()))
	for sc.Scan() {
		var r struct {
			Msg   string `json:"msg"`
			Route string `json:"route"`
			Class string `json:"class"`
		}
		if err := json.Unmarshal(sc.Bytes(), &r); err != nil {
			t.Fatal(err)
		}
		if r.Msg == "pulsusdb" {
			out = append(out, [2]string{r.Route, r.Class})
		}
	}
	return out
}

// preview priority (#528 §3.6 steps 5 and 7, T16-010): with a cold type cache the preview's
// metadata and range reads run in the interactive class; a tick of the same rule on the evaluator's
// source reads in the alerting class.
func TestRulePreviewPriority(t *testing.T) {
	u := rangeUpstream(t)
	logs := &logRecords{}
	c := pulsusdb.New(pulsusdb.Options{Logger: slog.New(slog.NewJSONHandler(logs, &slog.HandlerOptions{Level: slog.LevelDebug}))})
	// nil types: the gateway's own cold cache over the metadata route.
	h := panelGateway(u.URL, c, nil)
	// A bare selector without the _total suffix: its plan reads the metric types.
	s := spec("promql", `http_requests`)
	if got := postPreview(t, h, s); got.status != http.StatusOK {
		t.Fatalf("preview: %d %v", got.status, got.keys)
	}
	preview := logs.calls(t)
	want := [][2]string{{"metadata", "interactive"}, {"query_range", "interactive"}}
	if len(preview) != 2 || preview[0] != want[0] || preview[1] != want[1] {
		t.Errorf("preview calls %v, want %v", preview, want)
	}
	src := pdbsource.New(pdbsource.Options{PulsusDB: c, Types: promplan.NewTypesCache(promplan.MetadataFetch(c), promplan.CacheOptions{})})
	if _, err := src.Eval(ctxWithin(t, 5e9), ruleOf(t, s, u.URL), tick); err != nil {
		t.Fatalf("tick: %v", err)
	}
	for _, call := range logs.calls(t)[len(preview):] {
		if call[1] != "alerting" {
			t.Errorf("tick call %v, want the alerting class", call)
		}
	}
}
