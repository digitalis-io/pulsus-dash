package gateway

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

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

// reA is A's fragment as the count's regex line filter, written in a "…" string: each white-space
// run matches any run of white space (review #375 r1).
const reA = `timeout[\\s\\v]+calling[\\s\\v]+payments[\\s\\v]+after`

// patCnt is the verification count of A's fragment over text (cnt(x) of plan §5).
func patCnt(text string) string { return `sum(count_over_time(` + text + ` |~ "` + reA + `" [1h]))` }

// patAt is the count's evaluation time for a baseline ending at hiMs: 1 ns before it, so the range
// (hi − 1 ns − len, hi − 1 ns] is the baseline [lo, hi) at ns resolution.
func patAt(hiMs int64) string { return strconv.FormatInt(hiMs*1_000_000-1, 10) }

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
// B̂'s 900, 15 a minute.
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
// there (none: an empty list); count answers a count query (countAnswer).
type patScript struct {
	mu    sync.Mutex
	lists map[string][]string
	count func(query string) string
	// countReq, when set, answers a count from the whole request (lineCount).
	countReq func(r *http.Request) string
}

// setCount and setLists change the script between requests.
func (s *patScript) setCount(f func(string) string) {
	s.mu.Lock()
	s.count = f
	s.mu.Unlock()
}

func (s *patScript) setLists(l map[string][]string) {
	s.mu.Lock()
	s.lists = l
	s.mu.Unlock()
}

// countAnswer is a count's answer: "" an empty vector, "{…" a whole body, "!<status>" that status
// with a text body, else a one-sample vector of the value.
func countAnswer(w http.ResponseWriter, v string) {
	switch {
	case v == "":
		writeJSONBody(w, `{"status":"success","data":{"resultType":"vector","result":[],"stats":{}}}`)
	case strings.HasPrefix(v, "{"):
		writeJSONBody(w, v)
	case strings.HasPrefix(v, "!"):
		code, _ := strconv.Atoi(v[1:])
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.WriteHeader(code)
		_, _ = w.Write([]byte("count failed"))
	default:
		writeJSONBody(w, `{"status":"success","data":{"resultType":"vector","result":[{"metric":{},"value":[1795093200.000,"`+v+`"]}],"stats":{}}}`)
	}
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
			s.mu.Lock()
			f, fr := s.count, s.countReq
			s.mu.Unlock()
			v := ""
			switch {
			case fr != nil:
				v = fr(r)
			case f != nil:
				v = f(r.Form.Get("query"))
			}
			countAnswer(w, v)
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

// patCoverage is completeness.pattern_coverage.
type patCoverage struct {
	ListCap      int  `json:"list_cap"`
	VerifyCap    int  `json:"verify_cap"`
	Candidates   int  `json:"candidates"`
	VerifiedNew  int  `json:"verified_new"`
	VerifiedSeen int  `json:"verified_seen"`
	Unverified   int  `json:"unverified"`
	Saturated    bool `json:"saturated"`
}

// patternsResp is a 200 body, decoded strictly.
type patternsResp struct {
	Kind    string `json:"kind"`
	Planned struct {
		Query    string `json:"query"`
		Expanded string `json:"expanded"`
		Bytes    int    `json:"bytes"`
		StepMs   int64  `json:"step_ms"`
	} `json:"planned"`
	StepMs        int64 `json:"step_ms"`
	BaselineEmpty bool  `json:"baseline_empty"`
	Truncated     bool  `json:"truncated"`
	From          int64 `json:"from"`
	To            int64 `json:"to"`
	AsOf          int64 `json:"as_of"`
	Patterns      []struct {
		Level    string  `json:"level"`
		Template string  `json:"template"`
		Total    int64   `json:"total"`
		Bins     []int64 `json:"bins"`
		Status   string  `json:"status"`
	} `json:"patterns"`
	Statuses     []string `json:"statuses"`
	Completeness *struct {
		Truncated          bool         `json:"truncated"`
		Warnings           []string     `json:"warnings"`
		Infos              []string     `json:"infos"`
		QueryID            string       `json:"query_id"`
		DataAgeMs          *int64       `json:"data_age_ms"`
		ReadCache          string       `json:"read_cache"`
		ReadCacheThroughMs *int64       `json:"read_cache_through_ms"`
		Approximation      string       `json:"approximation"`
		PatternCoverage    *patCoverage `json:"pattern_coverage"`
	} `json:"completeness"`
}

// decodePatterns checks a 200 against LogqlPatternsResponse and its member order (kind, then
// planned) and decodes it strictly.
func decodePatterns(t *testing.T, rec *httptest.ResponseRecorder) patternsResp {
	t.Helper()
	var p patternsResp
	if rec.Code != http.StatusOK {
		t.Errorf("status %d: %s", rec.Code, rec.Body.String())
		return p
	}
	validAgainst(t, "LogqlPatternsResponse", rec.Body.Bytes())
	dec := json.NewDecoder(bytes.NewReader(rec.Body.Bytes()))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&p); err != nil {
		t.Fatalf("body %s: %v", rec.Body.Bytes(), err)
	}
	if !strings.HasPrefix(rec.Body.String(), `{"kind":"`+p.Kind+`","planned":{`) {
		t.Errorf("member order: %s", rec.Body.String())
	}
	return p
}

