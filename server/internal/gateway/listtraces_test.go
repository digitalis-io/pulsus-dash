package gateway

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"regexp"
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
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusfake"
)

// stepSource has the attributes span.n<k> with k values each, the value v<i> on i+1 steps, and keeps to the bounds of the source: a list ends
// at 1,000 values and says so, a count of more is refused, and a list under a query ends at the newest 50 and doesn't say so.
type stepSource struct {
	*logUpstream
	how  atomic.Value // func(w, r) bool: true when it has answered
	hold atomic.Value // chan struct{}: an answer waits for it
}

var asksText = regexp.MustCompile(`=~ "\(\?is\)\.\*(.*)\.\*"`)

func newStepSource(t *testing.T) (*stepSource, *listVisit) {
	s := &stepSource{}
	s.logUpstream = newLogUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		if c, ok := s.hold.Load().(chan struct{}); ok && c != nil {
			select {
			case <-c:
			case <-r.Context().Done():
				return
			}
		}
		if f, ok := s.how.Load().(func(http.ResponseWriter, *http.Request) bool); ok && f(w, r) {
			return
		}
		q, label := r.Form.Get("q"), ""
		if strings.HasSuffix(r.URL.Path, "/tags") {
			writeJSONBody(w, `{"scopes":[{"name":"intrinsic","tags":["name"]},{"name":"resource","tags":["n40","place"]},{"name":"span","tags":["n40","n1000","n1001","n20000"]}],"truncated":false}`)
			return
		}
		counts := strings.HasSuffix(r.URL.Path, "/metrics/query")
		if label = strings.TrimSuffix(r.URL.Path[strings.LastIndex(r.URL.Path, "tag/")+4:], "/values"); counts {
			label = q[strings.LastIndex(q, "by (")+4 : len(q)-1]
		}
		have, _ := strconv.Atoi(label[strings.Index(label, ".n")+2:])
		var out []string
		for i := range have {
			v := fmt.Sprintf("v%05d", i)
			if m := asksText.FindStringSubmatch(q); m != nil && !strings.Contains(v, m[1]) || strings.Contains(q, `= "`) && !strings.Contains(q, `= "`+v+`"`) {
				continue
			}
			if counts {
				out = append(out, series(i+1, lbl(label, "stringValue", v)))
			} else {
				out = append(out, fmt.Sprintf(`{"type":"string","value":%q}`, v))
			}
		}
		most := 1000
		if !counts && q != "" {
			most = 50
		}
		switch {
		case counts && len(out) > most:
			http.Error(w, "the query has more than 1000 series", http.StatusUnprocessableEntity)
		case counts:
			writeJSONBody(w, `{"series":[`+strings.Join(out, ",")+`],"metrics":{"completedJobs":1,"totalJobs":1}}`)
		default:
			writeJSONBody(w, fmt.Sprintf(`{"tagValues":[%s],"truncated":%t}`, strings.Join(out[:min(most, len(out))], ","), q == "" && len(out) > most))
		}
	})
	return s, visitSteps(t, s.URL, pulsusdb.Options{})
}

func visitSteps(t *testing.T, url string, o pulsusdb.Options) *listVisit {
	v := &listVisit{t: t, scope: core.FullTenantScope(), a: analysisServer(url, o)}
	v.clock.Store(listTo)
	v.binding = core.TenantBinding{OrgID: pdbOrg, ID: demoBindingID, Slug: "demo", DatasourceURL: url, Kind: "pulsusdb"}
	v.a.q.d.Now = func() time.Time { return time.UnixMilli(v.clock.Load()) }
	v.a.q.d.Bootstrap = func(context.Context) (core.BootstrapView, error) {
		return core.BootstrapView{Org: core.Org{ID: pdbOrg}, Bindings: []core.TenantBinding{v.binding}}, nil
	}
	return v
}

func (s *stepSource) answers(f func(w http.ResponseWriter, r *http.Request) bool) { s.how.Store(f) }

// read is how many reads there were since the last time.
func (s *stepSource) read() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	n := s.count
	s.count = 0
	return n
}

func stepsBody(of, more string) string {
	if of != "" {
		scope, key, ok := strings.Cut(of, ".")
		if b, _ := json.Marshal(key); ok {
			of = fmt.Sprintf(`,"of":{"scope":%q,"name":%s}`, scope, b)
		} else {
			of = fmt.Sprintf(`,"of":{"name":%q}`, scope)
		}
	}
	return fmt.Sprintf(`{"lang":"traceql","from":%d,"to":%d%s%s}`, listFrom, listTo, of, more)
}

