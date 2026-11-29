package gateway

import (
	"bytes"
	"encoding/json"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusfake/fakeharness"
)

// The patterns route's test window (T26 §10): W = 12:00–13:00 on 2026-11-19, in ms.
const (
	patternsPath = "/api/dash/v1/query/logql/patterns?tenant=demo"
	patFrom      = int64(1795089600000)
	patTo        = int64(1795093200000)
	patDay       = int64(86_400_000)
	patWeek      = 7 * patDay
	patHour      = int64(3_600_000)
	tplA         = "timeout calling payments after <_>"
	tplB         = "GET <_> <_> <_>"
	fragA        = "timeout calling payments after"
)

// patNs is a ms time as the upstream's ns parameter.
func patNs(ms int64) string { return strconv.FormatInt(ms*1_000_000, 10) }

// patEntry is one /patterns entry: samples (s, count).
func patEntry(tpl, level string, samples ...[2]int64) string {
	t, _ := json.Marshal(tpl)
	var b strings.Builder
	b.WriteString(`{"pattern":` + string(t))
	if level != "" {
		b.WriteString(`,"level":"` + level + `"`)
	}
	b.WriteString(`,"samples":[`)
	for i, s := range samples {
		if i > 0 {
			b.WriteByte(',')
		}
		b.WriteString("[" + strconv.FormatInt(s[0], 10) + "," + strconv.FormatInt(s[1], 10) + "]")
	}
	b.WriteString("]}")
	return b.String()
}

// samplesA are A's 1 832 lines, all from 12:22 (37 minutes of 48 and 56 at 12:59); samplesB are
// B's 900, 15 a minute.
func samplesA() [][2]int64 {
	var s [][2]int64
	for m := int64(22); m < 60; m++ {
		n := int64(48)
		if m == 59 {
			n = 56
		}
		s = append(s, [2]int64{patFrom/1000 + 60*m, n})
	}
	return s
}

func samplesB() [][2]int64 {
	var s [][2]int64
	for m := range int64(60) {
		s = append(s, [2]int64{patFrom/1000 + 60*m, 15})
	}
	return s
}

// patScript is a scripted PulsusDB: lists answers /patterns by its start (ns) with the entries
// there (none: an empty list); count answers a count query with its value ("" = an empty vector).
type patScript struct {
	mu    sync.Mutex
	lists map[string][]string
	count func(query string) string
}

func patUpstream(t *testing.T, s *patScript) *logUpstream {
	return newLogUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/logs/v1/patterns":
			s.mu.Lock()
			es := s.lists[r.Form.Get("start")]
			s.mu.Unlock()
			writeJSONBody(w, `{"status":"success","data":[`+strings.Join(es, ",")+`]}`)
		case "/api/logs/v1/query":
			v := ""
			if s.count != nil {
				v = s.count(r.Form.Get("query"))
			}
			res := ""
			if v != "" {
				res = `{"metric":{},"value":[1795093200.000,"` + v + `"]}`
			}
			writeJSONBody(w, `{"status":"success","data":{"resultType":"vector","result":[`+res+`],"stats":{}}}`)
		default:
			http.Error(w, "unexpected", http.StatusNotFound)
		}
	})
}

// patternsBody is a request body: query, W, baseline and extra members (",…").
func patternsBody(query, baseline, extra string) string {
	q, _ := json.Marshal(query)
	return `{"query":` + string(q) + `,"from":` + strconv.FormatInt(patFrom, 10) + `,"to":` + strconv.FormatInt(patTo, 10) +
		`,"baseline":"` + baseline + `"` + extra + `}`
}

// patternsResp is the 200 body, decoded strictly.
type patternsResp struct {
	Kind          string `json:"kind"`
	StepMs        int64  `json:"step_ms"`
	BaselineEmpty bool   `json:"baseline_empty"`
	Truncated     bool   `json:"truncated"`
	Patterns      []struct {
		Template string  `json:"template"`
		Total    int64   `json:"total"`
		Bins     []int64 `json:"bins"`
		Status   string  `json:"status"`
	} `json:"patterns"`
	Statuses     []string        `json:"statuses"`
	Completeness json.RawMessage `json:"completeness"`
}

