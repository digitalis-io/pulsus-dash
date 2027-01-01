package gateway

import (
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"net/http"
	"net/http/httptest"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
)

const beginPath = "/api/dash/v1/query/logql/begin?tenant=demo"

// streams are n log streams with these labels, with so many bytes together, on one day of the month or (0) on all.
type streams struct {
	labels string // a=b c=d
	n      int
	bytes  int64
	day    int
	since  int64 // ms; 0: always
}

func (s streams) has() map[string]string {
	out := map[string]string{}
	for _, x := range strings.Fields(s.labels) {
		name, value, _ := strings.Cut(x, "=")
		out[name] = value
	}
	return out
}

// logWorld is a database of log streams. With a limit it refuses a selector of more streams.
type logWorld struct {
	streams []streams
	limit   int
	silent  *regexp.Regexp // of what it is asked: kind, then selector
	slow    time.Duration  // of every answer
	lines   lineSource
	mu      sync.Mutex
	asked   []string
}

var (
	patterns   sync.Map // text → *regexp.Regexp
	oneMatcher = regexp.MustCompile(`([a-z_]+)(=~|!~|!=|=)("(?:[^"\\]|\\.)*")`)
	beginKinds = map[string]string{"/api/logs/v1/detected_labels": "labels", "/api/logs/v1/volume": "sizes", "/api/logs/v1/patterns": "kinds", "/api/logs/v1/query": "count"}
)

func (s *logWorld) fit(r *http.Request) (out []streams) {
	ns, _ := strconv.ParseInt(r.Form.Get("end"), 10, 64)
	day := time.Unix(0, ns-1).UTC().Day()
	matchers := oneMatcher.FindAllStringSubmatch(r.Form.Get("query"), -1)
	for _, x := range s.streams {
		has, ok := x.has(), (x.day == 0 || x.day == day) && x.since*1e6 < ns
		for _, m := range matchers {
			text, _ := strconv.Unquote(m[3])
			yes := has[m[1]] == text
			if strings.HasSuffix(m[2], "~") {
				re, ok := patterns.Load(text)
				if !ok {
					re, _ = patterns.LoadOrStore(text, regexp.MustCompile("^(?:"+text+")$"))
				}
				yes = re.(*regexp.Regexp).MatchString(has[m[1]])
			}
			ok = ok && yes != (m[2][0] == '!')
		}
		if ok {
			out = append(out, x)
		}
	}
	return out
}

func (s *logWorld) serve(w http.ResponseWriter, r *http.Request) {
	kind := beginKinds[r.URL.Path]
	if strings.HasSuffix(r.URL.Path, "/values") {
		kind = "values"
	}
	if kind == "" {
		kind = "lines"
	}
	query := r.Form.Get("query")
	s.mu.Lock()
	s.asked = append(s.asked, kind+" "+query)
	silent := s.silent != nil && s.silent.MatchString(kind+" "+query)
	s.mu.Unlock()
	if silent {
		<-r.Context().Done()
		return
	}
	time.Sleep(s.slow)
	fit, values := s.fit(r), map[string]map[string]int64{} // of a label, the bytes of each
	n := 0
	for _, x := range fit {
		n += x.n
		for name, v := range x.has() {
			if values[name] == nil {
				values[name] = map[string]int64{}
			}
			values[name][v] += x.bytes
		}
	}
	if s.limit > 0 && n > s.limit && kind != "labels" && kind != "values" {
		w.WriteHeader(422)
		_, _ = fmt.Fprintf(w, "query too broad: resolved %d streams, exceeding the cap", n)
		return
	}
	switch kind {
	case "labels":
		var ls []string
		for name, v := range values {
			ls = append(ls, fmt.Sprintf(`{"label":%q,"cardinality":%d}`, name, len(v)))
		}
		writeJSONBody(w, `{"detectedLabels":[`+strings.Join(ls, ",")+`]}`)
	case "values":
		name := strings.Split(r.URL.Path, "/")[5]
		b, _ := json.Marshal(slices.Sorted(maps.Keys(values[name])))
		writeJSONBody(w, `{"status":"success","data":`+string(b)+`}`)
	case "sizes":
		var out []string
		add := func(name, value string, bytes int64) {
			out = append(out, fmt.Sprintf(`{"metric":{%q:%q},"value":[1,"%d"]}`, name, value, bytes))
		}
		by := r.Form.Get("targetLabels")
		for v, bytes := range values[by] {
			add(by, v, bytes)
		}
		if r.Form.Get("aggregateBy") == "labels" {
			for name, v := range values {
				sum := int64(0)
				for _, bytes := range v {
					sum += bytes
				}
				add(name, "", sum)
			}
		}
		writeJSONBody(w, `{"status":"success","data":{"resultType":"vector","result":[`+strings.Join(out, ",")+`]}}`)
	case "kinds":
		start, _ := strconv.ParseInt(r.Form.Get("start"), 10, 64)
		at := [2]int64{start / 1e9, 7}
		es := []string{patEntry("always <_>", "info", at)}
		if start/1e6 > toMs-2*time.Hour.Milliseconds() {
			es = append(es, patEntry("sometimes <_>", "info", [2]int64{at[0], 2}), patEntry("sometimes <_>", "error", at))
		}
		writeJSONBody(w, `{"status":"success","data":[`+strings.Join(es, ",")+`]}`)
	case "count":
		countAnswer(w, "")
	default:
		s.lines.serve(w, r)
	}
}