func (v *listVisit) stepNames(more string) api.ListNamesResponse {
	v.t.Helper()
	return getJSON[api.ListNamesResponse](v.t, v.ask(context.Background(), listNamesPath, stepsBody("", `,"what":"labels"`+more)))
}

func (v *listVisit) stepValues(of, more string) api.ListValuesResponse {
	v.t.Helper()
	return getJSON[api.ListValuesResponse](v.t, v.ask(context.Background(), listValuesPath, stepsBody(of, more)))
}

const allSteps = `,"query":"{ }"`

// inShort is an answer in short: what it has, of when, from what, and its first entry with its number.
func inShort(l api.ListValuesResponse) string {
	when, first := "ever", "-"
	if l.Window != nil {
		when = fmt.Sprintf("%d-%d", l.Window.From-listFrom, l.Window.To-listTo)
	}
	if len(l.Items) > 0 {
		x := l.Items[0]
		if first = x.Value; x.Count != nil {
			first += fmt.Sprintf(" %s %d", x.Count.Is, x.Count.N)
		}
		if !x.Checked {
			first += " unchecked"
		}
	}
	return fmt.Sprintf("%s, %s, %s: %s", stateOf(l), l.Basis.Of, when, first)
}

// itest:lists-traces. What each list says of itself, and how many reads it costs.
func TestListsTraces(t *testing.T) {
	s, v := newStepSource(t)
	n := v.stepNames("")
	if state(n) != "all - exact 6" || n.Window != nil || itemNames(n) != "n1000 n1001 n20000 n40 n40 place" || *n.Items[3].Scope != "resource" || *n.Items[4].Scope != "span" || s.read() != 1 {
		t.Errorf("%s, %s, %+v", state(n), itemNames(n), n.Window)
	}
	if n := v.stepNames(`,"find":"100"`); itemNames(n) != "n1000 n1001" || state(n) != "all - exact 2" || s.read() != 0 {
		t.Errorf("a part: %s", itemNames(n))
	}
	first := v.stepNames(`,"limit":4`)
	if rest := v.stepNames(`,"limit":4,"after":"` + *first.Next + `"`); itemNames(rest) != "n40 place" || *rest.Items[0].Scope != "span" || rest.Changed != nil || s.read() != 0 {
		t.Errorf("the second page: %s", itemNames(rest))
	}
	for _, c := range []struct {
		what, of, more, want string
		items, reads         int
	}{
		{"40 of all time", "span.n40", "", "all - exact 40, source, ever: v00000", 40, 1},
		{"searched here", "span.n40", `,"find":"V0003"`, "all - exact 10, source, ever: v00030", 10, 0},
		{"1,000 are whole", "span.n1000", `,"limit":200`, "all - exact 1000, source, ever: v00000", 200, 1},
		{"1,001 aren't", "span.n1001", "", "some many at_least 1000, source, ever: v00000", 100, 1},
		{"what is beyond is found", "span.n1001", `,"find":"v01000"`, "all - exact 1, source, 0-0: v01000 exact 1001", 1, 1},
		{"two of them", "span.n1001", `,"only":["v01000","nope"]`, "all - exact 1, source, 0-0: v01000 exact 1001", 1, 1},
		{"with numbers", "span.n40", allSteps, "all - exact 40, source, 0-0: v00039 exact 40", 40, 1},
		{"a text in those", "span.n40", allSteps + `,"find":"v0003"`, "all - exact 10, source, 0-0: v00039 exact 40", 10, 0},
		{"too many to count: the newest", "span.n20000", allSteps, "some refused at_least 50, newest, 0-0: v00000", 50, 2},
		{"again", "span.n20000", allSteps, "some refused at_least 50, newest, 0-0: v00000", 50, 0},
		{"under a condition", "span.n20000", `,"query":"{ nestedSetParent < 0 }"`, "some refused at_least 0, newest, 0-0: v00000 unchecked", 50, 2},
		{"a text in very many", "span.n20000", allSteps + `,"find":"v1999"`, "all - exact 10, source, 0-0: v19999 exact 20000", 10, 1},
		{"a longer one", "span.n20000", allSteps + `,"find":"v19998"`, "all - exact 1, source, 0-0: v19998 exact 19999", 1, 0},
		{"a text that very many have", "span.n20000", allSteps + `,"find":"v00"`, "all - exact 1000, source, 0-0: v00999 exact 1000", 100, 1},
		{"no such", "span.n20000", allSteps + `,"find":"xyz"`, "all - exact 0, source, 0-0: -", 0, 1},
		{"it may be a part of a number", "span.n20000", allSteps + `,"find":"199"`, "some - at_least 140, source, 0-0: v19999 exact 20000", 100, 1},
		{"what isn't read isn't said", "resource.n40", `,"wait":false`, "some reading at_least 0, source, ever: -", 0, 0},
	} {
		s.read()
		l := v.stepValues(c.of, c.more)
		if got, reads := inShort(l), s.read(); got != c.want || len(l.Items) != c.items || reads != c.reads {
			t.Errorf("%s: %s; %d items, %d reads", c.what, got, len(l.Items), reads)
		}
		if len(l.Items) > 0 && (l.Counted != nil && *l.Counted == "steps") != (l.Items[0].Count != nil) {
			t.Errorf("%s: counted %v", c.what, l.Counted)
		}
	}
	if x := v.stepNames(`,"only":["n40"]`); len(x.Items) != 2 || x.Items[0].Values != nil || x.Items[1].Values == nil || x.Items[1].Values.N != 40 {
		t.Errorf("what is known of the number of values: %+v", x.Items)
	}
	wantError(t, "two letters", v.ask(t.Context(), listValuesPath, stepsBody("span.n1001", `,"find":"v0"`)), 400, "invalid", "/find", "lists.find_short")
}

