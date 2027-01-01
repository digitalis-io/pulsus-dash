package listgen

import (
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"math/rand/v2"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
)

var noon = time.Date(2026, 1, 1, 12, 30, 0, 0, time.UTC)

// quick makes reads that pass at once; what they would have cost is known all the same.
const quick = 1_000_000

func ask(t *testing.T, s *Source, path string, form url.Values) (int, []byte) {
	t.Helper()
	w := httptest.NewRecorder()
	s.ServeHTTP(w, httptest.NewRequest(http.MethodGet, path+"?"+form.Encode(), nil))
	return w.Code, w.Body.Bytes()
}

func read[T any](t *testing.T, s *Source, path string, form url.Values) (T, bool) {
	t.Helper()
	code, b := ask(t, s, path, form)
	var out struct {
		Data     T
		Warnings []string
	}
	if err := json.Unmarshal(b, &out); code != 200 || err != nil {
		t.Fatalf("%s %v: %d %v %.300s", path, form, code, err, b)
	}
	return out.Data, len(out.Warnings) > 0
}

func match(ms ...string) url.Values { return url.Values{"match[]": ms} }

// unit:listgen, the sizes of the three sources.
func TestWorlds(t *testing.T) {
	for name, c := range map[string]struct {
		w       func() *World
		metrics int
		series  int64
		labels  int
		large   int64 // the largest metric, at least
		least   int64
		every   string // the label that all series have
	}{
		"small":  {Small, 7000, 430_000, 557, 2000, 1, "instance"},
		"large":  {Large, 1_000_000, 100_000_000, 200, 5_000_000, 1, "pod"},
		"skewed": {Skewed, 20_000, 50_000_000, 200, 100_000, 501, "pod"},
	} {
		w := c.w()
		all, largest, least := w.first[len(w.first)-1], int64(0), int64(1<<40)
		prev := ""
		for i := range w.Metrics() {
			largest, least = max(largest, w.SeriesOf(i)), min(least, w.SeriesOf(i))
			if n := w.Name(i); n <= prev {
				t.Fatalf("%s: %s after %s", name, n, prev)
			} else {
				prev = n
			}
		}
		if w.Metrics() != c.metrics || all < c.series*99/100 || all > c.series*101/100 || len(w.labels) != c.labels || largest < c.large || least < c.least {
			t.Errorf("%s: %d metrics, %d series, %d labels, from %d to %d series", name, w.Metrics(), all, len(w.labels), least, largest)
		}
		if l := w.label(c.every); l.first != nil || int64(l.Values) < largest {
			t.Errorf("%s: two series of a metric can be alike", name)
		}
		for _, l := range w.labels {
			if int64(l.Values) > w.seriesWith(l) || l.Value(0) == "" || l.Values > 1 && l.Value(l.Values-2) >= l.Value(l.Values-1) {
				t.Errorf("%s: %s has %d values on %d series", name, l.Name, l.Values, w.seriesWith(l))
			}
		}
	}
	most := 0
	for _, l := range Small().labels {
		most = max(most, l.Values)
	}
	if most != 3000 {
		t.Errorf("small: a label of %d values", most)
	}
	for name, want := range map[string][2]int64{"env": {3, 5_000_000}, "user": {1_000_000, 4_000_000}, "pod": {10_000_000, 100_000_000}} {
		l := Large().label(name)
		if n := Large().seriesWith(l); int64(l.Values) != want[0] || n < want[1]*99/100 || n > want[1]*101/100 {
			t.Errorf("large: %s has %d values on %d series", name, l.Values, n)
		}
	}
}