func decodePatterns(t *testing.T, rec interface{ Bytes() []byte }) patternsResp {
	t.Helper()
	var p patternsResp
	dec := json.NewDecoder(bytes.NewReader(rec.Bytes()))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&p); err != nil {
		t.Fatalf("body %s: %v", rec.Bytes(), err)
	}
	return p
}

// patternCalls are the /patterns requests, by start.
func patternCalls(rs []upReq) map[string]upReq {
	out := map[string]upReq{}
	for _, r := range rs {
		if r.Path == "/api/logs/v1/patterns" {
			out[r.Form.Get("start")] = r
		}
	}
	return out
}

// patCountQueries are the count requests' queries, sorted.
func patCountQueries(rs []upReq) []string {
	var out []string
	for _, r := range rs {
		if r.Path == "/api/logs/v1/query" {
			out = append(out, r.Form.Get("query"))
		}
	}
	slices.Sort(out)
	return out
}

// unit:logql-patterns-route (T26-042, T26 §10 "selector only"): W lists A (1 832 lines from 12:22)
// and B (900), the 7-day baseline lists B. A is new and verified by one count; B is seen.
func TestLogqlPatternsSelectorOnly(t *testing.T) {
	s := &patScript{lists: map[string][]string{
		patNs(patFrom):           {patEntry(tplA, "error", samplesA()...), patEntry(tplB, "info", samplesB()...)},
		patNs(patFrom - patWeek): {patEntry(tplB, "info", [2]int64{(patFrom - patWeek) / 1000, 900})},
	}}
	up := patUpstream(t, s)
	h, _ := queryGateway(t, up.URL, pulsusdb.Options{})
	for _, c := range []struct {
		count, statusA string
	}{{"", "new"}, {"0", "new"}, {"5", "seen"}} {
		up.reset()
		s.count = func(string) string { return c.count }
		rec := postJSON(h, patternsPath, patternsBody(`{app="x"}`, "7d", ""))
		if rec.Code != 200 {
			t.Fatalf("count %q: %d %s", c.count, rec.Code, rec.Body.String())
		}
		p := decodePatterns(t, rec.Body)
		if p.Kind != "patterns" || p.StepMs != 60_000 || p.BaselineEmpty || p.Truncated || len(p.Patterns) != 2 || p.Statuses != nil {
			t.Fatalf("count %q: %s", c.count, rec.Body.String())
		}
		a, b := p.Patterns[0], p.Patterns[1]
		if a.Template != tplA || a.Total != 1832 || a.Status != c.statusA || b.Template != tplB || b.Total != 900 || b.Status != "seen" {
			t.Errorf("count %q: A %+v, B %s %d %s", c.count, a, b.Template, b.Total, b.Status)
		}
		sum := int64(0)
		for _, v := range a.Bins {
			sum += v
		}
		if len(a.Bins) != 60 || sum != 1832 || slices.ContainsFunc(a.Bins[:22], func(v int64) bool { return v != 0 }) || a.Bins[22] != 48 || a.Bins[59] != 56 {
			t.Errorf("A's bins %v", a.Bins)
		}
		if len(b.Bins) != 60 || slices.ContainsFunc(b.Bins, func(v int64) bool { return v != 15 }) {
			t.Errorf("B's bins %v", b.Bins)
		}
		if !json.Valid(p.Completeness) || !strings.Contains(string(p.Completeness), `"truncated":false`) {
			t.Errorf("completeness %s", p.Completeness)
		}
		rs := up.requests()
		calls := patternCalls(rs)
		w, bl := calls[patNs(patFrom)], calls[patNs(patFrom-patWeek)]
		if len(rs) != 3 || len(calls) != 2 || w.Form.Get("end") != patNs(patTo) || bl.Form.Get("end") != patNs(patTo-patWeek) ||
			w.Form.Get("query") != `{app="x"}` || bl.Form.Get("query") != `{app="x"}` || w.Form.Get("step") != "60000ms" || bl.Form.Get("step") != "60000ms" {
			t.Errorf("count %q: requests %+v", c.count, rs)
		}
		want := []string{`sum(count_over_time({app="x"} |= "` + fragA + `" [1h]))`}
		if got := patCountQueries(rs); !slices.Equal(got, want) {
			t.Errorf("count queries %q, want %q", got, want)
		}
		for _, r := range rs {
			if r.Path == "/api/logs/v1/query" && r.Form.Get("time") != patNs(patTo-patWeek) {
				t.Errorf("count time %s, want B's end", r.Form.Get("time"))
			}
		}
	}
}