func (s *logWorld) hush(silent *regexp.Regexp) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.silent = silent
}

// began are the reads since the last call, but for those of a kind in but.
func (s *logWorld) began(but ...string) (out []string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, x := range s.asked {
		if kind, _, _ := strings.Cut(x, " "); !slices.Contains(but, kind) {
			out = append(out, x)
		}
	}
	s.asked = nil
	return out
}

type logsVisit struct {
	*logWorld
	t       *testing.T
	a       *analysisRoutes
	now     time.Time
	binding core.TenantBinding
	token   uuid.UUID
	scope   core.DataScope
	secret  string
	back    time.Duration // of the time that is looked at
}

func visitLogs(t *testing.T, s *logWorld) *logsVisit {
	t.Helper()
	s.lines.everyMs, s.lines.line = 1000, statusLine
	v := visitLogsOf(t, s.serve, 0)
	v.logWorld = s
	return v
}

func visitLogsOf(t *testing.T, serve http.HandlerFunc, places int) *logsVisit {
	t.Helper()
	u := newLogUpstream(t, serve)
	v := &logsVisit{t: t, now: time.UnixMilli(toMs), scope: core.FullTenantScope(), secret: "u:a-long-password-1"}
	v.a = analysisServer(u.URL, pulsusdb.Options{TenantConcurrency: places, Secrets: func(string) (string, error) { return v.secret, nil }})
	v.binding = core.TenantBinding{OrgID: pdbOrg, ID: demoBindingID, Slug: "demo", DatasourceURL: u.URL, Kind: "pulsusdb", CredentialsRef: "env:X"}
	v.a.q.d.Now = func() time.Time { return v.now }
	v.a.q.d.Bootstrap = func(context.Context) (core.BootstrapView, error) {
		return core.BootstrapView{Org: core.Org{ID: pdbOrg}, Bindings: []core.TenantBinding{v.binding}}, nil
	}
	v.a.beginRead, v.a.beginIn = 300*time.Millisecond, 2*time.Second
	return v
}

func (v *logsVisit) ask(h http.HandlerFunc, path, body string) *httptest.ResponseRecorder {
	rc := &core.RequestCtx{Principal: core.LocalPrincipal, Scope: v.scope}
	rc.Actor.Token = v.token
	r := httptest.NewRequest("POST", path, strings.NewReader(body))
	w := httptest.NewRecorder()
	h(w, r.WithContext(context.WithValue(r.Context(), requestCtxKey{}, rc)))
	return w
}