// coverage is the body's pattern coverage (zero when absent).
func (p patternsResp) coverage() patCoverage {
	if p.Completeness == nil || p.Completeness.PatternCoverage == nil {
		return patCoverage{}
	}
	return *p.Completeness.PatternCoverage
}

// warned reports whether the body's completeness holds the warning w.
func (p patternsResp) warned(w string) bool {
	return p.Completeness != nil && slices.Contains(p.Completeness.Warnings, w)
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

// selectorScript is the §10 "selector only" data: W lists A (error) and B̂ (info), the 7-day
// baseline lists B̂.
func selectorScript() *patScript {
	return &patScript{lists: map[string][]string{
		patNs(patFrom):           {patEntry(tplA, "error", samplesA()...), patEntry(tplB, "info", samplesB()...)},
		patNs(patFrom - patWeek): {patEntry(tplB, "info", [2]int64{(patFrom - patWeek) / 1000, 900})},
	}}
}

// unit:logql-patterns-route (T26-042, T26 §10 "selector only"): A is new and verified by one
// count over the selector at B's end; B̂ is seen.
func TestLogqlPatternsSelectorOnly(t *testing.T) {
	s := selectorScript()
	up := patUpstream(t, s)
	h, _ := queryGateway(t, up.URL, pulsusdb.Options{})
	for _, c := range []struct {
		count, statusA string
		cov            patCoverage
	}{
		{"", "new", patCoverage{1000, 10, 1, 1, 0, 0, false}},
		{"0", "new", patCoverage{1000, 10, 1, 1, 0, 0, false}},
		{"5", "seen", patCoverage{1000, 10, 1, 0, 1, 0, false}},
	} {
		up.reset()
		s.setCount(func(string) string { return c.count })
		rec := postJSON(h, patternsPath, patternsBody(`{app="x"}`, "7d", ""))
		if rec.Code != 200 {
			t.Fatalf("count %q: %d %s", c.count, rec.Code, rec.Body.String())
		}
		p := decodePatterns(t, rec)
		if p.Kind != "patterns" || p.Planned.Query != `{app="x"}` || p.StepMs != 60_000 || p.BaselineEmpty || p.Truncated ||
			len(p.Patterns) != 2 || p.Statuses != nil {
			t.Fatalf("count %q: %s", c.count, rec.Body.String())
		}
		a, b := p.Patterns[0], p.Patterns[1]
		if a.Template != tplA || a.Total != 1832 || a.Status != c.statusA || b.Template != tplB || b.Total != 900 || b.Status != "seen" {
			t.Errorf("count %q: A %+v, B̂ %s %d %s", c.count, a, b.Template, b.Total, b.Status)
		}
		sum := int64(0)
		for _, v := range a.Bins {
			sum += v
		}
		if len(a.Bins) != 60 || sum != 1832 || slices.ContainsFunc(a.Bins[:22], func(v int64) bool { return v != 0 }) || a.Bins[22] != 48 || a.Bins[59] != 56 {
			t.Errorf("A's bins %v", a.Bins)
		}
		if len(b.Bins) != 60 || slices.ContainsFunc(b.Bins, func(v int64) bool { return v != 15 }) {
			t.Errorf("B̂'s bins %v", b.Bins)
		}
		if p.Completeness == nil || p.Completeness.Truncated || p.Completeness.Approximation != "pattern_diff" || p.coverage() != c.cov {
			t.Errorf("count %q: completeness %s", c.count, rec.Body.String())
		}
		rs := up.requests()
		calls := patternCalls(rs)
		w, bl := calls[patNs(patFrom)], calls[patNs(patFrom-patWeek)]
		if len(rs) != 3 || len(calls) != 2 || w.Form.Get("end") != patNs(patTo) || bl.Form.Get("end") != patNs(patTo-patWeek) ||
			w.Form.Get("query") != `{app="x"}` || bl.Form.Get("query") != `{app="x"}` || w.Form.Get("step") != "60000ms" || bl.Form.Get("step") != "60000ms" {
			t.Errorf("count %q: requests %+v", c.count, rs)
		}
		if got := patCountQueries(rs); !slices.Equal(got, []string{patCnt(`{app="x"}`)}) {
			t.Errorf("count queries %q", got)
		}
		for _, r := range rs {
			if r.Path == "/api/logs/v1/query" && r.Form.Get("time") != patAt(patTo-patWeek) {
				t.Errorf("count time %s, want 1 ns before B's end", r.Form.Get("time"))
			}
		}
	}
}

// A count's answer decides A's status (T26-042): a finite value > 0 is seen; all zero and
// complete is new; anything else is unverified.
func TestLogqlPatternsScalarCount(t *testing.T) {
	s := selectorScript()
	up := patUpstream(t, s)
	h, _ := queryGateway(t, up.URL, pulsusdb.Options{})
	const ok = `{"status":"success","data":`
	scalar := func(v string) string { return ok + `{"resultType":"scalar","result":[1795093200,"` + v + `"]}}` }
	vector := func(samples string) string { return ok + `{"resultType":"vector","result":[` + samples + `]}}` }
	sample := func(name, v string) string { return `{"metric":{"a":"` + name + `"},"value":[1795093200,"` + v + `"]}` }
	unverified := patCoverage{1000, 10, 1, 0, 0, 1, false}
	for _, c := range []struct {
		name, body, status string
		cov                patCoverage
	}{
		{"scalar 3", scalar("3"), "seen", patCoverage{1000, 10, 1, 0, 1, 0, false}},
		{"scalar 0", scalar("0"), "new", patCoverage{1000, 10, 1, 1, 0, 0, false}},
		{"scalar NaN", scalar("NaN"), "unverified", unverified},
		{"scalar +Inf", scalar("+Inf"), "unverified", unverified},
		{"vector of NaN", vector(sample("1", "NaN") + "," + sample("2", "NaN")), "unverified", unverified},
		{"string", ok + `{"resultType":"string","result":[1795093200,"x"]}}`, "unverified", unverified},
		{"histograms only", vector(`{"metric":{"a":"1"},"histogram":[1795093200,{"count":"2","sum":"3","buckets":[]}]}`), "unverified", unverified},
		{"empty, truncated", ok + `{"resultType":"vector","truncated":true,"result":[]}}`, "unverified", unverified},
		{"zero, truncated", ok + `{"resultType":"vector","truncated":true,"result":[` + sample("1", "0") + `]}}`, "unverified", unverified},
	} {
		s.setCount(func(string) string { return c.body })
		rec := postJSON(h, patternsPath, patternsBody(`{app="x"}`, "7d", ""))
		p := decodePatterns(t, rec)
		if len(p.Patterns) != 2 || p.Patterns[0].Status != c.status || p.coverage() != c.cov {
			t.Errorf("%s: %s", c.name, rec.Body.String())
		}
		if c.status == "unverified" && !p.warned("NEW not verified for 1 patterns") {
			t.Errorf("%s: no unverified warning in %s", c.name, rec.Body.String())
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
		s.setLists(map[string][]string{patNs(patFrom): {patEntry(tplB, "", samplesB()...)}, patNs(c.lo): {patEntry(tplB, "", [2]int64{c.lo / 1000, 1})}})
		rec := postJSON(h, patternsPath, patternsBody(`{app="x"}`, c.baseline, ""))
		calls := patternCalls(up.requests())
		b, ok := calls[patNs(c.lo)]
		if rec.Code != 200 || len(calls) != 2 || !ok || b.Form.Get("end") != patNs(c.hi) {
			t.Errorf("%s: %d %s, calls %+v", c.baseline, rec.Code, rec.Body.String(), calls)
		}
	}

	// An empty baseline: baseline_empty, every pattern seen, nothing verified.
	up.reset()
	s.setLists(map[string][]string{patNs(patFrom): {patEntry(tplA, "", samplesA()...), patEntry(tplB, "", samplesB()...)}})
	rec := postJSON(h, patternsPath, patternsBody(`{app="x"}`, "7d", ""))
	p := decodePatterns(t, rec)
	if !p.BaselineEmpty || len(p.Patterns) != 2 || p.Patterns[0].Status != "seen" || p.Patterns[1].Status != "seen" ||
		len(up.requests()) != 2 || p.coverage().Candidates != 0 {
		t.Errorf("empty baseline: %s after %d requests", rec.Body.String(), len(up.requests()))
	}

	// 1 000 entries in W or in B: truncated, in the body and its completeness.
	many := make([]string, 1000)
	for i := range many {
		many[i] = patEntry("p"+strconv.Itoa(i)+" <_>", "", [2]int64{patFrom / 1000, 1})
	}
	s.setCount(func(string) string { return "" })
	for _, c := range []struct {
		name string
		w, b []string
	}{{"W", many, []string{patEntry(tplB, "", [2]int64{1, 1})}}, {"B", []string{patEntry(tplB, "", [2]int64{patFrom / 1000, 1})}, many}} {
		s.setLists(map[string][]string{patNs(patFrom): c.w, patNs(patFrom - patWeek): c.b})
		p := decodePatterns(t, postJSON(h, patternsPath, patternsBody(`{app="x"}`, "7d", "")))
		if !p.Truncated || p.Completeness == nil || !p.Completeness.Truncated || len(p.Patterns) != len(c.w) {
			t.Errorf("1 000 in %s: truncated %v, %d patterns", c.name, p.Truncated, len(p.Patterns))
		}
	}
	// 999 entries: not truncated.
	s.setLists(map[string][]string{patNs(patFrom): many[:999], patNs(patFrom - patWeek): many[:999]})
	if p := decodePatterns(t, postJSON(h, patternsPath, patternsBody(`{app="x"}`, "7d", ""))); p.Truncated || p.Completeness == nil || p.Completeness.Truncated {
		t.Error("999 entries: truncated")
	}

	// A template PulsusDB lists at two levels is one row in its first place, the counts summed.
	s.setLists(map[string][]string{
		patNs(patFrom): {patEntry(tplA, "error", [2]int64{patFrom / 1000, 2}), patEntry(tplB, "", [2]int64{patFrom / 1000, 1}),
			patEntry(tplA, "info", [2]int64{patFrom/1000 + 60, 3})},
		patNs(patFrom - patWeek): {patEntry(tplA, "warn", [2]int64{1, 1}), patEntry(tplB, "", [2]int64{1, 1})},
	})
	p = decodePatterns(t, postJSON(h, patternsPath, patternsBody(`{app="x"}`, "7d", "")))
	if len(p.Patterns) != 2 || p.Patterns[0].Template != tplA || p.Patterns[0].Total != 5 || p.Patterns[0].Bins[0] != 2 ||
		p.Patterns[0].Bins[1] != 3 || p.Patterns[0].Status != "seen" || p.Patterns[1].Template != tplB {
		t.Errorf("levels: %+v", p.Patterns)
	}
}

// Totals and bins saturate at 2⁶³ − 1 (T26-042), flagged in the coverage.
func TestLogqlPatternsSaturate(t *testing.T) {
	const maxI64 = int64(9223372036854775807)
	t0 := patFrom / 1000
	s := &patScript{count: func(string) string { return "" }}
	up := patUpstream(t, s)
	h, _ := queryGateway(t, up.URL, pulsusdb.Options{})
	for _, c := range []struct {
		name               string
		first, total, bin0 int64
		saturated          bool
	}{
		{"overflow", maxI64, maxI64, maxI64, true},
		{"at the edge", maxI64 - 6, maxI64, maxI64 - 5, false},
	} {
		s.setLists(map[string][]string{
			patNs(patFrom):           {patEntry(tplA, "error", [2]int64{t0, c.first}, [2]int64{t0, 1}), patEntry(tplA, "info", [2]int64{t0 + 60, 5})},
			patNs(patFrom - patWeek): {patEntry(tplA, "", [2]int64{1, 1})},
		})
		rec := postJSON(h, patternsPath, patternsBody(`{app="x"}`, "7d", ""))
		p := decodePatterns(t, rec)
		if len(p.Patterns) != 1 || p.Patterns[0].Total != c.total || p.Patterns[0].Bins[0] != c.bin0 || p.Patterns[0].Bins[1] != 5 ||
			p.coverage().Saturated != c.saturated {
			t.Errorf("%s: %s", c.name, rec.Body.String())
		}
	}
}

// At most 10 candidates with a fragment are counted, in PulsusDB's order; every other candidate is
// unverified (T26-042).
func TestLogqlPatternsVerifyCap(t *testing.T) {
	w := []string{patEntry("<_> <_>", "", [2]int64{patFrom / 1000, 1})}
	for i := range 12 {
		w = append(w, patEntry("new pattern "+strconv.Itoa(i)+" <_>", "", [2]int64{patFrom / 1000, 1}))
	}
	s := &patScript{lists: map[string][]string{patNs(patFrom): w, patNs(patFrom - patWeek): {patEntry(tplB, "", [2]int64{1, 1})}},
		count: func(q string) string {
			if strings.Contains(q, `pattern[\\s\\v]+3"`) {
				return "1"
			}
			return ""
		}}
	up := patUpstream(t, s)
	h, _ := queryGateway(t, up.URL, pulsusdb.Options{})
	rec := postJSON(h, patternsPath, patternsBody(`{app="x"}`, "7d", ""))
	p := decodePatterns(t, rec)
	var want []string
	for i := range 10 {
		want = append(want, `sum(count_over_time({app="x"} |~ "new[\\s\\v]+pattern[\\s\\v]+`+strconv.Itoa(i)+`" [1h]))`)
	}
	slices.Sort(want)
	if got := patCountQueries(up.requests()); !slices.Equal(got, want) {
		t.Errorf("count queries %q, want %q", got, want)
	}
	if len(p.Patterns) != 13 {
		t.Fatalf("%s", rec.Body.String())
	}
	for i, r := range p.Patterns {
		want := "new"
		switch {
		case i == 0 || i > 10:
			want = "unverified"
		case i == 4:
			want = "seen"
		}
		if r.Status != want {
			t.Errorf("pattern %d %q: %s, want %s", i, r.Template, r.Status, want)
		}
	}
	if cov := p.coverage(); cov != (patCoverage{1000, 10, 13, 9, 1, 3, false}) {
		t.Errorf("coverage %+v", cov)
	}
	if !p.warned("NEW not verified for 3 patterns") {
		t.Errorf("no unverified warning: %s", rec.Body.String())
	}
}

// A failed count leaves its candidate unverified, never new, and the route answers (T26-042).
func TestLogqlPatternsVerifyFails(t *testing.T) {
	s := &patScript{lists: map[string][]string{
		patNs(patFrom):           {patEntry(tplA, "error", samplesA()...), patEntry(tplB, "info", samplesB()...)},
		patNs(patFrom - patWeek): {patEntry(tplB, "info", [2]int64{1, 9})},
	}, count: func(string) string { return "!500" }}
	up := patUpstream(t, s)
	h, logs := queryGateway(t, up.URL, pulsusdb.Options{})
	rec := postJSON(h, patternsPath, patternsBody(`{app="x"}`, "7d", ""))
	p := decodePatterns(t, rec)
	if len(p.Patterns) != 2 || p.Patterns[0].Status != "unverified" || p.Patterns[1].Status != "seen" {
		t.Errorf("statuses: %s", rec.Body.String())
	}
	if cov := p.coverage(); cov != (patCoverage{1000, 10, 1, 0, 0, 1, false}) {
		t.Errorf("coverage %+v", cov)
	}
	if !p.warned("NEW not verified for 1 patterns") {
		t.Errorf("warnings: %s", rec.Body.String())
	}
	if strings.Contains(logs.String(), fragA) {
		t.Errorf("the fragment is in the log: %s", logs.String())
	}
}

// T26 §10 "pipeline": no templates, no upstream call; templates are checked against the first
// selector's baseline and verified over the whole text; the limits of the templates.
func TestLogqlPatternsPipeline(t *testing.T) {
	baselineB := map[string][]string{patNs(patFrom - patWeek): {patEntry(tplB, "info", [2]int64{1, 9})}}
	s := &patScript{lists: baselineB}
	up := patUpstream(t, s)
	h, _ := queryGateway(t, up.URL, pulsusdb.Options{})
	const q = `{app="x"} |= "err"`
	// (a) No templates: the plan only.
	rec := postJSON(h, patternsPath, patternsBody(q, "7d", ""))
	want := `{"kind":"pipeline","planned":{"query":"{app=\"x\"} |= \"err\"","expanded":"{app=\"x\"} |= \"err\"","bytes":18,"step_ms":60000}}`
	if rec.Code != 200 || strings.TrimSpace(rec.Body.String()) != want || len(up.requests()) != 0 {
		t.Errorf("pipeline: %d %s after %d requests", rec.Code, rec.Body.String(), len(up.requests()))
	}
	decodePatterns(t, rec)

	// (b) Templates: B̂ seen, A by its count, "<_>" (no fragment) unverified.
	for _, c := range []struct {
		count string
		want  []string
	}{{"", []string{"seen", "new", "unverified"}}, {"2", []string{"seen", "seen", "unverified"}}} {
		up.reset()
		s.setCount(func(string) string { return c.count })
		tpls, _ := json.Marshal([]string{tplB, tplA, "<_>"})
		rec = postJSON(h, patternsPath, patternsBody(q, "7d", `,"templates":`+string(tpls)))
		if rec.Code != 200 {
			t.Fatalf("templates: %d %s", rec.Code, rec.Body.String())
		}
		p := decodePatterns(t, rec)
		if p.Kind != "statuses" || p.Planned.Query != q || p.BaselineEmpty || p.Truncated || p.Patterns != nil || !slices.Equal(p.Statuses, c.want) ||
			p.Completeness == nil || p.Completeness.Approximation != "pattern_diff" || p.coverage().Candidates != 2 || p.coverage().Unverified != 1 {
			t.Errorf("count %q: %s", c.count, rec.Body.String())
		}
		rs := up.requests()
		calls := patternCalls(rs)
		b, ok := calls[patNs(patFrom-patWeek)]
		if len(calls) != 1 || !ok || b.Form.Get("query") != `{app="x"}` || b.Form.Get("end") != patNs(patTo-patWeek) || b.Form.Get("step") != "60000ms" {
			t.Errorf("patterns calls %+v", calls)
		}
		if got := patCountQueries(rs); !slices.Equal(got, []string{patCnt(q)}) {
			t.Errorf("count queries %q", got)
		}
	}

	// (c) An empty baseline: every status seen, nothing verified.
	up.reset()
	s.setLists(map[string][]string{})
	rec = postJSON(h, patternsPath, patternsBody(q, "prev", `,"templates":["a <_>","b <_>"]`))
	if p := decodePatterns(t, rec); !p.BaselineEmpty || !slices.Equal(p.Statuses, []string{"seen", "seen"}) || len(up.requests()) != 1 {
		t.Errorf("empty baseline: %s after %d requests", rec.Body.String(), len(up.requests()))
	}
	// (d) A selector-only query ignores templates: it answers patterns.
	if p := decodePatterns(t, postJSON(h, patternsPath, patternsBody(`{app="x"}`, "prev", `,"templates":["a"]`))); p.Kind != "patterns" {
		t.Errorf("selector only with templates: kind %s", p.Kind)
	}

	// (e) 200 templates of 512 bytes (multibyte) are accepted.
	s.setLists(baselineB)
	ok512 := strings.Repeat("é", 256)
	list := func(n int, tpl string) string {
		ts := make([]string, n)
		for i := range ts {
			ts[i] = tpl
		}
		b, _ := json.Marshal(ts)
		return string(b)
	}
	if rec := postJSON(h, patternsPath, patternsBody(q, "7d", `,"templates":`+list(200, ok512))); rec.Code != 200 {
		t.Errorf("200 templates: %d %s", rec.Code, rec.Body.String())
	}
	// (f) 0, 201 or one of 513 bytes are refused before any call.
	up.reset()
	for _, c := range []struct{ name, templates string }{
		{"none", `[]`}, {"201", list(201, "t")}, {"513 bytes", `["a","` + ok512 + `a"]`},
	} {
		wantError(t, c.name, postJSON(h, patternsPath, patternsBody(q, "7d", `,"templates":`+c.templates)), 400, "invalid", "/templates", "patterns.templates")
	}
	// (g) Templates with no closed selector: 400 query.invalid with the plan.
	rec = postJSON(h, patternsPath, patternsBody(`{app="x"`, "7d", `,"templates":["a"]`))
	if wantError(t, "unclosed", rec, 400, "invalid", "/query", "query.invalid"); !strings.Contains(rec.Body.String(), `"planned":{`) {
		t.Errorf("unclosed without the plan: %s", rec.Body.String())
	}
	if n := len(up.requests()); n != 0 {
		t.Errorf("%d upstream requests for refused templates or an unclosed selector", n)
	}
	// (h) A count text over the sent-bytes limit is not sent: unverified.
	long := `{app="x"} |= "` + strings.Repeat("a", 65_480) + `"`
	tpls, _ := json.Marshal([]string{tplA})
	rec = postJSON(h, patternsPath, patternsBody(long, "7d", `,"templates":`+string(tpls)))
	if p := decodePatterns(t, rec); !slices.Equal(p.Statuses, []string{"unverified"}) || len(patCountQueries(up.requests())) != 0 {
		t.Errorf("oversized count: statuses %v, %d counts", p.Statuses, len(patCountQueries(up.requests())))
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
		{"templates without a baseline", `{"query":"{a=\"1\"}",` + win + `,"templates":["x"]}`, "invalid", "/baseline", "field.required"},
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

// The board's filters reach both /patterns calls through the planned text (#193).
func TestLogqlPatternsFilters(t *testing.T) {
	up := patUpstream(t, &patScript{lists: map[string][]string{}})
	h, _ := queryGateway(t, up.URL, pulsusdb.Options{})
	rec := postJSON(h, patternsPath, patternsBody(`{app="x"}`, "7d", `,"filters":[{"name":"env","value":"prod"}]`))
	p := decodePatterns(t, rec)
	calls := patternCalls(up.requests())
	if p.Kind != "patterns" || !strings.Contains(p.Planned.Query, `env="prod"`) || len(calls) != 2 {
		t.Fatalf("filters: %s, calls %+v", rec.Body.String(), calls)
	}
	for start, c := range calls {
		if c.Form.Get("query") != p.Planned.Query {
			t.Errorf("call at %s: query %q, want %q", start, c.Form.Get("query"), p.Planned.Query)
		}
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
	for _, body := range []string{
		patternsBody(`{app="x"}`, "7d", ""),
		patternsBody(`{app="x"} |= "err"`, "7d", `,"templates":["a <_>"]`),
	} {
		rec := postJSON(h, patternsPath, body)
		e := wantError(t, "upstream 400", rec, 400, "invalid", "-", "")
		if !strings.Contains(e.Error.Message, "parse error") || e.Error.Hint["position"] != nil {
			t.Errorf("upstream 400: %s", rec.Body.String())
		}
		if !strings.Contains(rec.Body.String(), `"planned":`) {
			t.Errorf("upstream 400 without the plan: %s", rec.Body.String())
		}
	}
}

// The PulsusDB fake answers the patterns route (T26 §10, the e2e:log-patterns data): over
// 12:00–13:00, "timeout calling payments after <_>" first appears at 12:22 and is new against the
// patterns of 7 days earlier and of the hour before.
func TestLogqlPatternsFake(t *testing.T) {
	_, url := fakeharness.Start(t)
	h, _ := queryGateway(t, url, pulsusdb.Options{})
	for _, baseline := range []string{"7d", "prev"} {
		rec := postJSON(h, patternsPath, patternsBody(`{app="checkout"}`, baseline, ""))
		p := decodePatterns(t, rec)
		var news []string
		for _, r := range p.Patterns {
			if r.Status == "new" {
				news = append(news, r.Template)
			}
		}
		if p.Kind != "patterns" || len(p.Patterns) < 3 || p.Patterns[0].Template != tplA || p.Patterns[0].Total != 1832 ||
			!slices.Equal(news, []string{tplA}) || p.BaselineEmpty {
			t.Errorf("fake %s: %s", baseline, rec.Body.String())
		}
	}
	rec := postJSON(h, patternsPath, patternsBody(`{app="checkout"} |= "payments"`, "7d", `,"templates":["`+tplB+`","`+tplA+`"]`))
	if p := decodePatterns(t, rec); !slices.Equal(p.Statuses, []string{"seen", "new"}) {
		t.Errorf("fake statuses: %d %s", rec.Code, rec.Body.String())
	}
}

// patLine is one baseline line PulsusDB holds: its time (ns) and text.
type patLine struct {
	ns   int64
	text string
}

// lineCount answers a verification count as PulsusDB evaluates it: the lines in (time − range,
// time] that match the query's |~ regex.
func lineCount(t *testing.T, lines []patLine) func(*http.Request) string {
	return func(r *http.Request) string {
		q := r.Form.Get("query")
		i := strings.Index(q, ` |~ "`)
		if i < 0 {
			t.Errorf("count without a regex filter: %s", q)
			return ""
		}
		lit, err := strconv.QuotedPrefix(q[i+4:])
		if err != nil {
			t.Errorf("count without a regex filter: %s", q)
			return ""
		}
		expr, _ := strconv.Unquote(lit)
		re := regexp.MustCompile(expr)
		rng, err := time.ParseDuration(strings.TrimSuffix(q[strings.LastIndex(q, " [")+2:], "]))"))
		at, err2 := strconv.ParseInt(r.Form.Get("time"), 10, 64)
		if err != nil || err2 != nil {
			t.Errorf("count range or time: %s at %s", q, r.Form.Get("time"))
			return ""
		}
		n := 0
		for _, l := range lines {
			if l.ns > at-rng.Nanoseconds() && l.ns <= at && re.MatchString(l.text) {
				n++
			}
		}
		if n == 0 {
			return ""
		}
		return strconv.Itoa(n)
	}
}

// A baseline line whose white space differs from the template's (two spaces, a tab) proves the
// pattern seen (review #375 r1, T26-042): the fragment is matched as a regex.
func TestLogqlPatternsVerifyWhitespace(t *testing.T) {
	s := selectorScript()
	loNs := (patFrom - patWeek) * 1_000_000
	s.countReq = lineCount(t, []patLine{{loNs + 60_000_000_000, "timeout  calling\tpayments   after 1500ms"}})
	up := patUpstream(t, s)
	h, _ := queryGateway(t, up.URL, pulsusdb.Options{})
	rec := postJSON(h, patternsPath, patternsBody(`{app="x"}`, "7d", ""))
	if p := decodePatterns(t, rec); len(p.Patterns) != 2 || p.Patterns[0].Status != "seen" || p.coverage().VerifiedSeen != 1 {
		t.Errorf("whitespace: %s", rec.Body.String())
	}
}

// The count covers exactly the baseline [lo, hi) (review #375 r1): a line at lo counts, a line at
// hi does not.
func TestLogqlPatternsVerifyBounds(t *testing.T) {
	loNs, hiNs := (patFrom-patWeek)*1_000_000, (patTo-patWeek)*1_000_000
	const line = "timeout calling payments after 1500ms"
	for _, c := range []struct {
		name   string
		ns     int64
		status string
	}{
		{"at lo", loNs, "seen"}, {"1 ns before lo", loNs - 1, "new"},
		{"1 ns before hi", hiNs - 1, "seen"}, {"at hi", hiNs, "new"},
	} {
		s := selectorScript()
		s.countReq = lineCount(t, []patLine{{c.ns, line}})
		up := patUpstream(t, s)
		h, _ := queryGateway(t, up.URL, pulsusdb.Options{})
		rec := postJSON(h, patternsPath, patternsBody(`{app="x"}`, "7d", ""))
		if p := decodePatterns(t, rec); len(p.Patterns) != 2 || p.Patterns[0].Status != c.status {
			t.Errorf("%s: %s", c.name, rec.Body.String())
		}
	}
}