// Each number is that of the steps which a search finds, and nothing stands there for steps without the attribute.
func TestListsTracesNumbers(t *testing.T) {
	fake := pulsusfake.New(nil, pulsusfake.Options{Traces: true})
	srv := httptest.NewServer(fake)
	t.Cleanup(srv.Close)
	h, _ := queryGateway(t, srv.URL, pulsusdb.Options{})
	v := visitSteps(t, srv.URL, pulsusdb.Options{})
	for _, of := range []string{"resource.service.name", "span.http.request.method", "span.http.response.status_code", "name", "kind", "status"} {
		for _, q := range []string{"{ duration > 20ms }", "{ kind = server }"} {
			l := v.stepValues(of, `,"query":"`+q+`"`)
			if l.Listed != "all" || len(l.Items) == 0 || len(l.Completeness.Infos) != 0 {
				t.Errorf("%s of %s: %s", of, q, inShort(l))
			}
			if of == "kind" && strings.Contains(q, of) { // what is chosen leaves the others their numbers
				if q = "{ }"; len(l.Items) < 3 {
					t.Errorf("only what is chosen: %s", inShort(l))
				}
			}
			for i, x := range l.Items[:min(4, len(l.Items))] {
				value := x.Value
				if *x.Type == "string" {
					value = strconv.Quote(value)
				}
				asked := strings.Replace(q, " }", " && "+of+" = "+value+" }", 1)
				if asked = strings.Replace(asked, "{ &&", "{", 1); x.Count.Is != "exact" || x.Count.N != matchedBy(t, h, asked, listFrom, listTo) {
					t.Errorf("%s: %+v", asked, x.Count)
				}
				if x.Value == "nil" || i > 0 && l.Items[i-1].Count.N < x.Count.N {
					t.Errorf("%s: %q after %q", of, x.Value, l.Items[max(0, i-1)].Value)
				}
			}
		}
	}
	// What the language has is no proof that a step has it.
	if l := v.stepValues("kind", ""); l.Listed != "all" || l.Total.N != int64(len(l.Items)) || l.Items[0].Checked || *l.Items[0].Type != "keyword" {
		t.Errorf("kinds: %s", inShort(l))
	}
	if l := v.stepValues("name", ""); l.Listed != "all" || l.Window == nil || l.Items[0].Count == nil {
		t.Errorf("names: %s", inShort(l))
	}
}