// The baselines (T26 §10 "baselines"), an empty baseline, the 1 000-entry cut and one row per
// template across levels.
func TestLogqlPatternsBaselines(t *testing.T) {
	s := &patScript{lists: map[string][]string{}}
	up := patUpstream(t, s)
	h, _ := queryGateway(t, up.URL, pulsusdb.Options{})
	for _, c := range []struct {
		baseline string
		lo, hi   int64
	}{
		{"prev", patFrom - patHour, patFrom}, {"1d", patFrom - patDay, patTo - patDay}, {"7d", patFrom - patWeek, patTo - patWeek},
	} {
		up.reset()
		s.lists = map[string][]string{patNs(patFrom): {patEntry(tplB, "", samplesB()...)}, patNs(c.lo): {patEntry(tplB, "", [2]int64{c.lo / 1000, 1})}}
		rec := postJSON(h, patternsPath, patternsBody(`{app="x"}`, c.baseline, ""))
		calls := patternCalls(up.requests())
		b, ok := calls[patNs(c.lo)]
		if rec.Code != 200 || len(calls) != 2 || !ok || b.Form.Get("end") != patNs(c.hi) {
			t.Errorf("%s: %d %s, calls %+v", c.baseline, rec.Code, rec.Body.String(), calls)
		}
	}

	// An empty baseline: baselineEmpty, every pattern seen and nothing verified.
	up.reset()
	s.lists = map[string][]string{patNs(patFrom): {patEntry(tplA, "", samplesA()...), patEntry(tplB, "", samplesB()...)}}
	rec := postJSON(h, patternsPath, patternsBody(`{app="x"}`, "7d", ""))
	p := decodePatterns(t, rec.Body)
	if !p.BaselineEmpty || len(p.Patterns) != 2 || p.Patterns[0].Status != "seen" || p.Patterns[1].Status != "seen" || len(up.requests()) != 2 {
		t.Errorf("empty baseline: %s after %d requests", rec.Body.String(), len(up.requests()))
	}

	// 1 000 entries in W or in B: truncated.
	many := make([]string, 1000)
	for i := range many {
		many[i] = patEntry("p"+strconv.Itoa(i)+" <_>", "", [2]int64{patFrom / 1000, 1})
	}
	for _, c := range []struct {
		name string
		w, b []string
	}{{"W", many, []string{patEntry(tplB, "", [2]int64{1, 1})}}, {"B", []string{patEntry(tplB, "", [2]int64{patFrom / 1000, 1})}, many}} {
		s.lists = map[string][]string{patNs(patFrom): c.w, patNs(patFrom - patWeek): c.b}
		s.count = func(string) string { return "" }
		rec := postJSON(h, patternsPath, patternsBody(`{app="x"}`, "7d", ""))
		if p := decodePatterns(t, rec.Body); rec.Code != 200 || !p.Truncated || len(p.Patterns) != len(c.w) {
			t.Errorf("1 000 in %s: %d truncated %v, %d patterns", c.name, rec.Code, p.Truncated, len(p.Patterns))
		}
	}
	// 999 entries: not truncated.
	s.lists = map[string][]string{patNs(patFrom): many[:999], patNs(patFrom - patWeek): many[:999]}
	if p := decodePatterns(t, postJSON(h, patternsPath, patternsBody(`{app="x"}`, "7d", "")).Body); p.Truncated {
		t.Error("999 entries: truncated")
	}

	// A template PulsusDB lists at two levels is one row in its first place, the counts summed.
	s.lists = map[string][]string{
		patNs(patFrom): {patEntry(tplA, "error", [2]int64{patFrom / 1000, 2}), patEntry(tplB, "", [2]int64{patFrom / 1000, 1}),
			patEntry(tplA, "info", [2]int64{patFrom/1000 + 60, 3})},
		patNs(patFrom - patWeek): {patEntry(tplA, "warn", [2]int64{1, 1}), patEntry(tplB, "", [2]int64{1, 1})},
	}
	p = decodePatterns(t, postJSON(h, patternsPath, patternsBody(`{app="x"}`, "7d", "")).Body)
	if len(p.Patterns) != 2 || p.Patterns[0].Template != tplA || p.Patterns[0].Total != 5 || p.Patterns[0].Bins[0] != 2 ||
		p.Patterns[0].Bins[1] != 3 || p.Patterns[0].Status != "seen" || p.Patterns[1].Template != tplB {
		t.Errorf("levels: %+v", p.Patterns)
	}
}