// unit:listgen, every answer is that of a source that holds each series and tries each matcher on it.
func TestAnswersAreTrue(t *testing.T) {
	ended := Life{To: noon.Add(-24 * time.Hour)}
	w := New(Spec{Metrics: 90, Series: 2500, Largest: 500, Lives: map[int]Life{7: ended, 40: ended, 41: {From: noon}},
		Labels: []Label{{Name: "env", Values: 3, Series: 800, Metrics: 30, Text: oneOf("a", "b", "c")}, {Name: "user", Values: 200, Series: 700, Metrics: 25, Text: syllables},
			{Name: "pod", Values: 600}, {Name: "zone", Values: 12, Series: 500, Metrics: 15}, {Name: "le", Values: 12, Buckets: true, Text: le}}})
	type series struct {
		metric int
		of     map[string]string
	}
	var all []series
	for i := range w.Metrics() {
		for k := range w.SeriesOf(i) {
			x := series{metric: i}
			_ = json.Unmarshal(w.labelsOf(i, k), &x.of)
			all = append(all, x)
		}
	}
	if len(all) < 2000 {
		t.Fatalf("only %d series", len(all))
	}
	s := NewSource(w, Options{Faster: quick, Now: func() time.Time { return noon }})
	r := rand.New(rand.NewPCG(1, 2)) //nolint:gosec // a test
	pick := func(xs ...string) string { return xs[r.IntN(len(xs))] }
	matched := 0
	for range 400 {
		var ms []string
		for range r.IntN(4) {
			switch x := all[r.IntN(len(all))]; r.IntN(9) {
			case 0:
				ms = append(ms, fmt.Sprintf(`__name__=%q`, x.of["__name__"]))
			case 1:
				ms = append(ms, fmt.Sprintf(`__name__=~"%s"`, pick("(?i).*CHE.*", ".*_total", "audit_.*", "nothing.*")))
			case 2:
				ms = append(ms, `env`+pick(`="a"`, `="b"`, `!="a"`, `=""`, `!=""`, `=~"a|c"`, `!~"a|c"`, `="none"`))
			case 3:
				ms = append(ms, `user`+pick(`="babado"`, `=~"(?i).*bA.*"`, `=~"(?i)ba.*"`, `!~".*o"`, `=~"(babado|babafa)"`, `=""`))
			case 4:
				ms = append(ms, fmt.Sprintf(`pod=%q`, x.of["pod"]))
			case 5:
				ms = append(ms, `zone`+pick(`="zone-03"`, `=~"(?i).*E-1.*"`, `=~"(?i).*e\\-1.*"`, `=~"(?i).*one-0[1-3].*"`, `!=""`))
			case 6:
				ms = append(ms, pick(`nothing=""`, `nothing="x"`, `nothing!="x"`))
			case 7:
				ms = append(ms, `le`+pick(`="+Inf"`, `="1"`, `=~"0.*"`))
			}
		}
		sels := [][]string{ms}
		if r.IntN(4) == 0 {
			sels = append(sels, []string{`env="b"`}, []string{fmt.Sprintf(`__name__=%q`, all[r.IntN(len(all))].of["__name__"])})
		}
		form := url.Values{}
		var tests [][]matcher
		for _, ms := range sels {
			text := "{" + strings.Join(ms, ",") + "}"
			parsed, ok := matchersOf(text)
			if !ok { // the language refuses what nothing narrows
				form = nil
				break
			}
			form.Add("match[]", text)
			tests = append(tests, parsed)
		}
		if form == nil {
			continue
		}
		at := noon.Add(-time.Duration(r.IntN(3)) * 24 * time.Hour)
		form.Set("start", strconv.FormatInt(at.Add(-10*time.Minute).Unix(), 10))
		form.Set("end", strconv.FormatInt(at.Unix(), 10))
		names, labelNames, values, found := map[string]bool{}, map[string]bool{}, map[string]bool{}, 0
		label := pick("env", "user", "pod", "zone", "le")
		for _, x := range all {
			if !w.lives(x.metric, at.Add(-10*time.Minute), at) || !slices.ContainsFunc(tests, func(ms []matcher) bool {
				return !slices.ContainsFunc(ms, func(m matcher) bool { return !m.matches(x.of[m.name]) })
			}) {
				continue
			}
			found++
			names[x.of["__name__"]] = true
			for n := range x.of {
				labelNames[n] = true
			}
			if v := x.of[label]; v != "" {
				values[v] = true
			}
		}
		for path, want := range map[string]map[string]bool{"/api/v1/label/__name__/values": names, "/api/v1/labels": labelNames, "/api/v1/label/" + label + "/values": values} {
			got, _ := read[[]string](t, s, path, form)
			if !slices.Equal(got, slices.Sorted(maps.Keys(want))) {
				t.Fatalf("%s of %v: %d, not %d\n%.300v\n%.300v", path, form["match[]"], len(got), len(want), got, slices.Sorted(maps.Keys(want)))
			}
		}
		if found > 0 {
			matched++
		}
		if got, _ := read[[]map[string]string](t, s, "/api/v1/series", form); len(got) != found {
			t.Fatalf("%v: %d series, not %d", form["match[]"], len(got), found)
		}
	}
	if matched < 100 {
		t.Errorf("only %d questions had an answer", matched)
	}
	// What it is asked to cut, it cuts, and says so.
	got, cut := read[[]string](t, s, "/api/v1/label/pod/values", url.Values{"limit": {"3"}})
	if !slices.Equal(got, []string{"pod-000", "pod-001", "pod-002"}) || !cut {
		t.Errorf("%v %v", got, cut)
	}
	if got, cut := read[[]string](t, s, "/api/v1/label/env/values", url.Values{"limit": {"3"}}); len(got) != 3 || cut {
		t.Errorf("%v %v", got, cut)
	}
}

