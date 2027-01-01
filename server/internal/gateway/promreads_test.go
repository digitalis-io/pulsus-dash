package gateway

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"net/http"
	"net/http/httptest"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	promplan "github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/prom"
)

const (
	startMetrics = "/api/dash/v1/prom/start?tenant=demo&want=metrics"
	startLabels  = "/api/dash/v1/prom/start?tenant=demo&want=labels"
	listsPath    = "/api/dash/v1/prom/lists?tenant=demo"
	headsPath    = "/api/dash/v1/prom/label-heads?tenant=demo"
	searchPath   = "/api/dash/v1/prom/values?tenant=demo"
	facetsPath   = "/api/dash/v1/prom/facets?tenant=demo"
	joinsPath    = "/api/dash/v1/prom/joins?tenant=demo"
	previewsPath = "/api/dash/v1/prom/previews?tenant=demo"
	labelsCall   = "/api/v1/labels"
	namesCall    = "/api/v1/label/__name__/values"
	metaCall     = "/api/v1/metadata"
	countsCall   = "/api/v1/status/tsdb"
	seriesCall   = "/api/v1/series"
	rangeCall    = "/api/v1/query_range"
)

// promSource is a database of series that answers matchers as the language has them.
type promSource struct {
	series []map[string]string
	meta   string                              // the data of the metadata
	fails  func(path string, match string) int // a status; nil: never
	hold   func(path string) <-chan struct{}   // nil: at once
	warn   atomic.Bool                         // every answer says that it is only a part
	warnOn atomic.Value                        // or that of one path
	counts map[string]int                      // of series, instead of those there are
	until  int64                               // seconds; the last sample of every series. 0: no end
	// lingers is how much later it notices that the one who asked has gone.
	lingers time.Duration
}

func (s *promSource) serve(w http.ResponseWriter, r *http.Request) {
	if s.hold != nil {
		if c := s.hold(r.URL.Path); c != nil {
			select {
			case <-c:
			case <-r.Context().Done():
				time.Sleep(s.lingers)
				return
			}
		}
	}
	w.Header().Set("Content-Type", "application/json")
	refuse := func(code int, why string) {
		w.WriteHeader(code)
		_, _ = fmt.Fprintf(w, `{"status":"error","errorType":"x","error":%q}`, why) // #nosec G705 -- JSON, for a test
	}
	if s.fails != nil {
		if code := s.fails(r.URL.Path, strings.Join(r.Form["match[]"], " ")); code != 0 {
			refuse(code, "private words")
			return
		}
	}
	partial := s.warn.Load() || s.warnOn.Load() == r.URL.Path
	answer := func(v any, cut bool) {
		b, _ := json.Marshal(v)
		warnings := "[]"
		switch {
		case partial:
			warnings = `["a part of the data is missing"]`
		case cut:
			warnings = `["results truncated due to limit"]`
		}
		_, _ = fmt.Fprintf(w, `{"status":"success","data":%s,"truncated":%v,"warnings":%s}`, b, cut, warnings)
	}
	found := []map[string]string{}
	if ms := r.Form["match[]"]; len(ms) == 0 {
		found = s.series
	} else {
		seen := map[int]bool{}
		for _, m := range ms {
			sel, ok := selectorOf(m)
			if !ok {
				refuse(400, "not a selector")
				return
			}
			for i, x := range s.series {
				ok := !seen[i]
				for _, m := range sel {
					ok = ok && m.of(x[m.label])
				}
				if ok {
					seen[i] = true
					found = append(found, x)
				}
			}
		}
	}
	limit, _ := strconv.Atoi(r.Form.Get("limit"))
	cutTo := func(vs []string) ([]string, bool) {
		slices.Sort(vs)
		vs = slices.Compact(vs)
		return vs[:min(limit, len(vs))], len(vs) > limit
	}
	out := []string{}
	switch path := r.URL.Path; path {
	case labelsCall:
		for _, x := range found {
			for n := range x {
				out = append(out, n)
			}
		}
		answer(cutTo(out))
	case seriesCall:
		answer(found[:min(limit, len(found))], len(found) > limit)
	case metaCall:
		answer(json.RawMessage(`{`+s.meta+`}`), false)
	case rangeCall:
		s.draw(r, refuse, answer)
	case countsCall:
		n := map[string]int{}
		for _, x := range s.series {
			n[x["__name__"]]++
		}
		maps.Copy(n, s.counts)
		var list []string
		for name, k := range n {
			list = append(list, fmt.Sprintf(`{"name":%q,"value":%d}`, name, k))
		}
		answer(json.RawMessage(fmt.Sprintf(`{"headStats":{"numSeries":%d},"seriesCountByMetricName":[%s]}`, len(s.series), strings.Join(list, ","))), false)
	default:
		label := strings.TrimSuffix(strings.TrimPrefix(path, "/api/v1/label/"), "/values")
		for _, x := range found {
			if v := x[label]; v != "" {
				out = append(out, v)
			}
		}
		answer(cutTo(out))
	}
}

var sentPreview = regexp.MustCompile(`^label_replace\((?:sum\(rate\((\{.*\})\[\w+\]\)\)|avg\((\{.*\})\)), "([a-z_]+)", "(\d+)", "", ""\)$`)

// draw answers a query of small charts: at each point the number of series that match.
func (s *promSource) draw(r *http.Request, refuse func(int, string), answer func(any, bool)) {
	start, _ := strconv.ParseFloat(r.Form.Get("start"), 64)
	end, _ := strconv.ParseFloat(r.Form.Get("end"), 64)
	step, _ := strconv.ParseFloat(r.Form.Get("step"), 64)
	type series struct {
		Metric map[string]string `json:"metric"`
		Values [][2]any          `json:"values"`
	}
	result := []series{}
	for part := range strings.SplitSeq(r.Form.Get("query"), " or ") {
		m := sentPreview.FindStringSubmatch(part)
		if m == nil {
			refuse(400, "not a small chart: "+part)
			return
		}
		sel, ok := selectorOf(m[1] + m[2])
		if !ok {
			refuse(400, "not a selector")
			return
		}
		n := 0
		for _, x := range s.series {
			fits := true
			for _, m := range sel {
				fits = fits && m.of(x[m.label])
			}
			if fits {
				n++
			}
		}
		x := series{Metric: map[string]string{m[3]: m[4]}}
		for t := start; n > 0 && t <= end && (s.until == 0 || t <= float64(s.until)); t += step {
			x.Values = append(x.Values, [2]any{t, strconv.Itoa(n)})
		}
		if len(x.Values) > 0 {
			result = append(result, x)
		}
	}
	answer(map[string]any{"resultType": "matrix", "result": result}, false)
}

type sentMatcher struct {
	label string
	of    func(string) bool
}

var sentMatchers = regexp.MustCompile(`([A-Za-z_][A-Za-z0-9_]*)(=~|!~|!=|=)("(?:[^"\\]|\\.)*")[,}]`)

// selectorOf reads a selector that the server has written. As in the language, one that nothing narrows is refused.
func selectorOf(text string) (out []sentMatcher, ok bool) {
	size, narrows := 1, false
	for _, m := range sentMatchers.FindAllStringSubmatch(text, -1) {
		size += len(m[0])
		v, err := strconv.Unquote(m[3])
		if err != nil {
			return nil, false
		}
		of := func(x string) bool { return x == v }
		if strings.HasSuffix(m[2], "~") {
			of = regexp.MustCompile("^(?:" + v + ")$").MatchString
		}
		if yes := of; m[2][0] == '!' {
			of = func(x string) bool { return !yes(x) }
		}
		out, narrows = append(out, sentMatcher{m[1], of}), narrows || !of("")
	}
	return out, narrows && size == len(text)
}

func (s *promSource) add(name string, labels ...string) *promSource {
	x := map[string]string{"__name__": name}
	for l := range slices.Chunk(labels, 2) {
		x[l[0]] = l[1]
	}
	s.series = append(s.series, x)
	return s
}

// promVisit is the routes over a source, with a clock of its own.
type promVisit struct {
	t       *testing.T
	a       *analysisRoutes
	u       *logUpstream
	src     *promSource
	sent    callCount
	clock   atomic.Int64
	binding core.TenantBinding
	scope   core.DataScope
	token   uuid.UUID
	who     string
}

