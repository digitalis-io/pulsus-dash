package tracegen

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"
)

func named(t *testing.T, name string) []*Span {
	t.Helper()
	tr, ok := Named(name)
	if !ok {
		t.Fatalf("no trace %s", name)
	}
	var out []*Span
	for sp := range tr.Spans {
		out = append(out, sp)
	}
	return out
}

func places(spans []*Span, key string) map[any]int {
	out := map[any]int{}
	for _, sp := range spans {
		if v := find(sp.Res.Attrs, key); v != nil {
			out[v]++
		}
	}
	return out
}

// unit:tracegen: the same name gives the same bytes.
func TestSameBytes(t *testing.T) {
	for _, n := range []string{"typical", "deep", "broken", "plain", "other", "wide"} {
		sum := func() [32]byte {
			tr, _ := Named(n)
			h := sha256.New()
			if err := WriteOTLP(h, tr); err != nil {
				t.Fatal(err)
			}
			return [32]byte(h.Sum(nil))
		}
		if first, second := sum(), sum(); first != second {
			t.Errorf("%s differs from one time to the next", n)
		}
	}
	if a, b := at(1_800_000_000), at(1_800_000_000); a.ID != b.ID {
		t.Error("the world differs")
	}
}

// The story of the approved pictures: 2.84 s, 66 steps, 8 places, three attempts that wait 589 ms each.
func TestTypical(t *testing.T) {
	s := named(t, "typical")
	if len(s) != 66 || s[0].End-s[0].Start != 2840*ms || len(places(s, "service.name")) != 8 {
		t.Fatalf("%d steps, %d ms, %v", len(s), (s[0].End-s[0].Start)/ms, places(s, "service.name"))
	}
	waits, failed, equal := 0, 0, 0
	for _, sp := range s {
		if sp.Name == "wait for connection" && sp.End-sp.Start == 589*ms && sp.Status == statusError {
			waits++
		}
		if sp.Status == statusError {
			failed++
		}
		if sp.Name == "SELECT stock" {
			equal++
		}
	}
	if waits != 3 || failed != 12 || equal != 18 || s[0].Status == statusError {
		t.Fatalf("%d waits, %d failed, %d equal calls", waits, failed, equal)
	}
}

// What each of the others is for.
func TestDifficulties(t *testing.T) {
	if n := len(named(t, "wide")); n != 100_000 {
		t.Errorf("wide has %d steps", n)
	}
	deep := named(t, "deep")
	for i, sp := range deep[1:] {
		if sp.Parent != deep[i].ID || sp.Start < deep[i].Start || sp.End > deep[i].End {
			t.Fatalf("step %d isn't inside the one before", i+1)
		}
	}
	if len(deep) != 5000 {
		t.Errorf("deep has %d steps", len(deep))
	}
	for _, sp := range named(t, "plain") {
		if sp.Kind != 0 || len(sp.Attrs) != 0 || len(sp.Res.Attrs) != 0 {
			t.Fatalf("plain says more than names: %+v", sp)
		}
	}
	if o := named(t, "other"); len(places(o, "service.name")) != 0 || len(places(o, "hall")) != 4 {
		t.Errorf("other: %v", places(o, "hall"))
	}
	ids, runs, missing, twice := map[string]*Span{}, 0, 0, 0
	broken := named(t, "broken")
	for _, sp := range broken {
		if ids[sp.ID] != nil {
			twice++
		}
		ids[sp.ID] = sp
	}
	ring, early, late := 0, 0, 0
	for _, sp := range broken {
		p := ids[sp.Parent]
		switch {
		case sp.Parent == "":
			continue
		case p == nil:
			missing++
			continue
		case p.Parent == sp.ID:
			ring++
		}
		if sp.End == 0 {
			runs++
		}
		if sp.Start < p.Start {
			early++
		}
		if sp.End > p.End && p.End > 0 {
			late++
		}
	}
	if missing != 1 || twice != 1 || ring != 2 || runs != 1 || early == 0 || late == 0 {
		t.Errorf("missing %d, twice %d, ring %d, running %d, early %d, late %d", missing, twice, ring, runs, early, late)
	}
}