// unit:listgen, what each read costs at each size: the sums of the plan.
func TestCosts(t *testing.T) {
	const user, pod = `{user=~"(?i).*johana.*"}`, `{pod=~"(?i).*12345.*"}`
	top := fmt.Sprintf(`topk(100, count by (pod) (last_over_time(%s[5m])))`, Large().Name(500_000))
	env := "/api/v1/label/env/values"
	for _, c := range []struct {
		w       func() *World
		path    string
		form    url.Values
		seconds float64 // about
		status  int
		slow    int // at a source that is four times slower
	}{
		{Small, "/api/v1/label/__name__/values", nil, 0.13, 200, 200},
		{Small, "/api/v1/labels", nil, 4.3, 200, 200},
		{Small, "/api/v1/label/instance/values", nil, 0.39, 200, 200},
		{Small, "/api/v1/label/instance/values", match(`{instance=~"(?i).*12.*"}`), 0.9, 200, 200},
		{Small, "/api/v1/metadata", url.Values{"limit": {"10000"}}, 0.15, 200, 200},
		{Small, "/api/v1/status/tsdb", url.Values{"limit": {"10000"}}, 0.05, 200, 200},
		{Large, "/api/v1/label/__name__/values", url.Values{"limit": {"10001"}}, 30, 200, 200}, /* just, long after we left */
		{Large, "/api/v1/label/__name__/values", match(`{env="a"}`), 0.5, 200, 200},
		{Large, "/api/v1/label/__name__/values", match(fmt.Sprintf(`{__name__=%q}`, Large().Name(77))), 0, 200, 200},
		{Large, "/api/v1/status/tsdb", url.Values{"limit": {"10000"}}, 0.05, 200, 200},
		{Large, "/api/v1/labels", nil, 120, 503, 503},
		{Large, env, url.Values{"limit": {"1001"}}, 4.5, 200, 200},
		{Large, "/api/v1/label/user/values", match(user), 8.4, 200, 200},
		{Large, "/api/v1/label/pod/values", url.Values{"limit": {"1001"}}, 90, 200, 503},
		{Large, "/api/v1/label/pod/values", match(pod), 120, 503, 503},
		{Large, "/api/v1/query", url.Values{"query": {top}, "time": {"1767268800"}}, 10, 200, 200},
		{Skewed, "/api/v1/label/__name__/values", nil, 15, 200, 200},
	} {
		for slower, status := range map[float64]int{1: c.status, 4: c.slow} {
			s := NewSource(c.w(), Options{Faster: quick, Slower: slower})
			code, body := ask(t, s, c.path, c.form)
			want := min(c.seconds*slower, 120)
			if got := s.Reads()[0].Cost.Seconds(); code != status || got < want*0.9-0.001 || got > want*1.1+0.001 {
				t.Errorf("%s %v, %v times slower: %d after %.2f s, not %d after %.2f s: %.200s", c.path, c.form, slower, code, got, status, want, body)
			}
		}
	}
	// The sums above with our limits of 10, 15, 20 and 60 s: what `large` and `large ×4` answer in time.
	if got, _ := read[[]string](t, NewSource(Large(), Options{Faster: quick}), "/api/v1/label/user/values", match(user)); !slices.Equal(got, []string{"johana"}) {
		t.Errorf("%v", got)
	}
}

// unit:listgen, a pattern of names is refused when it finds too many, or has to look at too much.
func TestNamesByPattern(t *testing.T) {
	pattern := func(w *World, p string) int {
		code, _ := ask(t, NewSource(w, Options{Faster: quick}), "/api/v1/label/__name__/values", match(fmt.Sprintf(`{__name__=~%q}`, p)))
		return code
	}
	for name, got := range map[string][2]int{
		"some of small":               {pattern(Small(), "(?i).*checkout_error.*"), 200},
		"over 1,000 of small":         {pattern(Small(), "(?i).*_seconds.*"), 422},
		"the whole of large":          {pattern(Large(), "(?i).*checkout_error.*"), 422},
		"none of large":               {pattern(Large(), "nothing"), 422},
		"few of skewed":               {pattern(Skewed(), "(?i).*checkout_.*"), 422},
		"few of skewed with its name": {pattern(Skewed(), Skewed().Name(12)), 200},
	} {
		if got[0] != got[1] {
			t.Errorf("%s: %d, not %d", name, got[0], got[1])
		}
	}
}