func visitProm(t *testing.T, src *promSource, o pulsusdb.Options) *promVisit {
	t.Helper()
	v := &promVisit{t: t, src: src, u: newLogUpstream(t, src.serve), scope: core.FullTenantScope(), who: "local", sent: callCount{next: &http.Transport{}}}
	o.Transport = &v.sent
	v.clock.Store(toMs + 60_000)
	v.binding = core.TenantBinding{OrgID: pdbOrg, ID: demoBindingID, Slug: "demo", DatasourceURL: v.u.URL, Kind: "pulsusdb"}
	v.a = analysisServer(v.u.URL, o)
	v.a.q.d.Now = func() time.Time { return time.UnixMilli(v.clock.Load()) }
	v.a.q.d.Bootstrap = func(context.Context) (core.BootstrapView, error) {
		return core.BootstrapView{Org: core.Org{ID: pdbOrg}, Bindings: []core.TenantBinding{v.binding}}, nil
	}
	return v
}

func (v *promVisit) later(d time.Duration) { v.clock.Add(d.Milliseconds()) }

func (v *promVisit) ask(ctx context.Context, path, body string) *httptest.ResponseRecorder {
	route, _, _ := strings.Cut(path, "?")
	h := map[string]http.HandlerFunc{"start": v.a.prom.serveStart, "lists": v.a.prom.serveLists, "label-heads": v.a.prom.serveLabelHeads,
		"values": v.a.prom.serveValues, "facets": v.a.prom.serveFacets, "joins": v.a.prom.serveJoins, "previews": v.a.prom.servePreviews, "names": v.a.prom.serveNames}[route[strings.LastIndex(route, "/")+1:]]
	w := httptest.NewRecorder()
	h(w, v.request(path, body).WithContext(context.WithValue(ctx, requestCtxKey{}, v.caller())))
	return w
}

func (v *promVisit) caller() *core.RequestCtx {
	rc := &core.RequestCtx{Principal: core.Principal{ID: v.who, Role: "viewer"}, Scope: v.scope}
	rc.Actor.Token = v.token
	return rc
}

func (v *promVisit) request(path, body string) *http.Request {
	r := httptest.NewRequest("POST", path, strings.NewReader(body))
	return r.WithContext(context.WithValue(r.Context(), requestCtxKey{}, v.caller()))
}

// calls are the paths read since the last reset, in order.
func (v *promVisit) calls() (out []string) {
	for _, r := range v.u.requests() {
		out = append(out, r.Path)
	}
	return out
}

func sel(matchers, more string) string {
	return fmt.Sprintf(`{"matchers":[%s],"from":%d,"to":%d%s}`, matchers, fromMs, toMs, more)
}

func askProm[T any](v *promVisit, path, body string) T {
	v.t.Helper()
	return getJSON[T](v.t, v.ask(context.Background(), path, body))
}

func names[T any](xs []T, f func(T) string) string {
	var out []string
	for _, x := range xs {
		out = append(out, f(x))
	}
	return strings.Join(out, " ")
}

func metricNames(m api.PromStartMetrics) string {
	return names(m.Metrics, func(x api.PromStartMetric) string { return x.Name })
}

func boardQueries(qs ...core.BoardQuery) func(context.Context, core.OrgID) ([]core.BoardQuery, error) {
	return func(context.Context, core.OrgID) ([]core.BoardQuery, error) { return qs, nil }
}

// itest:prom-start (T07-036).
func TestPromStart(t *testing.T) {
	src := &promSource{meta: `"a_total":[{"type":"counter","help":"` + strings.Repeat("é", 200) + `","unit":"s"}],"h":[{"type":"histogram","help":"H","unit":""}],"g":[{"type":"gauge","help":"","unit":""}],"o":[{"type":"info","help":"","unit":""}]`}
	src.add("a_total", "x", "1", "y", "1").add("a_total", "x", "2", "y", "1").add("h_bucket", "le", "1", "x", "1").add("h_count", "x", "1").
		add("g", "z", "1").add("o", "z", "1").add("q_total").add("q_bucket").add("u", "w", "1")
	v := visitProm(t, src, pulsusdb.Options{})
	v.a.q.d.BoardQueries = boardQueries(core.BoardQuery{Text: `sum by (y) (rate(h_bucket{x="$v"}[$__rate_interval]))`, Uses: 2}, core.BoardQuery{Text: `g + u{w="1"}`, Uses: 3},
		core.BoardQuery{Text: `g`, Uses: 1}, core.BoardQuery{Text: `not a ( query`, Uses: 9})
	m := askProm[api.PromStartMetrics](v, startMetrics, "")
	if got := metricNames(m); got != "g u h_bucket a_total h_count o q_bucket q_total" || len(m.Missing) != 0 || m.AsOf != v.clock.Load() {
		t.Errorf("%s %+v", got, m)
	}
	kinds := names(m.Metrics, func(x api.PromStartMetric) string {
		return fmt.Sprintf("%s:%s:%d:%d", x.Name, x.Type, *x.Series, x.Uses)
	})
	if kinds != "g:gauge:1:4 u:unknown:1:3 h_bucket:histogram:1:2 a_total:counter:2:0 h_count:counter:1:0 o:unknown:1:0 q_bucket:histogram:1:0 q_total:counter:1:0" {
		t.Error(kinds)
	}
	if a, h := m.Metrics[3], m.Metrics[2]; a.Help != strings.Repeat("é", 150) || a.Unit != "s" || h.Help != "H" {
		t.Errorf("%+v %+v", a, h)
	}
	if calls := v.calls(); len(calls) != 3 || slices.Contains(calls, labelsCall) {
		t.Errorf("read %v", calls)
	}
	l := askProm[api.PromStartLabels](v, startLabels, "")
	if got := names(l.Labels, func(x api.PromStartLabel) string { return fmt.Sprintf("%s:%d:%d", x.Name, x.Uses, x.Metrics) }); got != "w:3:1 x:2:3 y:2:1 z:0:2 le:0:1" ||
		l.Sampled != 8 || len(l.Missing) != 0 {
		t.Errorf("%s %+v", got, l)
	}
	if calls := v.calls(); len(calls) != 5 || !slices.Contains(calls, seriesCall) { // the names and counts are there
		t.Errorf("read %v", calls)
	}
	askProm[api.PromStartMetrics](v, startMetrics, "")
	askProm[api.PromStartLabels](v, startLabels, "")
	if n := len(v.calls()); n != 5 {
		t.Errorf("%d reads in all", n)
	}
	wantError(t, "want", v.ask(context.Background(), "/api/dash/v1/prom/start?tenant=demo", ""), 400, "invalid", "/want", "field.range")
	wantError(t, "tenant", v.ask(context.Background(), "/api/dash/v1/prom/start?want=labels", ""), 400, "invalid", "", "tenant.invalid")
}

// The sample is one read of 150 small metrics, evenly over the names; none has over 20 series, or a reserved name.
func TestPromStartSample(t *testing.T) {
	src := &promSource{}
	for i := range 200 {
		src.add(fmt.Sprintf("m%03d", i), "x", "1")
	}
	for i := range 21 {
		src.add("large", "big", strconv.Itoa(i))
	}
	src.add("ALERTS", "alertname", "a")
	v := visitProm(t, src, pulsusdb.Options{})
	l := askProm[api.PromStartLabels](v, startLabels, "")
	if l.Sampled != 150 || l.Labels[0] != (api.PromStartLabel{Name: "x", Metrics: 150}) {
		t.Errorf("%+v", l)
	}
	n := 0
	for _, r := range v.u.requests() {
		if r.Path == seriesCall {
			n++
			ms := r.Form["match[]"]
			if len(ms) != 150 || ms[0] != `{__name__="m000"}` || ms[149] != `{__name__="m198"}` {
				t.Errorf("%d: %v", len(ms), ms)
			}
		}
	}
	if n != 1 {
		t.Errorf("%d reads", n)
	}
	// Without uses, since nobody gave any.
	if len(l.Missing) != 1 || l.Missing[0] != "uses" {
		t.Errorf("%v", l.Missing)
	}
}