// At most NEW_VERIFY (10) new patterns with a fragment are verified, in PulsusDB's order; a new
// pattern without a fragment is not verified and stays new.
func TestLogqlPatternsVerifyCap(t *testing.T) {
	w := []string{patEntry("<_> <_>", "", [2]int64{patFrom / 1000, 1})}
	for i := range 12 {
		w = append(w, patEntry("new pattern "+strconv.Itoa(i)+" <_>", "", [2]int64{patFrom / 1000, 1}))
	}
	s := &patScript{lists: map[string][]string{patNs(patFrom): w, patNs(patFrom - patWeek): {patEntry(tplB, "", [2]int64{1, 1})}},
		count: func(q string) string {
			if strings.Contains(q, `"new pattern 3"`) {
				return "1"
			}
			return ""
		}}
	up := patUpstream(t, s)
	h, _ := queryGateway(t, up.URL, pulsusdb.Options{})
	rec := postJSON(h, patternsPath, patternsBody(`{app="x"}`, "7d", ""))
	p := decodePatterns(t, rec.Body)
	var want []string
	for i := range 10 {
		want = append(want, `sum(count_over_time({app="x"} |= "new pattern `+strconv.Itoa(i)+`" [1h]))`)
	}
	slices.Sort(want)
	if got := patCountQueries(up.requests()); !slices.Equal(got, want) {
		t.Errorf("count queries %q, want %q", got, want)
	}
	if len(p.Patterns) != 13 {
		t.Fatalf("%s", rec.Body.String())
	}
	for i, r := range p.Patterns {
		if want := "new"; (i == 4 && r.Status != "seen") || (i != 4 && r.Status != want) {
			t.Errorf("pattern %d %q: %s", i, r.Template, r.Status)
		}
	}
}