// unit:listgen, a read takes its time, the source works on when nobody waits, and a test can change what happens.
func TestTimePasses(t *testing.T) {
	change := func(*Read) {}
	s := NewSource(Small(), Options{Faster: 2, On: func(r *Read) { change(r) }})
	srv := httptest.NewServer(s)
	defer srv.Close()
	get := func(ctx context.Context, path string) (int, error) {
		req, _ := http.NewRequestWithContext(ctx, http.MethodGet, srv.URL+path, nil)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			return 0, err
		}
		return resp.StatusCode, resp.Body.Close()
	}
	change = func(r *Read) { r.Cost = 200 * time.Millisecond }
	began := time.Now()
	if code, err := get(t.Context(), "/api/v1/labels"); code != 200 || err != nil || time.Since(began) < 100*time.Millisecond {
		t.Errorf("%d %v after %v", code, err, time.Since(began))
	}
	change = func(r *Read) { r.Cost = time.Second }
	ctx, cancel := context.WithTimeout(t.Context(), 50*time.Millisecond)
	defer cancel()
	if _, err := get(ctx, "/api/v1/labels"); err == nil {
		t.Error("an answer before its time")
	}
	eventually(t, "the one who asked has left", func() bool { return s.Reads()[1].Left })
	if now, most := s.Working(); now != 1 || most != 1 {
		t.Errorf("%d and %d reads", now, most)
	}
	eventually(t, "the work is done", func() bool { now, _ := s.Working(); return now == 0 })
	s.Reset()
	change = func(r *Read) { r.Status = 503 }
	if code, _ := get(t.Context(), "/api/v1/status/tsdb?limit=10"); code != 503 || len(s.Reads()) != 1 {
		t.Errorf("%d %v", code, s.Reads())
	}
	change = func(r *Read) { r.Lost = true }
	if code, err := get(t.Context(), "/api/v1/status/tsdb?limit=10"); err == nil {
		t.Errorf("%d from a lost connection", code)
	}
}

func eventually(t *testing.T, what string, ok func() bool) {
	t.Helper()
	for end := time.Now().Add(10 * time.Second); !ok(); time.Sleep(5 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatal("never: " + what)
		}
	}
}