// Metrics never wait for the labels, though both are read at once.
func TestPromStartMetricsDontWaitForLabels(t *testing.T) {
	hold := make(chan struct{})
	src := (&promSource{hold: func(path string) <-chan struct{} {
		if path == labelsCall {
			return hold
		}
		return nil
	}}).add("a", "x", "1")
	v := visitProm(t, src, pulsusdb.Options{})
	done := make(chan int)
	go func() { done <- v.ask(context.Background(), startLabels, "").Code }()
	eventually(t, "the labels are read", func() bool { return slices.Contains(v.calls(), labelsCall) })
	if m := askProm[api.PromStartMetrics](v, startMetrics, ""); len(m.Metrics) != 1 {
		t.Errorf("%+v", m)
	}
	close(hold)
	if c := <-done; c != 200 {
		t.Error(c)
	}
}

// itest:prom-start: ten minutes fresh, then the old answer at once and one renewal, which needs nobody who waits; after
// an hour the caller waits.
func TestPromStartRenewal(t *testing.T) {
	var held atomic.Pointer[chan struct{}]
	var failing atomic.Bool
	src := (&promSource{hold: func(string) <-chan struct{} {
		if c := held.Load(); c != nil {
			return *c
		}
		return nil
	}, fails: func(path, _ string) int {
		if failing.Load() && path == namesCall {
			return 503
		}
		return 0
	}}).add("a")
	v := visitProm(t, src, pulsusdb.Options{})
	v.a.q.d.BoardQueries = boardQueries()
	ask := func() string { v.t.Helper(); return metricNames(askProm[api.PromStartMetrics](v, startMetrics, "")) }
	ask()
	src.add("b")
	v.later(promStartFresh - time.Second)
	if got := ask(); got != "a" || len(v.calls()) != 3 {
		t.Errorf("%s, %d reads", got, len(v.calls()))
	}
	v.later(2 * time.Second)
	c := make(chan struct{})
	held.Store(&c)
	ctx, leave := context.WithCancel(context.Background())
	for range 3 {
		if rec := v.ask(ctx, startMetrics, ""); metricNames(getJSON[api.PromStartMetrics](t, rec)) != "a" {
			t.Error(rec.Body)
		}
	}
	leave() // the renewal goes on
	eventually(t, "it is read anew", func() bool { return len(v.calls()) >= 5 })
	held.Store(nil)
	close(c)
	eventually(t, "the new answer", func() bool { return ask() == "a b" })
	if n := len(v.calls()); n != 6 {
		t.Errorf("%d reads for one renewal", n)
	}
	// A renewal that fails leaves the old one, and isn't tried at each visit.
	failing.Store(true)
	src.add("c")
	v.later(promStartFresh + time.Second)
	v.u.reset()
	ask()
	eventually(t, "it has failed", func() bool { return len(v.calls()) > 0 && v.a.flights.waitingFor() == 0 })
	n := len(v.calls())
	for range 5 {
		if got := ask(); got != "a b" {
			t.Error(got)
		}
	}
	time.Sleep(20 * time.Millisecond)
	if again := len(v.calls()); again != n {
		t.Errorf("%d reads, then %d", n, again)
	}
	v.later(promStartOldest)
	if rec := v.ask(context.Background(), startMetrics, ""); rec.Code != 503 && rec.Code != 502 {
		t.Errorf("after an hour: %d %s", rec.Code, rec.Body)
	}
	failing.Store(false)
	if got := ask(); got != "a b c" {
		t.Error(got)
	}
}

// itest:prom-start-bare-gauge (T07-036): a source calls everything it knows nothing about a gauge: without help and unit that says nothing, and the ending of the
// name decides, or the base name's entry. Where they don't tell, it stays a gauge.
func TestPromStartBareGauge(t *testing.T) {
	bare := func(n string) string { return `"` + n + `":[{"type":"gauge","help":"","unit":""}]` }
	meta := []string{bare("b_total"), bare("b_bucket"), bare("b_count"), bare("g"), bare("f"), bare("s_sum"), bare("s_count"),
		`"s":[{"type":"summary","help":"S","unit":""}]`, `"help_total":[{"type":"gauge","help":"Goes up and down","unit":""}]`, `"unit_total":[{"type":"gauge","help":"","unit":"bytes"}]`}
	src := &promSource{meta: strings.Join(meta, ",")}
	for _, n := range []string{"b_total", "b_bucket", "b_count", "g", "f_total", "s_sum", "s_count", "help_total", "unit_total"} {
		src.add(n, "x", "1")
	}
	v := visitProm(t, src, pulsusdb.Options{})
	v.a.q.d.BoardQueries = boardQueries()
	m := askProm[api.PromStartMetrics](v, startMetrics, "")
	got := names(m.Metrics, func(x api.PromStartMetric) string { return x.Name + ":" + string(x.Type) })
	if got != "b_bucket:histogram b_count:gauge b_total:counter f_total:counter g:gauge help_total:gauge s_count:counter s_sum:counter unit_total:gauge" {
		t.Error(got)
	}
	if help := m.Metrics[6].Help; help != "S" {
		t.Errorf("%q", help)
	}
}

// What can't be read is said, and tried again soon; a whole answer isn't replaced by such a one.
func TestPromStartInParts(t *testing.T) {
	var fail atomic.Value
	fail.Store(metaCall + countsCall)
	src := (&promSource{fails: func(path, _ string) int {
		if strings.Contains(fail.Load().(string), path) {
			return 422
		}
		return 0
	}, meta: `"a_total":[{"type":"gauge","help":"H"}]`}).add("a_total", "x", "1")
	v := visitProm(t, src, pulsusdb.Options{})
	v.a.q.d.BoardQueries = func(context.Context, core.OrgID) ([]core.BoardQuery, error) { return nil, errors.New("private words") }
	m := askProm[api.PromStartMetrics](v, startMetrics, "")
	if fmt.Sprint(m.Missing) != "[types series uses]" || m.Metrics[0].Type != "counter" || m.Metrics[0].Series != nil {
		t.Errorf("%+v", m)
	}
	l := askProm[api.PromStartLabels](v, startLabels, "")
	if fmt.Sprint(l.Missing) != "[sample uses]" || l.Sampled != 0 || len(l.Labels) != 1 {
		t.Errorf("%+v", l)
	}
	fail.Store("")
	v.a.q.d.BoardQueries = boardQueries()
	v.later(promPartialAge)
	if m = askProm[api.PromStartMetrics](v, startMetrics, ""); len(m.Missing) != 0 || m.Metrics[0].Type != "gauge" {
		t.Errorf("%+v", m)
	}
	fail.Store(metaCall)
	v.later(promStartFresh)
	v.u.reset()
	askProm[api.PromStartMetrics](v, startMetrics, "")
	eventually(t, "it is read anew", func() bool { return slices.Contains(v.calls(), metaCall) && v.a.flights.waitingFor() == 0 })
	if m = askProm[api.PromStartMetrics](v, startMetrics, ""); len(m.Missing) != 0 {
		t.Errorf("%+v", m)
	}
}

// itest:prom-start-private, the half without Postgres: no kept answer crosses a tenant, a scope or the kind of access,
// on any route; two people of a tenant share it.
func TestPromReadsKeepTenantsApart(t *testing.T) {
	src := (&promSource{}).add("a", "x", "1").add("b", "x", "2", "y", "3").add("b_info", "x", "1", "n", "2")
	for name, c := range map[string][2]string{
		"metrics": {startMetrics, ""}, "labels": {startLabels, ""},
		"names": {listsPath, sel(`{"label":"x","op":"=","value":"1"}`, `,"want":"names"`)}, "label names": {listsPath, sel("", `,"want":"labels"`)},
		"heads":              {headsPath, sel("", `,"labels":["x","y"]`)},
		"names of the lists": {listNamesPath, sel("", `,"lang":"promql","what":"metrics"`)},
		"value":              {searchPath, sel("", `,"label":"x","contains":"1"`)}, "values": {searchPath, sel("", `,"contains":"1"`)},
		"facets": {facetsPath, sel("", `,"metric":"a"`)}, "joins": {joinsPath, sel("", `,"metric":"a","with":{"metric":"b"}`)},
		"lenders": {joinsPath, sel("", `,"metric":"a"`)}, "previews": {previewsPath, sel("", `,"names":["a","b"]`)},
	} {
		t.Run(name, func(t *testing.T) {
			v := visitProm(t, src, pulsusdb.Options{})
			reads := func() int {
				v.u.reset()
				if rec := v.ask(context.Background(), c[0], c[1]); rec.Code != 200 {
					t.Fatalf("%d %s", rec.Code, rec.Body)
				}
				return len(v.calls())
			}
			first := reads()
			v.who = "somebody-else"
			if n := reads(); first == 0 || n != 0 {
				t.Errorf("%d reads, another person of the tenant: %d", first, n)
			}
			v.token = uuid.New()
			if n := reads(); n != first {
				t.Errorf("a program: %d", n)
			}
			v.token = uuid.Nil
			v.binding.ID = uuid.New()
			if n := reads(); n != first {
				t.Errorf("another tenant: %d", n)
			}
			v.binding.ScopeOrgID = "b"
			if n := reads(); n != first {
				t.Errorf("another organisation at the source: %d", n)
			}
			v.binding.ScopeSeq++
			if n := reads(); n != first {
				t.Errorf("after a change of access: %d", n)
			}
			v.scope = core.DataScope{}
			v.u.reset()
			if rec := v.ask(context.Background(), c[0], c[1]); rec.Code != 403 || len(v.calls()) != 0 {
				t.Errorf("no full scope: %d, %d reads", rec.Code, len(v.calls()))
			}
		})
	}
}