// T26 §10 "pipeline": no templates, no upstream call; templates are checked against the first
// selector's baseline and verified over the whole text; the limits of the templates.
func TestLogqlPatternsPipeline(t *testing.T) {
	s := &patScript{lists: map[string][]string{patNs(patFrom - patWeek): {patEntry(tplB, "info", [2]int64{1, 9})}}}
	up := patUpstream(t, s)
	h, _ := queryGateway(t, up.URL, pulsusdb.Options{})
	const q = `{app="x"} |= "err"`
	rec := postJSON(h, patternsPath, patternsBody(q, "7d", ""))
	if rec.Code != 200 || strings.TrimSpace(rec.Body.String()) != `{"kind":"pipeline"}` || len(up.requests()) != 0 {
		t.Errorf("pipeline: %d %s after %d requests", rec.Code, rec.Body.String(), len(up.requests()))
	}

	for _, c := range []struct {
		count string
		want  []string
	}{{"", []string{"seen", "new", "new"}}, {"2", []string{"seen", "seen", "new"}}} {
		up.reset()
		s.count = func(string) string { return c.count }
		tpls, _ := json.Marshal([]string{tplB, tplA, "<_>"})
		rec = postJSON(h, patternsPath, patternsBody(q, "7d", `,"templates":`+string(tpls)))
		if rec.Code != 200 {
			t.Fatalf("templates: %d %s", rec.Code, rec.Body.String())
		}
		p := decodePatterns(t, rec.Body)
		if p.Kind != "statuses" || p.BaselineEmpty || p.Truncated || p.Patterns != nil || !slices.Equal(p.Statuses, c.want) || len(p.Completeness) == 0 {
			t.Errorf("count %q: %s", c.count, rec.Body.String())
		}
		rs := up.requests()
		calls := patternCalls(rs)
		b, ok := calls[patNs(patFrom-patWeek)]
		if len(calls) != 1 || !ok || b.Form.Get("query") != `{app="x"}` || b.Form.Get("end") != patNs(patTo-patWeek) || b.Form.Get("step") != "60000ms" {
			t.Errorf("patterns calls %+v", calls)
		}
		if got := patCountQueries(rs); !slices.Equal(got, []string{`sum(count_over_time({app="x"} |= "err" |= "` + fragA + `" [1h]))`}) {
			t.Errorf("count queries %q", got)
		}
	}

	// An empty baseline: every status seen, nothing verified.
	up.reset()
	s.lists = map[string][]string{}
	rec = postJSON(h, patternsPath, patternsBody(q, "prev", `,"templates":["a <_>","b <_>"]`))
	if p := decodePatterns(t, rec.Body); !p.BaselineEmpty || !slices.Equal(p.Statuses, []string{"seen", "seen"}) || len(up.requests()) != 1 {
		t.Errorf("empty baseline: %s after %d requests", rec.Body.String(), len(up.requests()))
	}
	// A selector-only query ignores templates: it answers patterns.
	if p := decodePatterns(t, postJSON(h, patternsPath, patternsBody(`{app="x"}`, "prev", `,"templates":["a"]`)).Body); p.Kind != "patterns" {
		t.Errorf("selector only with templates: kind %s", p.Kind)
	}

	// 200 templates of 512 bytes (multibyte) are accepted; 0, 201 or one of 513 bytes are not.
	ok512 := strings.Repeat("é", 256)
	list := func(n int, last string) string {
		ts := make([]string, n)
		for i := range ts {
			ts[i] = "t" + strconv.Itoa(i)
		}
		if n > 0 && last != "" {
			ts[n-1] = last
		}
		b, _ := json.Marshal(ts)
		return string(b)
	}
	if rec := postJSON(h, patternsPath, patternsBody(q, "7d", `,"templates":`+list(200, ok512))); rec.Code != 200 {
		t.Errorf("200 templates: %d %s", rec.Code, rec.Body.String())
	}
	up.reset()
	for _, c := range []struct{ name, templates string }{
		{"none", `[]`}, {"201", list(201, "")}, {"513 bytes", list(3, ok512+"a")},
	} {
		wantError(t, c.name, postJSON(h, patternsPath, patternsBody(q, "7d", `,"templates":`+c.templates)), 400, "invalid", "/templates", "patterns.templates")
	}
	if n := len(up.requests()); n != 0 {
		t.Errorf("%d upstream requests for refused templates", n)
	}
}

// The request checks (T26-042) and the virtual guard before any upstream call (T26 §8).
func TestLogqlPatternsRefusals(t *testing.T) {
	up := patUpstream(t, &patScript{lists: map[string][]string{}})
	h, _ := queryGateway(t, up.URL, pulsusdb.Options{})
	win := `"from":` + strconv.FormatInt(patFrom, 10) + `,"to":` + strconv.FormatInt(patTo, 10)
	for _, c := range []struct {
		name, body, code, pointer, key string
	}{
		{"not an object", `[]`, "invalid", "", "body.invalid"},
		{"unknown field", patternsBody(`{app="x"}`, "7d", `,"x":1`), "invalid", "/x", "field.unknown"},
		{"width_px is not a member", patternsBody(`{app="x"}`, "7d", `,"width_px":10`), "invalid", "/width_px", "field.unknown"},
		{"missing query", `{` + win + `,"baseline":"7d"}`, "invalid", "/query", "field.required"},
		{"missing from", `{"query":"{a=\"1\"}","to":1,"baseline":"7d"}`, "invalid", "/from", "field.required"},
		{"missing to", `{"query":"{a=\"1\"}","from":1,"baseline":"7d"}`, "invalid", "/to", "field.required"},
		{"missing baseline", `{"query":"{a=\"1\"}",` + win + `}`, "invalid", "/baseline", "field.required"},
		{"bad baseline", patternsBody(`{app="x"}`, "2d", ""), "invalid", "/baseline", "field.range"},
		{"from after to", `{"query":"{a=\"1\"}","from":5,"to":5,"baseline":"prev"}`, "invalid", "/to", "field.range"},
		{"negative from", `{"query":"{a=\"1\"}","from":-1,"to":5,"baseline":"prev"}`, "invalid", "/from", "field.range"},
		{"to beyond", `{"query":"{a=\"1\"}","from":1,"to":9223372036855,"baseline":"prev"}`, "invalid", "/to", "field.range"},
		{"baseline before 1970", `{"query":"{a=\"1\"}","from":1000,"to":2000,"baseline":"1d"}`, "invalid", "/baseline", "field.range"},
		{"timeout", patternsBody(`{app="x"}`, "7d", `,"timeout_ms":1`), "invalid", "/timeout_ms", "field.range"},
		{"reserved", patternsBody(`{source="pulsus-dash"}`, "7d", ""), "virtual_unsupported", "/query", "query.reserved"},
		{"reserved in a pipeline", patternsBody(`{source="pulsus-dash"} |= "a"`, "7d", ""), "virtual_unsupported", "/query", "query.reserved"},
		{"reserved with templates", patternsBody(`{source="pulsus-dash"} |= "a"`, "7d", `,"templates":["a"]`), "virtual_unsupported", "/query", "query.reserved"},
		{"reserved second selector", patternsBody(`{a="1"} or {source="pulsus-dash"}`, "7d", ""), "virtual_unsupported", "/query", "query.reserved"},
		{"missing variable", patternsBody(`{app="$app"}`, "7d", ""), "invalid", "/vars/app", "variable.missing"},
	} {
		wantError(t, c.name, postJSON(h, patternsPath, c.body), 400, c.code, c.pointer, c.key)
	}
	if n := len(up.requests()); n != 0 {
		t.Errorf("%d upstream requests for refused bodies", n)
	}
	// Variables are substituted before the calls.
	rec := postJSON(h, patternsPath, patternsBody(`{app="$app"}`, "7d", `,"vars":{"app":"y"}`))
	if calls := patternCalls(up.requests()); rec.Code != 200 || len(calls) != 2 || calls[patNs(patFrom)].Form.Get("query") != `{app="y"}` {
		t.Errorf("vars: %d %s, calls %+v", rec.Code, rec.Body.String(), calls)
	}
}