// A part is never called all, and a number that may be too low says so.
func TestListsTracesHonest(t *testing.T) {
	s, v := newStepSource(t)
	a := func(v string) string { return series(3, lbl("span.n1", "stringValue", v)) }
	for i, c := range []struct{ of, body, want string }{
		{"span.n1", a("x") + `],"metrics":{"completedJobs":1,"totalJobs":2}`, "some slow at_least 1, source, 0-0: x at_least 3"},
		{"event.n1", series(3, lbl("event.n1", "stringValue", "x")) + "]", "some - at_least 1, source, 0-0: x at_least 3"},
		{"span.n1", a("x") + "," + a("nil") + "]", "some - at_least 1, source, 0-0: x exact 3"},
		{"span.n1", a("x") + "," + series(2) + "]", "some - at_least 1, source, 0-0: x exact 3"},
		{"span.n1", a("x") + "," + a(strings.Repeat("y", 5000)) + "]", "some - at_least 1, source, 0-0: x exact 3"},
	} {
		s.answers(func(w http.ResponseWriter, _ *http.Request) bool {
			writeJSONBody(w, `{"series":[`+c.body+`}`)
			return true
		})
		if got := inShort(v.stepValues(c.of, fmt.Sprintf(`,"query":"{ .a = %d }"`, i))); got != c.want {
			t.Errorf("%d: %s", i, got)
		}
	}
	// A late source makes a pause, for this question alone; a busy one is an error.
	s.answers(func(w http.ResponseWriter, _ *http.Request) bool {
		http.Error(w, "late", http.StatusGatewayTimeout)
		return true
	})
	s.read()
	for range 3 {
		if l := v.stepValues("span.n40", ""); inShort(l) != "some slow at_least 0, source, ever: -" || l.RetryAt == nil {
			t.Error(inShort(l))
		}
	}
	if n := s.read(); n != 1 {
		t.Errorf("%d reads of a late source", n)
	}
	if n := v.stepNames(""); state(n) != "some slow at_least 0" {
		t.Error(state(n))
	}
	s.answers(func(w http.ResponseWriter, _ *http.Request) bool {
		http.Error(w, "busy", http.StatusTooManyRequests)
		return true
	})
	if rec := v.ask(t.Context(), listValuesPath, stepsBody("span.n1000", "")); rec.Code != 429 {
		t.Errorf("busy: %d", rec.Code)
	}
	s.answers(func(http.ResponseWriter, *http.Request) bool { return false })
	if l := v.stepValues("span.n1000", ""); l.Listed != "all" {
		t.Error(inShort(l))
	}
	v.later(time.Minute)
	if l := v.stepValues("span.n40", ""); l.Listed != "all" {
		t.Errorf("a minute later: %s", inShort(l))
	}
	// So is one that our own time ends, for a count as for a search.
	s.hold.Store(make(chan struct{}))
	v.a.within, v.a.wait, v.a.prom.lists.find = 300*time.Millisecond, 100*time.Millisecond, 200*time.Millisecond
	s.read()
	for _, more := range []string{"", "", `,"find":"abc"`, `,"find":"abc"`} {
		if l := v.stepValues("span.n1000", allSteps+more); inShort(l) != "some slow at_least 0, source, 0-0: -" {
			t.Error(inShort(l))
		}
	}
	if n := s.read(); n != 2 {
		t.Errorf("%d reads of a silent source", n)
	}
	s.hold.Store((chan struct{})(nil))
	v.a.within, v.a.wait = analysisDeadline, analysisWait
	// An old answer says when it was read, and is renewed.
	v.later(20 * time.Minute)
	if l := v.stepValues("span.n40", ""); l.AsOf != v.clock.Load()-20*60_000 {
		t.Errorf("as of %d", v.clock.Load()-l.AsOf)
	}
	eventually(t, "it is read anew", func() bool { return v.stepValues("span.n40", "").AsOf == v.clock.Load() })
}

// Nothing crosses tenants, scopes or kinds of access; fifty who ask at once are one read, and who leaves takes nothing away.
func TestListsTracesOfOthers(t *testing.T) {
	s, v := newStepSource(t)
	for _, more := range []string{"", allSteps} {
		s.read()
		hold := make(chan struct{})
		s.hold.Store(hold)
		leave, gone := context.WithCancel(t.Context())
		var wg sync.WaitGroup
		for i := range 50 {
			wg.Go(func() {
				ctx := t.Context()
				if i%2 == 0 {
					ctx = leave
				}
				rec := v.ask(ctx, listValuesPath, stepsBody("span.n40", more))
				if i%2 == 1 && getJSON[api.ListValuesResponse](t, rec).Total.N != 40 {
					t.Error("one who stayed got a part")
				}
			})
		}
		eventually(t, "all wait", func() bool { return v.a.flights.waitingFor() == 50 })
		gone()
		eventually(t, "half have left", func() bool { return v.a.flights.waitingFor() == 25 })
		close(hold)
		wg.Wait()
		if n := s.read(); n != 1 {
			t.Errorf("%d reads for fifty", n)
		}
	}
	was := v.binding
	for what, other := range map[string]func(){
		"a token":  func() { v.token = listToken },
		"a tenant": func() { v.binding.ID = uuid.New() },
		"a scope":  func() { v.binding.ScopeSeq++ },
	} {
		other()
		v.stepNames("")
		v.stepValues("span.n40", "")
		v.stepValues("span.n40", allSteps)
		if n := s.read(); n != 3 {
			t.Errorf("%s: %d reads", what, n)
		}
		v.token, v.binding = uuid.Nil, was
	}
	v.scope = core.DataScope{}
	if rec := v.ask(t.Context(), listValuesPath, stepsBody("span.n40", "")); rec.Code != 403 {
		t.Errorf("no full scope: %d", rec.Code)
	}
}