func (v *logsVisit) once(over time.Duration, more string) api.LogqlBeginResponse {
	v.t.Helper()
	to := v.now.Add(-v.back).UnixMilli()
	return getJSON[api.LogqlBeginResponse](v.t, v.ask(v.a.serveBegin, beginPath, fmt.Sprintf(`{"from":%d,"to":%d%s}`, to-over.Milliseconds(), to, more)))
}

// begin asks as a page does, until nothing more follows.
func (v *logsVisit) begin(more string) (out api.LogqlBeginResponse) {
	v.t.Helper()
	eventually(v.t, "nothing more follows", func() bool { out = v.once(time.Hour, more); return !out.Pending })
	return out
}

// saidOf is an answer in short.
func saidOf(x api.LogqlBeginResponse) string {
	out := "no query"
	if x.Text != nil {
		out = *x.Text
	}
	for _, w := range x.Without {
		out += " without " + w.Value
		if w.Share != nil {
			out += fmt.Sprintf(" %.2f", *w.Share)
		}
	}
	if x.Reason != nil {
		out += " " + string(*x.Reason)
	}
	return out + " " + string(x.Covers)
}

// shops are n services of a stream each in two zones, and the large ones with 1,000 streams; the zones have a part without a service.
func shops(n int, large ...string) []streams {
	out := []streams{}
	for i := range n {
		out = append(out, streams{labels: fmt.Sprintf("service=svc-%02d zone=z%d site=s", i, i%2), n: 1, bytes: 10})
	}
	for _, l := range large {
		for z := range 20 {
			out = append(out, streams{labels: fmt.Sprintf("service=%s zone=z%d site=s", l, z%2), n: 50, bytes: int64(n)})
		}
	}
	return out
}

// itest:log-begin (T07-042).
func TestLogBegin(t *testing.T) {
	elsewhere := streams{labels: "host=h1", n: 1, bytes: 5}
	parts := func(s []streams) []streams { // ten racks, none of which has too many streams
		for i := range s {
			s[i].labels += fmt.Sprintf(" rack=r%d", i%10)
		}
		return s
	}
	both := func(a []streams, b ...streams) []streams { return append(a, b...) }
	for _, c := range []struct {
		name    string
		streams []streams
		limit   int
		more    string
		want    string
	}{
		{"all have it", shops(9), 0, "", `{service=~".+"} unknown`},
		{"the most data, not the fewest values", both([]streams{{labels: "one=x service=a", n: 1, bytes: 60}, {labels: "two=y service=b", n: 1, bytes: 40}}, elsewhere), 0, "", `{service=~".+"} some`},
		{"no label in common", []streams{{labels: "a=x", n: 1, bytes: 9}, {labels: "b=y", n: 1, bytes: 7}}, 0, "", `{a=~".+"} some`},
		{"under a filter", shops(9), 0, `,"filters":[{"name":"zone","value":"z1"}]`, `{service=~".+"} unknown`},
		{"no lines", nil, 0, "", `no query no_labels unknown`},
		{"one large value", parts(shops(20, "edge")), 300, "", `{service=~".+", service!="edge"} without edge 0.67 unknown`},
		{"three", parts(shops(20, "edge", "mesh", "dns$x")), 300, "", `{service=~".+", service!~"dns\\\x24x|edge|mesh"} without dns$x 0.29 without edge 0.29 without mesh 0.29 unknown`},
		{"one large value that can't be read in parts", shops(20, "edge"), 300, "", `{service=~".+", service!="edge"} without edge unknown`},
		{"six", shops(20, "l1", "l2", "l3", "l4", "l5", "l6"), 300, "", `no query refused unknown`},
		{"one that is only too large with the others", shops(200, "edge"), 1100, "", `{service=~".+", service!="edge"} without edge 0.67 unknown`},
		{"too many together", shops(40), 30, "", `{zone=~".+", zone!="z0"} without z0 0.50 unknown`},
	} {
		t.Run(c.name, func(t *testing.T) {
			v := visitLogs(t, &logWorld{streams: c.streams, limit: c.limit})
			out := v.begin(c.more)
			if got := saidOf(out); got != c.want {
				t.Errorf("got  %s\nwant %s\n%s", got, c.want, strings.Join(v.began(), "\n"))
			}
			if out.Text == nil {
				return
			}
			// The query that is given runs, as written.
			rec := v.ask(v.a.serveFields, fieldsPath, fmt.Sprintf(`{"query":%q,"from":%d,"to":%d}`, *out.Text, fromMs, toMs))
			if rec.Code != 200 {
				t.Errorf("%s: %d %s", *out.Text, rec.Code, rec.Body)
			}
		})
	}
}