// unit:listgen, our client reads every kind of answer, and the numbers of logs and traces are those of the source.
func TestOurClientReadsIt(t *testing.T) {
	s := NewSource(Small(), Options{Faster: 1000})
	srv := httptest.NewServer(s)
	defer srv.Close()
	c := pulsusdb.New(pulsusdb.Options{Secrets: func(string) (string, error) { return "", nil }})
	rc := &core.RequestCtx{Scope: core.FullTenantScope(), Priority: core.PriorityInteractive,
		Tenant: core.TenantCtx{Binding: core.TenantBinding{ID: uuid.New(), Slug: "demo", DatasourceURL: srv.URL, Kind: "pulsusdb"}}}
	ctx := t.Context()
	q := func(limit int, match ...string) pulsusdb.MatchQuery {
		return pulsusdb.MatchQuery{Match: match, Start: noon.Add(-time.Hour), End: noon, Limit: limit}
	}
	must := func(what string, n, want int, err error) {
		t.Helper()
		if err != nil || n != want {
			t.Fatalf("%s: %d, not %d: %v", what, n, want, err)
		}
	}
	names, err := c.LabelValues(ctx, rc, "__name__", q(10_000))
	if err != nil {
		t.Fatal(err)
	}
	must("names", len(names.Values), 7000, err)
	ls, err := c.Labels(ctx, rc, q(10_000))
	must("labels", len(ls.Values), 558, err)
	vs, err := c.LabelValues(ctx, rc, "instance", q(1001))
	must("values", len(vs.Values), 1001, err)
	if !vs.Completeness.Truncated || names.Completeness.Truncated {
		t.Error("the wrong one was cut")
	}
	series, err := c.Series(ctx, rc, q(5, fmt.Sprintf(`{__name__=%q}`, Small().Name(3)), fmt.Sprintf(`{__name__=%q}`, Small().Name(1))))
	must("series", len(series.Series), 5, err)
	meta, err := c.Metadata(ctx, rc, pulsusdb.MetadataQuery{Limit: 10_000})
	must("metadata", len(meta.Metrics), 5320, err)
	counts, err := c.SeriesCounts(ctx, rc)
	must("counts", len(counts.Metrics), 7000, err)
	if counts.Series != Small().first[7000] || counts.Metrics[0].Series < counts.Metrics[1].Series {
		t.Errorf("%d series, %v", counts.Series, counts.Metrics[:2])
	}
	top, err := c.Query(ctx, rc, pulsusdb.InstantQuery{Query: fmt.Sprintf(`topk(3, count by (instance) (last_over_time(%s[5m])))`, Small().Name(3)), At: noon})
	if err != nil {
		t.Fatal(err)
	}
	_ = top.Close()
	_, err = c.LabelValues(ctx, rc, "__name__", q(10_000, `{__name__=~".+"}`))
	if pe, ok := err.(*pulsusdb.Error); !ok || pe.Kind != pulsusdb.KindTooBroad {
		t.Errorf("%v", err)
	}
	logs := pulsusdb.LogMatchQuery{StartNs: noon.Add(-time.Hour).UnixNano(), EndNs: noon.UnixNano(), Limit: 10_000}
	ll, err := c.LogLabels(ctx, rc, logs)
	must("labels of logs", len(ll.Values), 6, err)
	lv, err := c.LogLabelValues(ctx, rc, "over_many", logs)
	must("values of logs", len(lv.Values), 1001, err)
	tags, err := c.TraceTags(ctx, rc, "", func(string) bool { return true })
	must("attributes", len(tags.Tags), 4, err)
	for tag, want := range map[string]int{"span.just_many": 1000, "span.over_many": 1000, "resource.service.name": 40} {
		v, err := c.TraceTagValues(ctx, rc, pulsusdb.TraceValuesQuery{Tag: tag, EndNs: 1, Limit: 10_000})
		must(tag, len(v.Values), want, err)
		if v.Completeness.Truncated != (tag == "span.over_many") {
			t.Errorf("%s: truncated %v", tag, v.Completeness.Truncated)
		}
	}
	v, err := c.TraceTagValues(ctx, rc, pulsusdb.TraceValuesQuery{Tag: "span.order", Query: `{ status = error }`, EndNs: 1, Limit: 10_000})
	must("values under a query", len(v.Values), 50, err)
	if v.Completeness.Truncated {
		t.Error("it said that it had stopped")
	}
	code, b := ask(t, s, "/api/logs/v1/detected_labels", nil)
	if code != 200 || !strings.Contains(string(b), `{"label":"pod","cardinality":10000000}`) || strings.Contains(string(b), "trace") {
		t.Errorf("%d %s", code, b)
	}
}

// unit:listgen, the highest of a metric: exact counts, the most first.
func TestTop(t *testing.T) {
	w := Small()
	at := slices.IndexFunc(make([]struct{}, w.Metrics()), func(struct{}) bool { return true })
	for i := range w.Metrics() {
		if _, ok := w.on(w.label("env"), i); ok && w.SeriesOf(i) > 50 {
			at = i
			break
		}
	}
	type vector struct {
		Result []struct {
			Metric map[string]string
			Value  [2]any
		}
	}
	s := NewSource(w, Options{Faster: quick})
	query := func(q string) vector {
		v, _ := read[vector](t, s, "/api/v1/query", url.Values{"query": {q}, "time": {"1767268800"}})
		return v
	}
	v, n := query(fmt.Sprintf(`topk(100, count by (env) (last_over_time(%s[5m])))`, w.Name(at))), int64(0)
	for i, r := range v.Result {
		x, _ := strconv.ParseInt(r.Value[1].(string), 10, 64)
		if n += x; r.Metric["env"] == "" || i > 0 && x > w.SeriesOf(at)/3+1 {
			t.Errorf("%v", r)
		}
	}
	if len(v.Result) != 3 || n != w.SeriesOf(at) {
		t.Errorf("%d rows, %d series of %d", len(v.Result), n, w.SeriesOf(at))
	}
	v = query(fmt.Sprintf(`topk(50, last_over_time(%s{env="a"}[5m]))`, w.Name(at)))
	if len(v.Result) == 0 || v.Result[0].Metric["env"] != "a" || v.Result[0].Metric["__name__"] != w.Name(at) {
		t.Errorf("%v", v)
	}
	r := httptest.NewRequest(http.MethodGet, "/api/v1/query?query=sum(x)", nil)
	_ = r.ParseForm()
	if Serves(r) {
		t.Error("it answers any query")
	}
}