// The boards asked for are those of the asker's organisation.
func TestPromStartAsksForItsOwnBoards(t *testing.T) {
	v := visitProm(t, (&promSource{}).add("a"), pulsusdb.Options{})
	v.a.q.d.BoardQueries = func(_ context.Context, org core.OrgID) ([]core.BoardQuery, error) {
		if org != pdbOrg {
			t.Errorf("the boards of %v", org)
		}
		return []core.BoardQuery{{Text: "a", Uses: 1}}, nil
	}
	if m := askProm[api.PromStartMetrics](v, startMetrics, ""); m.Metrics[0].Uses != 1 {
		t.Errorf("%+v", m)
	}
}

// itest:prom-lists.
func TestPromLists(t *testing.T) {
	src := (&promSource{}).add("mem_a", "x", "1", "y", "1").add("cpu_MEM", "x", "1", "z", "1").add("disk", "x", "2").add("a.b", "x", "1")
	v := visitProm(t, src, pulsusdb.Options{})
	ask := func(matchers, more string) string {
		t.Helper()
		out := askProm[api.PromListsResponse](v, listsPath, sel(matchers, more))
		if out.AsOf != v.clock.Load() || out.Completeness.Truncated {
			t.Errorf("%+v", out)
		}
		return strings.Join(out.Names, " ")
	}
	x1 := `{"label":"x","op":"=","value":"1"}`
	for _, c := range []struct{ matchers, more, want, match string }{
		{"", `,"want":"names"`, "a.b cpu_MEM disk mem_a", ""},
		{x1, `,"want":"names"`, "a.b cpu_MEM mem_a", `{x="1"}`},
		{x1, `,"want":"labels"`, "x y z", `{x="1"}`},
		{x1, `,"want":"labels","contains":"Y"`, "y", ""},
		{`{"label":"x","op":"!=","value":"1"}`, `,"want":"names"`, "disk", `{x!="1",__name__!=""}`},
		{`{"label":"x","op":"=~","value":"2|3"}`, `,"want":"names","filters":[{"name":"x","value":"2"}]`, "disk", `{x=~"2|3",x="2"}`},
	} {
		v.u.reset()
		if got := ask(c.matchers, c.more); got != c.want {
			t.Errorf("%s %s: %s", c.matchers, c.more, got)
		}
		if reqs := v.u.requests(); c.match != "" && (len(reqs) != 1 || reqs[0].Form.Get("match[]") != c.match) {
			t.Errorf("%s: %+v", c.matchers, reqs)
		}
	}
	// A part of a name is looked for in the list that is there, any case, its signs being plain.
	v.u.reset()
	for contains, want := range map[string]string{"mem": "cpu_MEM mem_a", "a.b": "a.b", "nothing": ""} {
		if got := ask(x1, fmt.Sprintf(`,"want":"names","contains":%q`, contains)); got != want {
			t.Errorf("%s: %s", contains, got)
		}
	}
	if n := len(v.calls()); n != 0 {
		t.Errorf("%d reads", n)
	}
	v.later(promListAge)
	ask(x1, `,"want":"names"`)
	if n := len(v.calls()); n != 1 {
		t.Errorf("after five minutes %d reads", n)
	}
}

// Of more names than are read at once, a part of one is found by the database.
func TestPromListsBehindTheCut(t *testing.T) {
	src := &promSource{}
	for i := range maxLimit + 1 {
		src.add(fmt.Sprintf("a%05d", i))
	}
	src.add("z_mem")
	v := visitProm(t, src, pulsusdb.Options{})
	if out := askProm[api.PromListsResponse](v, listsPath, sel("", `,"want":"names"`)); !out.Completeness.Truncated || len(out.Names) != maxLimit {
		t.Errorf("%d %+v", len(out.Names), out.Completeness)
	}
	out := askProm[api.PromListsResponse](v, listsPath, sel("", `,"want":"names","contains":"MEM"`))
	if len(out.Names) != 1 || out.Completeness.Truncated || len(v.calls()) != 2 {
		t.Errorf("%+v, %d reads", out, len(v.calls()))
	}
}

// itest:prom-read-key: the times go to a grid, so those who come a little later share the read.
func TestPromReadKey(t *testing.T) {
	v := visitProm(t, (&promSource{}).add("a", "x", "1"), pulsusdb.Options{})
	at := func(from, to int64) (string, int) {
		v.u.reset()
		askProm[api.PromListsResponse](v, listsPath, fmt.Sprintf(`{"from":%d,"to":%d,"want":"labels"}`, from, to))
		reqs := v.u.requests()
		if len(reqs) == 0 {
			return "", 0
		}
		return reqs[0].Form.Get("start") + " " + reqs[0].Form.Get("end"), len(reqs)
	}
	const hour = int64(3_600_000)
	base := int64(1_767_225_600_000) // a whole day
	for _, c := range []struct{ length, grid int64 }{{hour, 300_000}, {6 * hour, 300_000}, {6*hour + 1, 1_800_000}, {24 * hour, 1_800_000}, {24*hour + 1, hour}, {7 * 24 * hour, hour}} {
		from := base + 60_000
		window, n := at(from, from+c.length)
		wantTo := (from + c.length + c.grid - 1) / c.grid * c.grid
		if want := fmt.Sprintf("%d %d", base/1000, wantTo/1000); n != 1 || window != want {
			t.Errorf("%d: %d reads of %s, want %s", c.length, n, window, want)
		}
		if _, n := at(from+7000, from+7000+c.length); n != 0 {
			t.Errorf("%d: 7 s later %d reads", c.length, n)
		}
	}
}

func manyValues(n int) *promSource {
	src := &promSource{}
	for i := range n {
		src.add("a", "x", fmt.Sprintf("v%04d", i), "y", "1")
	}
	return src
}

func foundValues(out api.PromValueSearchResponse) string {
	return names(out.Found, func(f api.PromFoundValue) string { return f.Label + "=" + f.Value })
}

// itest:prom-values, of one label.
func TestPromValuesOfALabel(t *testing.T) {
	src := manyValues(1500).add("b", "x", `a.b|"c`, "y", "2").add("b", "x", "aXb", "y", "1")
	v := visitProm(t, src, pulsusdb.Options{})
	ask := func(matchers, contains, more string) api.PromValueSearchResponse {
		t.Helper()
		q, _ := json.Marshal(contains)
		out := askProm[api.PromValueSearchResponse](v, searchPath, sel(matchers, `,"label":"x","contains":`+string(q)+more))
		if out.Searched != 1 || out.Of != 1 {
			t.Errorf("%+v", out)
		}
		return out
	}
	// A list that was cut is no proof that there is no such value.
	if h := askProm[api.PromLabelHeadsResponse](v, headsPath, sel("", `,"labels":["x"],"values":0`)); !h.Labels[0].Capped || h.Labels[0].Distinct != 1000 {
		t.Errorf("%+v", h)
	}
	v.u.reset()
	if out := ask("", "V1499", ""); foundValues(out) != "x=v1499" || out.More || len(v.calls()) != 1 {
		t.Errorf("%+v %v", out, v.calls())
	}
	if got := v.u.requests()[0].Form.Get("match[]"); got != `{x=~"(?i).*V1499.*"}` {
		t.Error(got)
	}
	if out := ask("", `a.b|"`, ""); foundValues(out) != `x=a.b|"c` {
		t.Errorf("%+v", out)
	}
	if out := ask("", "v", `,"limit":3`); foundValues(out) != "x=v0000 x=v0001 x=v0002" || !out.More {
		t.Errorf("%+v", out)
	}
	// Its own matchers are left out, those of others are not.
	if out := ask(`{"label":"x","op":"=","value":"v0001"}`, "b", ""); foundValues(out) != `x=a.b|"c x=aXb` {
		t.Errorf("%+v", out)
	}
	if out := ask(`{"label":"x","op":"=","value":"v0001"},{"label":"y","op":"!=","value":"1"}`, "b", ""); foundValues(out) != `x=a.b|"c` {
		t.Errorf("%+v", out)
	}
	// A whole list that is there is enough.
	askProm[api.PromLabelHeadsResponse](v, headsPath, sel("", `,"labels":["y"],"values":0`))
	v.u.reset()
	out := askProm[api.PromValueSearchResponse](v, searchPath, sel("", `,"label":"y","contains":"2"`))
	if foundValues(out) != "y=2" || len(v.calls()) != 0 {
		t.Errorf("%+v %v", out, v.calls())
	}
}