// Every parent comes before its children and holds them, but in the broken one.
func TestInside(t *testing.T) {
	check := func(name string, spans []*Span) {
		seen := map[string]*Span{}
		for i, sp := range spans {
			p := seen[sp.Parent]
			if (p == nil) != (i == 0) || seen[sp.ID] != nil || sp.End < sp.Start {
				t.Fatalf("%s: step %d has no parent before it, an id twice or no time", name, i)
			}
			if p != nil && (sp.Start < p.Start || sp.End > p.End) {
				t.Fatalf("%s: step %d %q isn't inside %q", name, i, sp.Name, p.Name)
			}
			seen[sp.ID] = sp
		}
	}
	for _, n := range []string{"typical", "wide", "deep", "plain", "other"} {
		check(n, named(t, n))
	}
	for sec := int64(1_800_000_000); sec < 1_800_003_600; sec += every {
		var spans []*Span
		for sp := range at(sec).Spans {
			spans = append(spans, sp)
		}
		check(strconv.FormatInt(sec, 10), spans)
	}
}

// over passes both limits of one trace, and is written without being held.
func TestOver(t *testing.T) {
	tr, _ := Named("over")
	n := 0
	for range tr.Spans {
		n++
	}
	var c counter
	if err := WriteOTLP(&c, tr); err != nil {
		t.Fatal(err)
	}
	if n <= 250_000 || c <= 256<<20 {
		t.Fatalf("%d steps, %d bytes", n, c)
	}
}

type counter int64

func (c *counter) Write(p []byte) (int, error) { *c += counter(len(p)); return len(p), nil }

// get asks Serve; the hour is one that has slow requests.
func get(t *testing.T, path string, v url.Values) (int, string) {
	t.Helper()
	if v.Get("start") == "" {
		v.Set("start", "1798696800000000000")
		v.Set("end", "1798700400000000000")
	}
	r := httptest.NewRequest(http.MethodGet, base+path+"?"+v.Encode(), nil)
	w := httptest.NewRecorder()
	Serve(w, r)
	return w.Code, w.Body.String()
}

func into[T any](t *testing.T, path string, v url.Values) T {
	t.Helper()
	code, body := get(t, path, v)
	var out T
	if err := json.Unmarshal([]byte(body), &out); code != 200 || err != nil {
		t.Fatalf("%s %v: %d %v %.200s", path, v, code, err, body)
	}
	return out
}

type otlp struct {
	ResourceSpans []struct {
		ScopeSpans []struct {
			Spans []struct{ SpanID, ParentSpanID, StartTimeUnixNano, EndTimeUnixNano, Name string }
		}
	}
}

func TestServeTrace(t *testing.T) {
	for name, want := range map[string]int{"typical": 66, "broken": len(named(t, "broken")), "deep": 5000} {
		n := 0
		for _, rs := range into[otlp](t, "trace/"+ID(name), url.Values{}).ResourceSpans {
			n += len(rs.ScopeSpans[0].Spans)
		}
		if n != want {
			t.Errorf("%s: %d steps, want %d", name, n, want)
		}
	}
	if code, body := get(t, "trace/0123456789abcdef0123456789abcdef", url.Values{}); code != 404 || body != "trace not found" {
		t.Errorf("%d %s", code, body)
	}
}

type found struct {
	Traces []struct {
		TraceID, RootTraceName string
		DurationMs             int
		SpanSets               []struct {
			Matched int
			Spans   []struct {
				Name       string
				Attributes []struct {
					Key   string
					Value map[string]any
				}
			}
		}
	}
}