// Few reads, whatever is refused, in one look.
func TestLogBeginReads(t *testing.T) {
	v := visitLogs(t, &logWorld{streams: shops(9)})
	v.once(time.Hour, "")
	if n := len(v.began()); n > 6 {
		t.Errorf("%d reads", n)
	}
	v.now = v.now.Add(50 * time.Minute)
	if out := v.once(time.Hour, ""); out.Pending || len(v.began()) != 0 {
		t.Errorf("later that day: %+v", out)
	}
	for _, large := range [][]string{{"edge"}, {"l1", "l2", "l3", "l4", "l5", "l6"}} {
		v = visitLogs(t, &logWorld{streams: shops(100, large...), limit: 300})
		for first := true; ; first = false {
			out := v.once(time.Hour, "")
			if first && !out.Pending {
				t.Error("nothing was left to be read")
			}
			eventually(t, "the run is over", func() bool { return v.a.flights.waitingFor() == 0 })
			if n := len(v.began()); n > beginReads {
				t.Errorf("%d reads in one look", n)
			}
			if !out.Pending {
				break
			}
		}
	}
	// What is used on shared boards goes first, so it wins among equals.
	v = visitLogs(t, &logWorld{streams: []streams{{labels: "a=x b=y c=z", n: 1, bytes: 9}}})
	v.a.q.d.BoardLogQueries = boardQueries(core.BoardQuery{Text: `rate({b=~"$v", x="a=1"} |= "c=" [5m])`, Uses: 2})
	if got := saidOf(v.begin("")); got != `{b=~".+"} unknown` {
		t.Error(got)
	}
}

// The query doesn't wait for what it leaves out.
func TestLogBeginAnswersAtOnce(t *testing.T) {
	s := shops(20, "edge")
	for i := range s {
		s[i].labels += fmt.Sprintf(" rack=r%d", i%10)
	}
	v := visitLogs(t, &logWorld{streams: s, limit: 300, silent: regexp.MustCompile(`^sizes .*rack="`)})
	if out := v.once(time.Hour, ""); !out.Pending || saidOf(out) != `{service=~".+", service!="edge"} without edge unknown` {
		t.Errorf("%v %s", out.Pending, saidOf(out))
	}
	if got := saidOf(v.begin("")); got != `{service=~".+", service!="edge"} without edge unknown` {
		t.Error(got)
	}
	v.began()
	if out := v.once(time.Hour, ""); out.Pending || len(v.began()) != 0 {
		t.Error("the share that couldn't be read is read again at once")
	}
}