// PulsusDB's errors map as on the volume route (T26-042): its 400 text is an invalid query.
func TestLogqlPatternsUpstreamError(t *testing.T) {
	up := newLogUpstream(t, func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.WriteHeader(http.StatusBadRequest)
		_, _ = w.Write([]byte("parse error at byte 3: unexpected"))
	})
	h, _ := queryGateway(t, up.URL, pulsusdb.Options{})
	rec := postJSON(h, patternsPath, patternsBody(`{app="x"}`, "7d", ""))
	e := wantError(t, "upstream 400", rec, 400, "invalid", "-", "")
	if !strings.Contains(e.Error.Message, "parse error") || e.Error.Hint["position"] != nil {
		t.Errorf("upstream 400: %s", rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), `"planned":`) {
		t.Errorf("upstream 400 without the plan: %s", rec.Body.String())
	}
}

// The PulsusDB fake answers the patterns route (T26 §10, the e2e:log-patterns data): over
// 12:00–13:00, "timeout calling payments after <_>" first appears at 12:22 and is new against the
// patterns of 7 days earlier.
func TestLogqlPatternsFake(t *testing.T) {
	_, url := fakeharness.Start(t)
	h, _ := queryGateway(t, url, pulsusdb.Options{})
	rec := postJSON(h, patternsPath, patternsBody(`{app="checkout"}`, "7d", ""))
	if rec.Code != 200 {
		t.Fatalf("%d %s", rec.Code, rec.Body.String())
	}
	p := decodePatterns(t, rec.Body)
	var news []string
	for _, r := range p.Patterns {
		if r.Status == "new" {
			news = append(news, r.Template)
		}
	}
	if p.Kind != "patterns" || len(p.Patterns) < 3 || p.Patterns[0].Template != tplA || p.Patterns[0].Total != 1832 ||
		!slices.Equal(news, []string{tplA}) || p.BaselineEmpty {
		t.Errorf("fake: %s", rec.Body.String())
	}
	rec = postJSON(h, patternsPath, patternsBody(`{app="checkout"} |= "payments"`, "7d", `,"templates":["`+tplB+`","timeout calling payments after <_>"]`))
	if p := decodePatterns(t, rec.Body); rec.Code != 200 || !slices.Equal(p.Statuses, []string{"seen", "new"}) {
		t.Errorf("fake statuses: %d %s", rec.Code, rec.Body.String())
	}
}