// itest:prom-values, all labels: in steps of at most 12 reads, whatever is kept.
func TestPromValuesOfAllLabels(t *testing.T) {
	src := &promSource{}
	for i := range 30 {
		src.add("a", fmt.Sprintf("l%02d", i), "shop-"+strconv.Itoa(i), "own", "1")
	}
	src.add("b", "own", "2x")
	v := visitProm(t, src, pulsusdb.Options{})
	askProm[api.PromLabelHeadsResponse](v, headsPath, sel("", `,"labels":["l29"],"values":0`))
	found := map[string]bool{}
	after, steps := 0, 0
	for {
		v.u.reset()
		out := askProm[api.PromValueSearchResponse](v, searchPath, sel("", fmt.Sprintf(`,"contains":"SHOP","after":%d`, after)))
		steps++
		if n := len(v.calls()); n > 12 {
			t.Errorf("step %d: %d reads", steps, n)
		}
		if out.Of != 31 || out.Searched <= after || steps > 4 {
			t.Fatalf("step %d: %+v", steps, out)
		}
		for _, f := range out.Found {
			found[f.Label] = true
		}
		if after = out.Searched; steps == 1 && !found["l29"] {
			t.Error("the list that is there isn't looked in first")
		}
		if after == out.Of {
			break
		}
	}
	if len(found) != 30 {
		t.Errorf("%d of 30 labels", len(found))
	}
	v.u.reset()
	for after = 0; after < 31; {
		after = askProm[api.PromValueSearchResponse](v, searchPath, sel("", fmt.Sprintf(`,"contains":"p-1","after":%d`, after))).Searched
	}
	if n := len(v.calls()); n != 0 {
		t.Errorf("another word: %d reads", n)
	}
	// For each label its own matcher is left out.
	out := askProm[api.PromValueSearchResponse](v, searchPath, sel(`{"label":"own","op":"=","value":"1"}`, `,"contains":"2X","after":30`))
	if foundValues(out) != "own=2x" || out.Of != 31 {
		t.Errorf("%+v", out)
	}
}

// One label with many matches doesn't hide the others, and one that can't be read doesn't stop the search.
func TestPromValuesShareTheAnswer(t *testing.T) {
	src := manyValues(1500).add("b", "z", "v-z", "bad", "v")
	src.fails = func(path, _ string) int {
		if strings.Contains(path, "/bad/") {
			return 422
		}
		return 0
	}
	v := visitProm(t, src, pulsusdb.Options{})
	out := askProm[api.PromValueSearchResponse](v, searchPath, sel("", `,"contains":"v"`))
	if len(out.Found) != 11 || !out.More || out.Searched != 4 || !out.Completeness.Truncated {
		t.Errorf("%+v", out)
	}
	src.fails = func(string, string) int { return 503 }
	v.later(promListAge)
	if rec := v.ask(context.Background(), searchPath, sel("", `,"contains":"v"`)); rec.Code < 500 || strings.Contains(rec.Body.String(), "private") {
		t.Errorf("%d %s", rec.Code, rec.Body)
	}
}

func headsOf(out api.PromLabelHeadsResponse) string {
	return names(out.Labels, func(l api.PromLabelHead) string {
		return fmt.Sprintf("%s:%d:%v[%s]", l.Name, l.Distinct, l.Capped, names(l.Items, func(x api.PromLabelHeadValue) string {
			if x.Metrics == nil {
				return x.Value + "?"
			}
			return x.Value + "=" + strconv.Itoa(*x.Metrics)
		}))
	})
}

// itest:prom-label-heads.
func TestPromLabelHeads(t *testing.T) {
	src := manyValues(1500).add("b", "y", "1", "z", "q").add("b", "y", "2").add("c", "y", "2", "bad", "1")
	src.fails = func(path, _ string) int {
		if strings.Contains(path, "/bad/") {
			return 422
		}
		return 0
	}
	v := visitProm(t, src, pulsusdb.Options{})
	out := askProm[api.PromLabelHeadsResponse](v, headsPath, sel("", `,"labels":["y","x","bad","none"],"values":2`))
	if got := headsOf(out); got != "y:2:false[1=2 2=2] x:1000:true[v0000=1 v0001=1] bad:0:false[] none:0:false[]" || out.Labels[2].Failed == nil || out.Labels[0].Failed != nil {
		t.Error(got)
	}
	if n := v.sent.most.Load(); n > 2 {
		t.Errorf("%d reads at once", n)
	}
	// Its own matchers are left out, others hold; asked for are certain values.
	v.u.reset()
	out = askProm[api.PromLabelHeadsResponse](v, headsPath, sel(`{"label":"y","op":"=","value":"1"},{"label":"z","op":"=","value":""}`, `,"labels":["y"],"only":["2","9"]`))
	if got := headsOf(out); got != "y:2:false[2=2 9=0]" {
		t.Error(got)
	}
	for _, r := range v.u.requests() {
		if m := r.Form.Get("match[]"); strings.Contains(m, `y="1"`) || !strings.Contains(m, `z=""`) {
			t.Error(m)
		}
	}
	// Of the metrics' names too, though the lists of metrics follow all matchers.
	out = askProm[api.PromLabelHeadsResponse](v, headsPath, sel(`{"label":"__name__","op":"=","value":"b"}`, `,"labels":["__name__"],"values":0`))
	if got := headsOf(out); got != "__name__:3:false[]" {
		t.Error(got)
	}
	// All failed: the error, without the source's words.
	if rec := v.ask(context.Background(), headsPath, sel("", `,"labels":["bad"]`)); rec.Code != 422 || strings.Contains(rec.Body.String(), "private") {
		t.Errorf("%d %s", rec.Code, rec.Body)
	}
}

// What was read when time ran out, or when everybody had gone, is kept, and answered as far as it goes.
func TestPromLabelHeadsHalfWay(t *testing.T) {
	never := make(chan struct{})
	src := (&promSource{}).add("a", "x", "1", "y", "1", "z", "1")
	src.hold = func(path string) <-chan struct{} {
		if path == "/api/v1/label/z/values" {
			return never
		}
		return nil
	}
	v := visitProm(t, src, pulsusdb.Options{})
	v.a.within = 300 * time.Millisecond
	body := sel("", `,"labels":["x","y","z"],"values":0`)
	if got := headsOf(askProm[api.PromLabelHeadsResponse](v, headsPath, body)); got != "x:1:false[] y:1:false[] z:0:false[]" {
		t.Error(got)
	}
	v.a.within = 10 * time.Second
	v.u.reset()
	ctx, leave := context.WithCancel(context.Background())
	done := make(chan int)
	go func() { done <- v.ask(ctx, headsPath, body).Body.Len() }()
	eventually(t, "the third is read", func() bool { return len(v.calls()) == 1 })
	leave()
	if n := <-done; n != 0 {
		t.Errorf("%d bytes", n)
	}
	select {
	case <-v.u.requests()[0].Done:
	case <-time.After(10 * time.Second):
		t.Fatal("the database still works on it")
	}
}