func TestLogBeginAtASlowSource(t *testing.T) {
	v := visitLogs(t, &logWorld{streams: shops(9), silent: regexp.MustCompile(`.`)})
	if got := saidOf(v.once(time.Hour, "")); got != "no query slow unknown" || len(v.began()) != 1 {
		t.Error(got)
	}
	v.hush(regexp.MustCompile(`^sizes`))
	v.now = v.now.Add(61 * time.Second)
	if got := saidOf(v.once(time.Hour, "")); got != "no query slow unknown" {
		t.Error(got)
	}
	if n := len(v.began()); n > 3 {
		t.Errorf("%d reads", n)
	}
	v.once(time.Hour, "")
	v.once(time.Hour, `,"retry":true`)
	if n := len(v.began()); n != 0 {
		t.Errorf("%d reads within the minute", n)
	}
	v.hush(nil)
	v.now = v.now.Add(61 * time.Second)
	if got := saidOf(v.once(time.Hour, `,"retry":true`)); got != `{service=~".+"} unknown` {
		t.Error(got)
	}
	// Only the second that is measured is silent: the best so far, for a while.
	v = visitLogs(t, &logWorld{streams: []streams{{labels: "a=x", n: 1, bytes: 9}, {labels: "b=y", n: 1, bytes: 7}, {labels: "c=z", n: 1, bytes: 99}}, silent: regexp.MustCompile(`^sizes .*[bc]=~"\.\+"`)})
	if got := saidOf(v.once(time.Hour, "")); got != `{a=~".+"} unknown` {
		t.Error(got)
	}
	v.hush(nil)
	v.now = v.now.Add(beginAgain)
	if got := saidOf(v.once(time.Hour, "")); got != `{c=~".+"} some` {
		t.Error(got)
	}
}

// Another day is measured for itself, and a value that is too large only there is found.
// A query that turns out to be refused by now, as streams came, isn't given any longer.
func TestLogBeginRefusedByNow(t *testing.T) {
	// The shares aren't read at first, so that they are looked for again later.
	v := visitLogs(t, &logWorld{streams: shops(9, "edge"), limit: 500, silent: regexp.MustCompile(`^sizes .*zone="`)})
	v.a.beginRead, v.a.beginIn = time.Second, 20*time.Second
	if got := saidOf(v.once(time.Hour, "")); got != `{service=~".+", service!="edge"} without edge unknown` {
		t.Fatal(got)
	}
	v.begin("")
	v.hush(nil)
	v.mu.Lock()
	v.streams = shops(9, "edge", "core")
	v.mu.Unlock()
	v.now = v.now.Add(beginAgain + time.Minute)
	v.once(time.Hour, "") // that one is still given, and looked at
	if got := saidOf(v.begin("")); !strings.HasPrefix(got, `{service=~".+", service!~"core|edge"} without `) {
		t.Errorf("%s\n%s", got, strings.Join(v.began(), "\n"))
	}
}

func TestLogBeginOnAnotherDay(t *testing.T) {
	s := shops(20)
	yesterday := time.UnixMilli(toMs).UTC().AddDate(0, 0, -1).Day()
	for z := range 20 {
		s = append(s, streams{labels: fmt.Sprintf("service=edge zone=z%d site=s", z%2), n: 50, bytes: 20, day: yesterday})
	}
	s = append(s, streams{labels: "host=h", n: 1, bytes: 1, day: yesterday})
	v := visitLogs(t, &logWorld{streams: s, limit: 300})
	if got := saidOf(v.begin("")); got != `{service=~".+"} unknown` {
		t.Error(got)
	}
	v.back = 24 * time.Hour
	first := v.once(time.Hour, "")
	if !first.Pending || *first.Text != `{service=~".+", service!="edge"}` || first.Measured.To > toMs-23*time.Hour.Milliseconds() {
		t.Errorf("%+v", first)
	}
	if got := saidOf(v.begin("")); got != `{service=~".+", service!="edge"} without edge some` {
		t.Error(got)
	}
}