// Pages have every value once: long ones that begin alike, and one text of two types.
func TestListsTracesPages(t *testing.T) {
	s, v := newStepSource(t)
	var all []string
	for i := range 300 {
		b, _ := json.Marshal(strings.Repeat(`<é"`, 300+i%5) + strconv.Itoa(i))
		all = append(all, fmt.Sprintf(`{"type":"string","value":%s},{"type":"string","value":"%d"},{"type":"int","value":"%d"}`, b, i, i))
	}
	s.answers(func(w http.ResponseWriter, _ *http.Request) bool {
		writeJSONBody(w, `{"tagValues":[`+strings.Join(all, ",")+`]}`)
		return true
	})
	seen, next := map[string]int{}, ""
	for range 100 {
		rec := v.ask(t.Context(), listValuesPath, stepsBody("span.n1", `,"limit":10`+next))
		l := getJSON[api.ListValuesResponse](t, rec)
		for _, x := range l.Items {
			seen[string(*x.Type)+x.Value]++
		}
		if l.Next == nil {
			break
		}
		if next = `,"after":"` + *l.Next + `"`; len(*l.Next) > afterBytes || l.Changed != nil {
			t.Fatalf("a cursor of %d bytes", len(*l.Next))
		}
		if len(seen)%3 == 0 { // as at another server
			v.a.prom = newPromReads(v.a)
		}
	}
	if len(seen) != 900 {
		t.Errorf("%d of 900", len(seen))
	}
	for x, n := range seen {
		if n != 1 {
			t.Errorf("%.20s: %d times", x, n)
		}
	}
}

// What is wrong is refused before anything is read.
func TestListsTracesChecks(t *testing.T) {
	s, v := newStepSource(t)
	for _, c := range []struct{ path, of, more, at, key string }{
		{listNamesPath, "", `,"what":"metrics"`, "/what", "field.range"},
		{listNamesPath, "", `,"what":"labels","query":"{ }"`, "/query", "field.unexpected"},
		{listNamesPath, "", `,"what":"labels","filters":[{"name":"a","value":"b"}]`, "/filters", "field.unexpected"},
		{listNamesPath, "", `,"what":"labels","metric":"a"`, "/metric", "field.unexpected"},
		{listNamesPath, "", `,"what":"labels","matchers":[]`, "/matchers", "field.unexpected"},
		{listValuesPath, "", "", "/of", "field.required"},
		{listValuesPath, "duration", "", "/of/name", "field.range"},
		{listValuesPath, "link.a", "", "/of/scope", "field.range"},
		{listValuesPath, "span.", "", "/of/name", "field.range"},
		{listValuesPath, "", `,"of":{"name":"a","scope":"span","source":"line"}`, "/of/source", "field.unexpected"},
		{listValuesPath, "span.a", `,"query":"{ } >> { }"`, "/query", "traces.by_hand"},
		{listValuesPath, "span.a", `,"query":"{ } && { }"`, "/query", "traces.two_steps"},
	} {
		wantError(t, c.of+c.more, v.ask(t.Context(), c.path, stepsBody(c.of, c.more)), 400, "invalid", c.at, c.key)
	}
	long := fmt.Sprintf(`,"query":"{ .a = \"%s\" }"`, strings.Repeat("x", 7100))
	if rec := v.ask(t.Context(), listValuesPath, stepsBody("span.n40", long)); rec.Code != 413 {
		t.Errorf("a long query: %d", rec.Code)
	}
	if n := s.read(); n != 0 {
		t.Errorf("%d reads", n)
	}
}