// itest:prom-browse-budget: however many ask, on whichever of the routes, a quarter of the places is all they take;
// who gets none in time is told when to come again, and a board's query has its place.
func TestPromBrowseBudget(t *testing.T) {
	for name, c := range map[string]func(i int) (string, string){
		"names": func(i int) (string, string) {
			return listsPath, sel(fmt.Sprintf(`{"label":"x","op":"=","value":"%d"}`, i), `,"want":"names"`)
		},
		"names of the lists": func(i int) (string, string) {
			return listNamesPath, sel(fmt.Sprintf(`{"label":"x","op":"=","value":"%d"}`, i), `,"lang":"promql","what":"metrics"`)
		},
		"labels": func(i int) (string, string) {
			return listsPath, sel(fmt.Sprintf(`{"label":"x","op":"=","value":"%d"}`, i), `,"want":"labels"`)
		},
		"heads": func(i int) (string, string) {
			return headsPath, sel("", fmt.Sprintf(`,"labels":["x%d","y%d","z%d"]`, i, i, i))
		},
		"value": func(i int) (string, string) {
			return searchPath, sel("", fmt.Sprintf(`,"label":"x%d","contains":"a"`, i))
		},
		"values": func(i int) (string, string) {
			return searchPath, sel(fmt.Sprintf(`{"label":"x","op":"!=","value":"%d"}`, i), `,"contains":"a"`)
		},
		"start":  func(i int) (string, string) { return []string{startMetrics, startLabels}[i%2], "" },
		"facets": func(i int) (string, string) { return facetsPath, sel("", fmt.Sprintf(`,"metric":"m%d"`, i)) },
		"joins": func(i int) (string, string) {
			return joinsPath, sel("", fmt.Sprintf(`,"metric":"m%d","with":{"metric":"n%d"}`, i, i))
		},
		"lenders":  func(i int) (string, string) { return joinsPath, sel("", fmt.Sprintf(`,"metric":"m%d"`, i)) },
		"previews": func(i int) (string, string) { return previewsPath, sel("", fmt.Sprintf(`,"names":["m%d"]`, i)) },
		"previews beside a refused name": func(i int) (string, string) {
			return previewsPath, sel("", fmt.Sprintf(`,"names":["m%d","ALERTS"]`, i))
		},
	} {
		t.Run(name, func(t *testing.T) {
			hold := make(chan struct{})
			src := (&promSource{lingers: 30 * time.Millisecond, hold: func(path string) <-chan struct{} {
				if strings.HasPrefix(name, "previews") && (path == metaCall || path == countsCall) { // the same for all, and first
					return nil
				}
				return hold
			}}).add("a", "x", "1", "y", "2")
			v := visitProm(t, src, pulsusdb.Options{})
			v.a.wait = 100 * time.Millisecond
			var wg sync.WaitGroup
			codes := make([]*httptest.ResponseRecorder, 20)
			for i := range 20 {
				wg.Go(func() {
					if i > 5 { // so that some still wait for a place when the first give up
						time.Sleep(50 * time.Millisecond)
					}
					path, body := c(i)
					codes[i] = v.ask(context.Background(), path, body)
				})
			}
			// The halves of the start are two runs, with not always enough to read at first.
			eventually(t, "the places are taken", func() bool { n := v.sent.now.Load(); return n == 4 || name == "start" && n == 3 })
			time.Sleep(200 * time.Millisecond)
			places := v.sent.now.Load()
			// A joins request gives up its second read when the first finds no place, and the source notices that a moment later: what
			// counts are the calls that we wait for.
			if n := v.sent.most.Load(); n > 4 {
				t.Errorf("%d reads at once", n)
			}
			// 12 of the 16 places are free.
			rc := &core.RequestCtx{Scope: core.FullTenantScope(), Tenant: core.TenantCtx{Binding: v.binding}, Priority: core.PriorityInteractive}
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			for range 12 {
				go func() { _, _ = v.a.q.d.PulsusDB.Query(ctx, rc, pulsusdb.InstantQuery{Query: "a", At: time.Now()}) }()
			}
			eventually(t, "twelve queries of boards", func() bool { return v.sent.now.Load() == places+12 })
			cancel()
			close(hold)
			wg.Wait()
			busy := 0
			for _, rec := range codes {
				switch {
				case rec.Code == 429 && rec.Header().Get("Retry-After") != "":
					busy++
				case rec.Code != 200:
					t.Errorf("%d %s", rec.Code, rec.Body)
				}
			}
			if name != "start" && busy == 0 {
				t.Error("nobody was refused")
			}
		})
	}
}

// Identical reads are one, also as parts of different requests; it ends when all have gone.
func TestPromReadsAreOne(t *testing.T) {
	hold := make(chan struct{})
	src := (&promSource{hold: func(string) <-chan struct{} { return hold }}).add("a", "x", "1")
	v := visitProm(t, src, pulsusdb.Options{})
	var wg sync.WaitGroup
	leave := make([]context.CancelFunc, 10)
	size := make([]int, 10)
	for i := range 10 {
		ctx, cancel := context.WithCancel(context.Background())
		leave[i] = cancel
		defer cancel()
		wg.Go(func() {
			body := sel("", fmt.Sprintf(`,"want":"names","contains":"%c"`, 'a'+i%3))
			size[i] = v.ask(ctx, listsPath, body).Body.Len()
		})
	}
	eventually(t, "ten wait", func() bool { return v.a.flights.waitingFor() == 10 })
	leave[0]()
	leave[7]()
	eventually(t, "eight wait", func() bool { return v.a.flights.waitingFor() == 8 })
	if n := len(v.calls()); n != 1 {
		t.Errorf("%d reads", n)
	}
	read := v.u.requests()[0]
	for i := range 10 {
		leave[i]()
	}
	wg.Wait()
	select {
	case <-read.Done:
	case <-time.After(10 * time.Second):
		t.Fatal("the database still works on it")
	}
	close(hold)
	if out := askProm[api.PromListsResponse](v, listsPath, sel("", `,"want":"names"`)); len(out.Names) != 1 {
		t.Errorf("%+v", out)
	}
}

// itest:prom-browse-checks: refused before any read, with the place in the body.
func TestPromBrowseChecks(t *testing.T) {
	v := visitProm(t, (&promSource{}).add("a"), pulsusdb.Options{})
	m := func(label, op, value string) string {
		b, _ := json.Marshal(map[string]string{"label": label, "op": op, "value": value})
		return string(b)
	}
	list := func(ms string) string { return sel(ms, `,"want":"names"`) }
	long := strings.Repeat("a", 257)
	for _, c := range []struct{ path, body, code, at, key string }{
		{listsPath, `{"to":2,"want":"names"}`, "invalid", "/from", "field.required"},
		{listsPath, `{"from":2,"want":"names"}`, "invalid", "/to", "field.required"},
		{listsPath, `{"from":2,"to":1,"want":"names"}`, "invalid", "/to", "field.range"},
		{listsPath, `{"from":-1,"to":1,"want":"names"}`, "invalid", "/from", "field.range"},
		{listsPath, sel("", ""), "invalid", "/want", "field.required"},
		{listsPath, sel("", `,"want":"series"`), "invalid", "/want", "field.range"},
		{listsPath, sel("", `,"want":"names","contains":""`), "invalid", "/contains", "field.range"},
		{listsPath, sel("", `,"want":"names","contains":"`+long+`"`), "invalid", "/contains", "field.range"},
		{listsPath, sel("", `,"want":"names","query":"x"`), "invalid", "/query", "field.unknown"},
		{listsPath, sel("", `,"want":"names","filters":[{"name":"1","value":"x"}]`), "invalid", "/filters/0/name", "field.pattern"},
		{listsPath, list(strings.Repeat(m("a", "=", "a")+",", 50) + m("a", "=", "a")), "invalid", "/matchers", "field.range"},
		{listsPath, list(m("a", "=", "a") + "," + m("a", "=~", "(")), "invalid", "/matchers/1/value", "query.invalid"},
		{listsPath, list(m("a", "~", "a")), "invalid", "/matchers/0/op", "field.range"},
		{listsPath, list(m("__name__", "=", "ALERTS")), "virtual_unsupported", "/matchers", "query.reserved"},
		{listsPath, sel("", `,"want":"names","contains":"ALERTS"`), "virtual_unsupported", "/contains", "query.reserved"},
		{headsPath, sel("", ""), "invalid", "/labels", "field.required"},
		{headsPath, sel("", `,"labels":[]`), "invalid", "/labels", "field.range"},
		{headsPath, sel("", `,"labels":["a","b","c","d","e","f","g","h","i","j","k","l","m"]`), "invalid", "/labels", "field.range"},
		{headsPath, sel("", `,"labels":["a","b","c","d","e","f","g","h","i","j","k","l"],"values":4`), "invalid", "/values", "field.range"},
		{headsPath, sel("", `,"labels":["a"],"values":21`), "invalid", "/values", "field.range"},
		{headsPath, sel("", `,"labels":["a",""]`), "invalid", "/labels/1", "field.range"},
		{headsPath, sel("", `,"labels":["a","b"],"only":["a"]`), "invalid", "/only", "field.range"},
		{headsPath, sel("", `,"labels":["a"],"only":["`+long+`"]`), "invalid", "/only/0", "field.range"},
		{headsPath, sel("", `,"labels":["a"],"only":["ALERTS"]`), "virtual_unsupported", "/only", "query.reserved"},
		{searchPath, sel("", ""), "invalid", "/contains", "field.required"},
		{searchPath, sel("", `,"contains":"a","label":""`), "invalid", "/label", "field.range"},
		{searchPath, sel("", `,"contains":"a","label":"x","after":1`), "invalid", "/after", "field.range"},
		{searchPath, sel("", `,"contains":"a","after":-1`), "invalid", "/after", "field.range"},
		{searchPath, sel("", `,"contains":"a","limit":501`), "invalid", "/limit", "field.range"},
	} {
		wantError(t, c.path+" "+c.body[:min(len(c.body), 150)], v.ask(context.Background(), c.path, c.body), 400, c.code, c.at, c.key)
	}
	if n := len(v.calls()); n != 0 {
		t.Errorf("%d reads", n)
	}
}