func TestServeSearch(t *testing.T) {
	slow := into[found](t, "search", url.Values{"q": {`{ nestedSetParent < 0 && duration > 2s }`}, "limit": {"200"}})
	if len(slow.Traces) < 5 {
		t.Fatalf("%d slow requests in an hour", len(slow.Traces))
	}
	for _, tr := range slow.Traces {
		if tr.DurationMs != 2840 || tr.SpanSets[0].Matched != 1 {
			t.Errorf("%+v", tr)
		}
	}
	// By ids, all steps with what was asked for.
	id := slow.Traces[0].TraceID
	all := into[found](t, "search", url.Values{"q": {fmt.Sprintf(`{ trace:id =~ "%s|ffff" } | select(span:parentID, name, status, resource."service.name")`, id)}, "spss": {"100"}})
	if len(all.Traces) != 1 || all.Traces[0].SpanSets[0].Matched != 66 || len(all.Traces[0].SpanSets[0].Spans) != 66 {
		t.Fatalf("%+v", all)
	}
	sp := all.Traces[0].SpanSets[0].Spans[0]
	if sp.Name != "POST /checkout" || len(sp.Attributes) != 3 || sp.Attributes[2].Key != "service.name" || sp.Attributes[2].Value["stringValue"] != "edge" {
		t.Errorf("%+v", sp)
	}
	// Two steps of one request.
	two := into[found](t, "search", url.Values{"q": {`{ name = "POST /checkout" && duration > 2s } && { span.pool = "features" && status = error }`}, "limit": {"200"}})
	if len(two.Traces) != len(slow.Traces) || two.Traces[0].SpanSets[0].Matched != 5 {
		t.Errorf("%d of %d, %+v", len(two.Traces), len(slow.Traces), two.Traces[0])
	}
}

type lines struct {
	Series []struct {
		Labels []struct {
			Key   string
			Value map[string]any
		}
		Samples []struct {
			TimestampMs string
			Value       float64
		}
	}
}

func (l lines) sum() (n float64) {
	for _, s := range l.Series {
		for _, x := range s.Samples {
			n += x.Value
		}
	}
	return n
}

func TestServeNumbers(t *testing.T) {
	ask := func(q string) lines {
		return into[lines](t, "metrics/query_range", url.Values{"q": {q}, "step": {"600s"}, "start": {"1798696801000000000"}, "end": {"1798700400000000000"}})
	}
	first := `{ nestedSetParent < 0 }`
	n := ask(first + " | count_over_time()")
	if n.Series[0].Labels[0].Value["stringValue"] != "count_over_time" || len(n.Series[0].Samples) != 7 || n.Series[0].Samples[0].TimestampMs != "1798696800000" {
		t.Fatalf("%+v", n)
	}
	if by := ask(first + " | count_over_time() by (name, resource.cloud.region)"); by.sum() != n.sum() || len(by.Series) != 9 || by.Series[0].Labels[1].Key != "resource.cloud.region" {
		t.Errorf("by: %v of %v in %d", by.sum(), n.sum(), len(by.Series))
	}
	h := ask(first + " | histogram_over_time(duration)")
	top := h.Series[len(h.Series)-1].Labels[0]
	if h.sum() != n.sum() || top.Key != "__bucket" {
		t.Errorf("buckets: %v of %v, %v", h.sum(), n.sum(), top)
	}
	if q := ask(first + " | quantile_over_time(duration, .5, .99)"); len(q.Series) != 2 || q.Series[1].Samples[3].Value != 2.84 {
		t.Errorf("quantiles: %+v", q.Series)
	}
	if r := ask(first + " | rate()"); r.Series[0].Samples[1].Value != n.Series[0].Samples[1].Value/600 {
		t.Errorf("rate: %+v", r.Series[0].Samples[1])
	}
	if k := ask("{ } | count_over_time() by (resource.service.name) | topk(2)"); len(k.Series) != 2 {
		t.Errorf("topk: %d", len(k.Series))
	}
	if e := ask(`{ name = "nobody" } | rate()`); len(e.Series) != 1 || e.sum() != 0 {
		t.Errorf("none: %+v", e)
	}
	// The wait is what the slow ones have and the others don't.
	c := ask(`{ } | compare({ trace:duration > 2s }, 10)`)
	share := map[string]float64{}
	for _, s := range c.Series {
		if s.Labels[1].Key == "span.pool.waiting" {
			share[s.Labels[0].Value["stringValue"].(string)]++
		}
	}
	if share["selection"] != 3 || share["baseline"] != 0 || share["selection_total"] != 1 {
		t.Errorf("compare: %v", share)
	}
}

