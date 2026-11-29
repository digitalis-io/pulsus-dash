package pulsusdb

import (
	"net/http"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"
)

// The patterns window of the tests: 12:00–13:00 (s).
const patT0, patT1 = int64(1795089600), int64(1795093200)

// unit:logql-patterns-route (client half): the /patterns request shape PulsusDB answers (the
// native route, ns times, step in ms) and the decoding of its (pattern, level) series.
func TestLogPatternsCall(t *testing.T) {
	body := `{"status":"success","data":[` +
		`{"pattern":"timeout calling payments after <_>","level":"error","samples":[[1795090920,48],[1795090980,50]]},` +
		`{"pattern":"GET <_> <_> <_>","samples":[[1795089600,15]]}]}`
	u := newUpstream(t, answer(200, body, "X-Pulsus-Query-Id", "q-1"))
	c := New(Options{})
	rc := rcFor(testBinding(u.URL))
	r, err := c.LogPatterns(ctxWithin(t, 5*time.Second), rc, PatternsQuery{Query: `{app="x"}`, StartMs: patT0 * 1000, EndMs: patT1 * 1000, StepMs: 60_000})
	if err != nil {
		t.Fatal(err)
	}
	rs := u.requests()
	if len(rs) != 1 || rs[0].Method != http.MethodGet || rs[0].Path != "/api/logs/v1/patterns" {
		t.Fatalf("requests %+v", rs)
	}
	f := rs[0].Form
	var keys []string
	for k := range f {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	if !slices.Equal(keys, []string{"end", "query", "start", "step"}) || f.Get("query") != `{app="x"}` ||
		f.Get("start") != "1795089600000000000" || f.Get("end") != "1795093200000000000" || f.Get("step") != "60000ms" {
		t.Errorf("form %v", f)
	}
	want := []Pattern{
		{Template: "timeout calling payments after <_>", Level: "error", Samples: []PatternSample{{1795090920000, 48}, {1795090980000, 50}}},
		{Template: "GET <_> <_> <_>", Samples: []PatternSample{{1795089600000, 15}}},
	}
	if r.Entries != 2 || len(r.Patterns) != 2 || r.Completeness.QueryID != "q-1" {
		t.Fatalf("result %+v", r)
	}
	for i := range want {
		g := r.Patterns[i]
		if g.Template != want[i].Template || g.Level != want[i].Level || !slices.Equal(g.Samples, want[i].Samples) {
			t.Errorf("pattern %d = %+v, want %+v", i, g, want[i])
		}
	}
}

func TestLogPatternsDecode(t *testing.T) {
	c := New(Options{})
	q := PatternsQuery{Query: `{app="x"}`, StartMs: patT0 * 1000, EndMs: patT1 * 1000, StepMs: 60_000}
	run := func(body string, status int) (*PatternsResult, error) {
		u := newUpstream(t, answer(status, body))
		return c.LogPatterns(ctxWithin(t, 5*time.Second), rcFor(testBinding(u.URL)), q)
	}
	for _, b := range []string{`{"status":"success","data":[]}`, `{"status":"success","data":null}`} {
		if r, err := run(b, 200); err != nil || r.Entries != 0 || r.Patterns == nil || len(r.Patterns) != 0 {
			t.Errorf("%s: %+v, %v", b, r, err)
		}
	}
	// 1 001 entries: the first 1 000 are kept.
	var sb strings.Builder
	sb.WriteString(`{"status":"success","data":[`)
	for i := range 1001 {
		if i > 0 {
			sb.WriteByte(',')
		}
		sb.WriteString(`{"pattern":"p` + strconv.Itoa(i) + ` <_>","level":"info","samples":[[1795089600,1]]}`)
	}
	sb.WriteString(`]}`)
	if r, err := run(sb.String(), 200); err != nil || r.Entries != 1001 || len(r.Patterns) != 1000 || r.Patterns[999].Template != "p999 <_>" {
		t.Errorf("1 001 entries: %+v, %v", r != nil, err)
	}
	for _, b := range []string{
		`{"status":"success","data":{}}`,
		`{"status":"success","data":[{"pattern":1,"samples":[]}]}`,
		`{"status":"success","data":[{"pattern":"a","samples":[[1795089600]]}]}`,
		`{"status":"success","data":[{"pattern":"a","samples":[["x",1]]}]}`,
		`{"status":"success","data":[{"pattern":"a","samples":[[1795089600,-1]]}]}`,
		`{"status":"success","data":[{"pattern":"a","samples":[[1795089600,1.5]]}]}`,
		`{"status":"success","data":[{"samples":[[1795089600,1]]}]}`,
	} {
		if _, err := run(b, 200); kindOf(err) != KindProtocol {
			t.Errorf("%s: %v, want protocol", b, err)
		}
	}
	// PulsusDB refuses a pipeline with a 400 text.
	u := newUpstream(t, func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.WriteHeader(400)
		_, _ = w.Write([]byte("'query' must be a bare stream selector on the patterns endpoint (no pipeline stages)"))
	})
	_, err := c.LogPatterns(ctxWithin(t, 5*time.Second), rcFor(testBinding(u.URL)), q)
	if pe, ok := err.(*Error); !ok || pe.Kind != KindQueryInvalid || !strings.Contains(pe.Message, "bare stream selector") {
		t.Errorf("400: %v", err)
	}
}

func TestLogCount(t *testing.T) {
	const q = `sum(count_over_time({app="x"} |= "timeout" [1h]))`
	for _, c := range []struct {
		body string
		want float64
	}{
		{`{"status":"success","data":{"resultType":"vector","result":[{"metric":{},"value":[1795093200.000,"5"]}],"stats":{"series":1}}}`, 5},
		{`{"status":"success","data":{"resultType":"vector","result":[],"stats":{"series":0}}}`, 0},
		{`{"status":"success","data":{"resultType":"vector","result":[{"metric":{"a":"1"},"value":[1795093200,"2"]},{"metric":{"a":"2"},"value":[1795093200,"3"]}]}}`, 5},
	} {
		u := newUpstream(t, answer(200, c.body))
		n, _, err := New(Options{}).LogCount(ctxWithin(t, 5*time.Second), rcFor(testBinding(u.URL)), CountQuery{Query: q, AtMs: patT1 * 1000})
		if err != nil || n != c.want {
			t.Errorf("%s: %v, %v, want %v", c.body, n, err, c.want)
		}
		rs := u.requests()
		if len(rs) != 1 || rs[0].Path != "/api/logs/v1/query" || rs[0].Form.Get("query") != q || rs[0].Form.Get("time") != "1795093200000000000" {
			t.Errorf("requests %+v", rs)
		}
	}
	u := newUpstream(t, answer(200, `{"status":"success","data":{"resultType":"streams","result":[]}}`))
	if _, _, err := New(Options{}).LogCount(ctxWithin(t, 5*time.Second), rcFor(testBinding(u.URL)), CountQuery{Query: q, AtMs: patT1 * 1000}); kindOf(err) != KindProtocol {
		t.Errorf("streams: %v, want protocol", err)
	}
}