// Kept answers are bounded for each tenant, whose own oldest goes; the most that all may have is taken from who has most.
func TestKeptReadsAreBounded(t *testing.T) {
	now := time.Unix(1000, 0)
	k := keptReads{now: func() time.Time { return now }, one: 1000, all: 2500, most: 5}
	a, b, c := uuid.New(), uuid.New(), uuid.New()
	has := func(key string) bool { _, _, ok := k.get(key, time.Hour); return ok }
	put := func(id uuid.UUID, key string, size int) {
		k.put(id, key, found{key, size - 2*len(key) - keptOverhead, false})
		now = now.Add(time.Second)
	}
	put(b, "b1", 400)
	for i := range 4 {
		put(a, fmt.Sprint("a", i), 300)
	}
	if has("a0") || !has("a1") || !has("a3") || !has("b1") {
		t.Error("the tenant's own oldest doesn't go")
	}
	put(a, "huge", 1001)
	if has("huge") || !has("a1") {
		t.Error("one over the bound is kept")
	}
	put(a, "a3", 300) // again: not twice
	if n := k.bytesOf(a); n != 900 {
		t.Errorf("%d bytes", n)
	}
	put(c, "c1", 900)
	put(c, "c2", 100)
	put(b, "b2", 300) // 2,600 in all
	if !has("b1") || !has("b2") || has("c1") || !has("a1") {
		t.Error("not the one with most gives way")
	}
	for i := range 9 {
		put(b, fmt.Sprint("n", i), 70)
	}
	if has("b1") || has("n3") || !has("n4") {
		t.Error("the number isn't bounded")
	}
	if _, at, ok := k.get("n8", time.Hour); !ok || !at.Equal(now.Add(-time.Second)) {
		t.Error(at)
	}
	now = now.Add(time.Hour)
	if has("n8") {
		t.Error("too old")
	}
}

// searchThrough goes on with a search until it has looked in all labels.
func (v *promVisit) searchThrough(matchers, more string) (found []api.PromFoundValue, steps int) {
	v.t.Helper()
	for after := 0; ; steps++ {
		out := askProm[api.PromValueSearchResponse](v, searchPath, sel(matchers, fmt.Sprintf(`%s,"after":%d`, more, after)))
		found = append(found, out.Found...)
		if out.Searched == out.Of {
			return found, steps + 1
		}
		if out.Searched <= after || steps > 200 {
			v.t.Fatalf("it stands still at %d", after)
		}
		after = out.Searched
	}
}

// A pattern is worked out once for a request, however many labels there are, and a dear one not at all.
func TestPromValuesWorkOutPatternsOnce(t *testing.T) {
	src := &promSource{}
	for i := range 150 {
		src.add("a", fmt.Sprintf("l%03d", i), "shop", "x", "1")
	}
	v := visitProm(t, src, pulsusdb.Options{})
	ms := `{"label":"x","op":"=~","value":"1|2"},{"label":"l000","op":"!~","value":"b.*"},{"label":"l001","op":"=~","value":".*"},{"label":"y","op":"!~","value":"c+"}`
	for _, step := range []string{"read", "kept"} {
		before := promplan.PatternsCompiled()
		out := askProm[api.PromValueSearchResponse](v, searchPath, sel(ms, `,"contains":"shop"`))
		if n := promplan.PatternsCompiled() - before; n != 4 || out.Of != 151 {
			t.Errorf("%s: %d patterns were worked out for %d labels", step, n, out.Of)
		}
	}
	before := promplan.PatternsCompiled()
	dear := fmt.Sprintf(`{"label":"x","op":"=~","value":%q}`, strings.Repeat("a{999}", 100))
	wantError(t, "a dear pattern", v.ask(context.Background(), searchPath, sel(dear, `,"contains":"shop"`)), 400, "invalid", "/matchers/0/value", "field.range")
	if n := promplan.PatternsCompiled() - before; n != 0 {
		t.Errorf("it was worked out %d times", n)
	}
}

// wideSource has n labels of 1,000 values of 200 bytes.
func wideSource(n int) *promSource {
	src := &promSource{}
	for i := range 1000 {
		var ls []string
		for l := range n {
			ls = append(ls, fmt.Sprintf("l%03d", l), fmt.Sprintf("%0200d", i))
		}
		src.add("a", ls...)
	}
	return src
}

// A step looks through a bounded number of texts, also when every list is there and costs no read.
func TestPromValuesStepIsBounded(t *testing.T) {
	v := visitProm(t, wideSource(30), pulsusdb.Options{})
	for range 2 {
		v.a.prom.looked.Store(0)
		found, steps := v.searchThrough("", `,"contains":"0999"`)
		if len(found) < 30 {
			t.Errorf("%d found", len(found))
		}
		if n := v.a.prom.looked.Load() / int64(steps); n > stepBytes+headValues*promplan.MaxLabelBytes {
			t.Errorf("%d bytes a step", n)
		}
	}
	v.u.reset()
	v.a.prom.looked.Store(0)
	out := askProm[api.PromValueSearchResponse](v, searchPath, sel("", `,"contains":"0999"`))
	if n := v.a.prom.looked.Load(); n > stepBytes+headValues*promplan.MaxLabelBytes || out.Searched == out.Of || len(v.calls()) != 0 {
		t.Errorf("%d bytes, %d of %d, %d reads", n, out.Searched, out.Of, len(v.calls()))
	}
	src := &promSource{}
	for i := range stepLabels + 50 {
		src.add("a", fmt.Sprintf("l%04d", i), "shop")
	}
	v = visitProm(t, src, pulsusdb.Options{})
	v.searchThrough("", `,"contains":"shop"`)
	if out = askProm[api.PromValueSearchResponse](v, searchPath, sel("", `,"contains":"nothing"`)); out.Searched != stepLabels || len(out.Found) != 0 {
		t.Errorf("%+v", out)
	}
}