func TestServeTags(t *testing.T) {
	tags := into[struct {
		Scopes []struct {
			Name string
			Tags []string
		}
	}](t, "tags", url.Values{})
	if len(tags.Scopes) != 4 || !strings.Contains(fmt.Sprint(tags.Scopes[2]), "cloud.region") {
		t.Errorf("%+v", tags)
	}
	v := into[struct {
		TagValues []struct{ Type, Value string }
	}](t, "tag/resource.cloud.region/values", url.Values{"q": {"{ status = error }"}})
	if len(v.TagValues) == 0 || v.TagValues[0].Type != "string" {
		t.Errorf("%+v", v)
	}
}

// What isn't made up is refused, never answered wrongly.
func TestRefused(t *testing.T) {
	for q, says := range map[string]string{
		`{ foo`:                 "unexpected",
		`{ } >> { }`:            "isn't made up",
		`{ kind = nil }`:        "intrinsics cannot be nil",
		`{ } | rate() | rate()`: "one metrics function",
		`{ } | histogram_over_time(trace:duration)`: "does not take",
		`{ } && { } | rate()`:                       "takes one",
		`{ .a = "}`:                                 "at byte",
		`{ } | rate() by (`:                         "unexpected",
	} {
		code, body := get(t, "metrics/query_range", url.Values{"q": {q}})
		if code != 400 || !strings.Contains(body, says) {
			t.Errorf("%s: %d %s", q, code, body)
		}
	}
	if code, _ := get(t, "search", url.Values{"q": {"{ }"}, "start": {"0"}}); code != 400 {
		t.Errorf("all of time: %d", code)
	}
}

// A day of the world is quick enough for a page.
func TestDay(t *testing.T) {
	began := time.Now()
	v := url.Values{"q": {"{ } | histogram_over_time(duration)"}, "step": {"600s"}, "start": {"1798614000000000000"}, "end": {"1798700400000000000"}}
	if code, body := get(t, "metrics/query_range", v); code != 200 || !bytes.Contains([]byte(body), []byte("__bucket")) {
		t.Fatalf("%d %.200s", code, body)
	}
	t.Logf("a day in %s", time.Since(began))
}

var update = flag.Bool("update", false, "rewrite wire/fixtures/trace-lines")

// The lines of the small traces are the committed ones, which the stub shows and later parts read; that they are
// what the schema TraceLine says is checked in internal/gateway (TestTraceLineFixtures).
func TestLines(t *testing.T) {
	for _, n := range []string{"typical", "plain", "other"} {
		tr, _ := Named(n)
		var b bytes.Buffer
		if err := WriteLines(&b, tr); err != nil {
			t.Fatal(err)
		}
		file := "../../../../wire/fixtures/trace-lines/" + n + ".ndjson"
		if *update {
			if err := os.WriteFile(file, b.Bytes(), 0o600); err != nil {
				t.Fatal(err)
			}
		}
		want, err := os.ReadFile(file) //nolint:gosec // a fixture
		if err != nil || !bytes.Equal(want, b.Bytes()) {
			t.Errorf("%s: %v; other than the fixture (go test ./internal/pulsusfake/tracegen -update)", n, err)
		}
	}
	for _, n := range []string{"broken", "deep"} {
		tr, _ := Named(n)
		if WriteLines(io.Discard, tr) == nil {
			t.Errorf("%s was written", n)
		}
	}
}