func TestLogBeginKeepsTenantsApart(t *testing.T) {
	v := visitLogs(t, &logWorld{streams: shops(9)})
	first := v.begin("")
	all := len(v.began())
	for what, change := range map[string]func(){
		"another tenant": func() { v.binding.ID = uuid.New() }, "another organisation there": func() { v.binding.ScopeOrgID = "b" }, "a program": func() { v.token = uuid.New() },
	} {
		change()
		if v.begin(""); len(v.began()) != all {
			t.Errorf("%s: not %d reads", what, all)
		}
	}
	v.scope = core.DataScope{}
	if rec := v.ask(v.a.serveBegin, beginPath, `{"from":1,"to":2}`); rec.Code != 403 || len(v.began()) != 0 || strings.Contains(rec.Body.String(), *first.Label) {
		t.Errorf("a scope that isn't the whole tenant: %d %s", rec.Code, rec.Body)
	}
	v.scope = core.FullTenantScope()
	for body, want := range map[string][2]string{
		`{"to":2}`: {"/from", "field.required"}, `{"from":2,"to":2}`: {"/to", "field.range"}, `{"from":1,"to":2,"timeout_ms":1}`: {"/timeout_ms", "field.range"},
		`{"from":1,"to":2,"filters":[{"name":"1","value":"x"}]}`: {"/filters/0/name", "field.pattern"}, `{"from":1,"to":2,"label":"x"}`: {"/label", "field.unknown"},
	} {
		wantError(t, body, v.ask(v.a.serveBegin, beginPath, body), 400, "invalid", want[0], want[1])
	}
}

// openLogs is what the log page asks for when it opens, by people whose clocks differ by seconds; the codes that aren't 200.
func (v *logsVisit) openLogs(people int, over time.Duration) (bad []int) {
	var mu sync.Mutex
	var wg sync.WaitGroup
	for i := range people {
		to := v.now.UnixMilli() + 1003 + int64(i)*50_001/int64(people)
		when := fmt.Sprintf(`"from":%d,"to":%d`, to-over.Milliseconds(), to)
		const query = `"query":"{service=~\".+\"}","shared":true,`
		for path, h := range map[string]http.HandlerFunc{beginPath: v.a.serveBegin, fieldsPath: v.a.serveFields, patternsPath: v.a.servePatterns} {
			wg.Go(func() {
				body := "{" + when + "}"
				if path != beginPath {
					body = "{" + query + when + "}"
				}
				if rec := v.ask(h, path, body); rec.Code != 200 {
					mu.Lock()
					bad = append(bad, rec.Code)
					mu.Unlock()
				}
			})
		}
	}
	wg.Wait()
	return bad
}

// itest:logs-opened (T07-033, T07-034, T07-042).
func TestLogsOpened(t *testing.T) {
	v := visitLogs(t, &logWorld{streams: shops(9)})
	v.a.beginRead, v.a.beginIn = 5*time.Second, 10*time.Second
	reads := func(what string, people int, over time.Duration, want int) {
		t.Helper()
		if bad := v.openLogs(people, over); len(bad) > 0 {
			t.Errorf("%s: %v", what, bad)
		}
		if got := v.began("labels", "sizes", "values"); len(got) != want {
			t.Errorf("%s: %d reads of lines, not %d\n%s", what, len(got), want, strings.Join(got, "\n"))
		}
	}
	reads("50 people in a minute", 50, time.Hour, 6)
	reads("again", 50, time.Hour, 0)
	v.now = v.now.Add(2 * time.Minute)
	reads("two minutes later", 1, time.Hour, 6)
	v.now = v.now.Add(30 * time.Second)
	reads("across the edge of a minute", 50, time.Hour, 6)
	reads("a day", 1, 24*time.Hour, 6)
	v.now = v.now.Add(2 * time.Minute)
	reads("a day, two minutes later", 1, 24*time.Hour, 0)
	v.secret = "u:another-password-2"
	reads("other rules of the redactor", 1, 24*time.Hour, 6)
	v.token = uuid.New()
	reads("a program", 1, 24*time.Hour, 6)
	v.binding.ID = uuid.New()
	reads("another tenant", 1, 24*time.Hour, 6)
	v.scope = core.DataScope{}
	if bad := v.openLogs(1, 24*time.Hour); !slices.Equal(bad, []int{403, 403, 403}) || len(v.began()) != 0 {
		t.Errorf("no right to all of the tenant: %v", bad)
	}
	// Nothing that is kept is a line.
	for key, x := range v.a.counted.m {
		switch x.v.(type) {
		case *fieldsCounted, *kindsCounted, *kindsJudged:
		default:
			t.Errorf("%T is kept", x.v)
		}
		if text := fmt.Sprintf("%+v", x.v) + key; strings.Contains(text, `{"status":`) || strings.Contains(text, "password") {
			t.Errorf("kept: %.300s", text)
		}
	}
}