// Looking through what is kept takes a place as a read does, is one run for all who ask, and ends with the last of them.
func TestPromValuesLookInAPlace(t *testing.T) {
	v := visitProm(t, wideSource(3), pulsusdb.Options{})
	body := sel("", `,"contains":"0999"`)
	askProm[api.PromValueSearchResponse](v, searchPath, body)
	once := v.a.prom.looked.Load()
	full := make(chan struct{}, 4)
	fill := func() {
		for range 4 {
			full <- struct{}{}
		}
	}
	empty := func() {
		for range 4 {
			<-full
		}
	}
	v.a.places.Store(v.binding.ID, full)
	fill()
	v.a.wait = 20 * time.Millisecond
	v.a.prom.looked.Store(0)
	if rec := v.ask(context.Background(), searchPath, body); rec.Code != 429 || rec.Header().Get("Retry-After") == "" || v.a.prom.looked.Load() != 0 {
		t.Errorf("%d, %d bytes", rec.Code, v.a.prom.looked.Load())
	}
	v.a.wait = 10 * time.Second
	var wg sync.WaitGroup
	ask := func(ctx context.Context, n int) {
		for range n {
			wg.Go(func() { v.ask(ctx, searchPath, body) })
		}
		eventually(t, "they wait", func() bool { return v.a.flights.waitingFor() == n })
	}
	ctx, leave := context.WithCancel(context.Background())
	ask(ctx, 5)
	leave()
	wg.Wait()
	empty()
	time.Sleep(20 * time.Millisecond)
	if n := v.a.prom.looked.Load(); n != 0 {
		t.Errorf("%d bytes for nobody", n)
	}
	fill()
	ask(context.Background(), 5)
	empty()
	wg.Wait()
	if n := v.a.prom.looked.Load(); n != once {
		t.Errorf("%d bytes for five, %d for one", n, once)
	}
}

// An answer that the source says is only a part is no proof, is kept briefly, and says what the source said.
func TestPromPartialAnswers(t *testing.T) {
	src := (&promSource{}).add("a", "x", "1").add("b", "x", "2")
	src.warn.Store(true)
	v := visitProm(t, src, pulsusdb.Options{})
	v.a.q.d.BoardQueries = boardQueries()
	is := func(what string, c api.Completeness, partial bool) {
		t.Helper()
		if c.Truncated != partial || (len(c.Warnings) == 1 && c.Warnings[0] == "a part of the data is missing") != partial {
			t.Errorf("%s: %+v", what, c)
		}
	}
	heads := func() api.PromLabelHeadsResponse {
		return askProm[api.PromLabelHeadsResponse](v, headsPath, sel("", `,"labels":["x"],"values":1`))
	}
	h := heads()
	is("heads", h.Completeness, true)
	if x := h.Labels[0]; !x.Capped || x.Items[0].AtLeast == nil || *x.Items[0].Metrics != 1 {
		t.Errorf("%+v", h)
	}
	is("names", askProm[api.PromListsResponse](v, listsPath, sel("", `,"want":"names"`)).Completeness, true)
	is("labels", askProm[api.PromListsResponse](v, listsPath, sel("", `,"want":"labels"`)).Completeness, true)
	is("the metrics", askProm[api.PromStartMetrics](v, startMetrics, "").Completeness, true)
	is("the labels", askProm[api.PromStartLabels](v, startLabels, "").Completeness, true)
	is("all labels", askProm[api.PromValueSearchResponse](v, searchPath, sel("", `,"contains":"3"`)).Completeness, true)
	v.u.reset()
	out := askProm[api.PromValueSearchResponse](v, searchPath, sel("", `,"label":"x","contains":"2"`))
	is("a value", out.Completeness, true)
	is("facets", askProm[api.PromFacetsResponse](v, facetsPath, sel("", `,"metric":"a"`)).Completeness, true)
	is("a join", askProm[api.PromJoinsResponse](v, joinsPath, sel("", `,"metric":"a","with":{"metric":"b"}`)).Completeness, true)
	is("lenders", askProm[api.PromJoinsResponse](v, joinsPath, sel("", `,"metric":"a"`)).Completeness, true)
	is("previews", askProm[api.PromPreviewsResponse](v, previewsPath, sel("", `,"names":["a"]`)).Completeness, true)
	v.u.reset()
	askProm[api.PromValueSearchResponse](v, searchPath, sel("", `,"label":"x","contains":"1"`))
	if len(v.calls()) != 1 || !out.More {
		t.Errorf("a part was taken for the whole: %+v", out)
	}
	src.warn.Store(false)
	v.later(promPartialAge)
	h = heads()
	is("heads, later", h.Completeness, false)
	if h.Labels[0].Capped || h.Labels[0].Items[0].AtLeast != nil {
		t.Errorf("%+v", h)
	}
	is("facets, later", askProm[api.PromFacetsResponse](v, facetsPath, sel("", `,"metric":"a"`)).Completeness, false)
	is("a join, later", askProm[api.PromJoinsResponse](v, joinsPath, sel("", `,"metric":"a","with":{"metric":"b"}`)).Completeness, false)
	is("lenders, later", askProm[api.PromJoinsResponse](v, joinsPath, sel("", `,"metric":"a"`)).Completeness, false)
	is("previews, later", askProm[api.PromPreviewsResponse](v, previewsPath, sel("", `,"names":["a"]`)).Completeness, false)
	is("the metrics, later", askProm[api.PromStartMetrics](v, startMetrics, "").Completeness, false)
	is("the labels, later", askProm[api.PromStartLabels](v, startLabels, "").Completeness, false)
}

// A start made from a read that the source calls a part is one itself: it says so, and is kept for a moment.
func TestPromStartFromAPart(t *testing.T) {
	for _, c := range []struct{ path, start string }{{metaCall, startMetrics}, {countsCall, startMetrics}, {countsCall, startLabels}, {seriesCall, startLabels}} {
		t.Run(c.path+" "+c.start[len(c.start)-6:], func(t *testing.T) {
			src := (&promSource{meta: `"a":[{"type":"gauge"}]`}).add("a", "x", "1")
			src.warnOn.Store(c.path)
			v := visitProm(t, src, pulsusdb.Options{})
			v.a.q.d.BoardQueries = boardQueries()
			ask := func() api.Completeness {
				if c.start == startMetrics {
					return askProm[api.PromStartMetrics](v, c.start, "").Completeness
				}
				return askProm[api.PromStartLabels](v, c.start, "").Completeness
			}
			if x := ask(); !x.Truncated || len(x.Warnings) != 1 || x.Warnings[0] != "a part of the data is missing" {
				t.Errorf("%+v", x)
			}
			src.warnOn.Store("")
			v.u.reset()
			v.later(promPartialAge)
			if x := ask(); x.Truncated || len(x.Warnings) != 0 || !slices.Contains(v.calls(), c.path) {
				t.Errorf("after %v: %+v, read %v", promPartialAge, x, v.calls())
			}
			v.u.reset()
			v.later(promStartFresh - time.Second)
			if ask(); len(v.calls()) != 0 {
				t.Errorf("the whole one isn't kept: %v", v.calls())
			}
		})
	}
}

// Going on with a search never passes over a label whose matches had no room.
func TestPromValuesPagesPassOverNothing(t *testing.T) {
	src := &promSource{}
	for i := range 12 {
		for k := range 2 + i {
			src.add("a", fmt.Sprintf("l%02d", i), fmt.Sprintf("v%02d", k))
		}
	}
	for _, limit := range []int{1, 7, 20, 100} {
		v := visitProm(t, src, pulsusdb.Options{})
		found, _ := v.searchThrough("", fmt.Sprintf(`,"contains":"v","limit":%d`, limit))
		of := map[string]map[string]bool{}
		for _, f := range found {
			if of[f.Label] == nil {
				of[f.Label] = map[string]bool{}
			}
			of[f.Label][f.Value] = true
		}
		for i := range 12 {
			if n, want := len(of[fmt.Sprintf("l%02d", i)]), min(2+i, foundOfLabel, limit); n < want {
				t.Errorf("limit %d: %d values of label %d, want %d", limit, n, i, want)
			}
		}
	}
}

// A number of metrics that was cut says so.
func TestPromLabelHeadsAtLeast(t *testing.T) {
	src := &promSource{}
	for i := range maxLimit + 1 {
		src.add(fmt.Sprintf("a%05d", i), "x", "1")
	}
	src.add("b", "x", "2")
	v := visitProm(t, src, pulsusdb.Options{})
	items := askProm[api.PromLabelHeadsResponse](v, headsPath, sel("", `,"labels":["x"]`)).Labels[0].Items
	if x := items[0]; *x.Metrics != maxLimit || x.AtLeast == nil || !*x.AtLeast {
		t.Errorf("%+v", x)
	}
	if x := items[1]; *x.Metrics != 1 || x.AtLeast != nil {
		t.Errorf("%+v", x)
	}
}