// What is counted for all says its window, and is what one alone is told of it.
func TestSharedCountsSayTheirWindow(t *testing.T) {
	v := visitLogs(t, &logWorld{streams: shops(9)})
	at := func(from, to int64, more string) string {
		return fmt.Sprintf(`{"query":"{service=~\".+\"}","from":%d,"to":%d%s}`, from, to, more)
	}
	shared := getJSON[api.LogqlFieldsResponse](t, v.ask(v.a.serveFields, fieldsPath, at(fromMs+1, toMs+1, `,"shared":true,"values":1`)))
	alone := getJSON[api.LogqlFieldsResponse](t, v.ask(v.a.serveFields, fieldsPath, at(fromMs, toMs+60_000, `,"values":1`)))
	if shared.From == nil || *shared.From != fromMs || *shared.To != toMs+60_000 || *shared.AsOf != v.now.UnixMilli() || alone.From != nil || alone.AsOf != nil {
		t.Errorf("%v %v %v, alone %v", shared.From, shared.To, shared.AsOf, alone.From)
	}
	shared.From, shared.To, shared.AsOf = nil, nil, nil
	a, _ := json.Marshal(shared)
	b, _ := json.Marshal(alone)
	if string(a) != string(b) {
		t.Errorf("shared %s\nalone  %s", a, b)
	}
	kinds := func(more string) patternsResp {
		t.Helper()
		return decodePatterns(t, v.ask(v.a.servePatterns, patternsPath, at(fromMs+1, toMs+1, more)))
	}
	v.began()
	p := kinds(`,"shared":true`)
	if len(p.Patterns) != 2 || p.Patterns[1].Status != "" || p.Patterns[1].Level != "error" || p.Patterns[1].Total != 9 || p.Truncated ||
		p.From != fromMs || p.To != toMs+60_000 || p.Completeness.PatternCoverage != nil {
		t.Errorf("%+v", p)
	}
	v.began()
	// What is new is looked up once for all, beside the list that is there.
	var wg sync.WaitGroup
	for range 50 {
		wg.Go(func() {
			if p := kinds(`,"shared":true,"baseline":"7d"`); p.Patterns[0].Status != "seen" || p.Patterns[1].Status != "new" || p.BaselineEmpty {
				t.Errorf("%+v", p)
			}
		})
	}
	wg.Wait()
	if got := v.began(); len(got) != 2 || !strings.HasPrefix(got[0], "kinds") || !strings.HasPrefix(got[1], "count") {
		t.Errorf("%d reads: %v", len(got), got)
	}
	if p = kinds(""); p.From != 0 || p.Patterns[0].Status != "" || len(v.began()) != 1 {
		t.Errorf("for one alone: %+v", p)
	}
	wantError(t, "templates", v.ask(v.a.servePatterns, patternsPath, at(fromMs, toMs, `,"shared":true,"baseline":"7d","templates":["a"]`)), 400, "invalid", "/templates", "field.unexpected")
}

// A source that is too slow for a count, or refuses it, isn't asked again within its minute.
func TestSharedCountsThatFail(t *testing.T) {
	for what, s := range map[string]*logWorld{"refused": {streams: shops(9), limit: 3}, "slow": {streams: shops(9), silent: regexp.MustCompile(`.`)}} {
		v := visitLogs(t, s)
		v.a.within = 500 * time.Millisecond
		bad := slices.Sorted(slices.Values(v.openLogs(3, time.Hour)))
		n := len(v.began("labels", "sizes", "values"))
		again := slices.Sorted(slices.Values(v.openLogs(3, time.Hour)))
		if len(bad) != 6 || n > 6 || !slices.Equal(bad, again) || len(v.began("labels", "sizes", "values")) != 0 {
			t.Errorf("%s: %v after %d reads, then %v", what, bad, n, again)
		}
	}
}
