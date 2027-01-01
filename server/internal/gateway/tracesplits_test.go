package gateway

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusfake"
)

const firstSteps = `{ nestedSetParent < 0 }`

// unit:traces-splits: what splits the traces of a query is chosen as on the page of one, by fifteen reads; the answer is kept
// for a while, for the same question alone.
func TestTraceSplits(t *testing.T) {
	fake, h := madeUp(t)
	a := ofList[api.TraceSplitsResponse](t, h, "splits", listBody(firstSteps, ""))
	got := []string{}
	for _, x := range a.Items {
		got = append(got, attributeOf(t, x.Attribute))
	}
	if want := []string{"resource.service.name", "resource.k8s.pod.name", "resource.cloud.region", "name"}; !slices.Equal(got, want) || a.Traces != 200 || a.Completeness.Truncated {
		t.Fatalf("%q of %d traces, %+v", got, a.Traces, a.Completeness)
	}
	if x := a.Items[0]; x.Values != 8 || x.Coverage != 1 || x.Score < 0.8 {
		t.Errorf("the first: %+v", x)
	}
	reads := map[string]int{}
	for _, r := range fake.Requests() {
		switch q := r.Form.Get("q"); {
		case isWhole(r.Path):
			reads["whole"]++
		case byIDs(q):
			reads["steps"]++
		default:
			reads["search"]++
		}
	}
	if fmt.Sprint(reads) != "map[search:1 steps:4 whole:10]" {
		t.Errorf("reads: %v", reads)
	}
	at := func(from, to int64) string {
		return fmt.Sprintf(`{"query":%q,"from":%d,"to":%d}`, firstSteps, from, to)
	}
	for _, c := range []struct {
		name, body string
		kept       bool
	}{{"five seconds later", at(listFrom+5000, listTo+5000), true}, {"ten minutes later", at(listFrom+600_000, listTo+600_000), false}, {"a shorter time", at(listFrom+600_000, listTo), false},
		{"another query", listBody(`{ kind = server }`, ""), false}, {"a filter", listBody(firstSteps, `,"filters":[{"name":"cloud.region","value":"eu-west"}]`), false}} {
		before := len(fake.Requests())
		ofList[api.TraceSplitsResponse](t, h, "splits", c.body)
		if (len(fake.Requests()) == before) != c.kept {
			t.Errorf("%s: %d reads", c.name, len(fake.Requests())-before)
		}
	}
	if x := ofList[api.TraceSplitsResponse](t, h, "splits", listBody(`{ name = "nothing" }`, "")); len(x.Items) != 0 || x.Traces != 0 || x.Completeness.Truncated {
		t.Errorf("nothing found: %+v", x)
	}
	if x := ofList[api.TraceSplitsResponse](t, h, "splits", listBody(`{ kind = server } && { status = error }`, "")); attributeOf(t, x.Items[0].Attribute) != "resource.service.name" {
		t.Errorf("two steps of a request: %+v", x.Items)
	}
}

// A page that has nothing to draw yet asks for a first choice: it takes five reads, never stands for the whole one, and isn't made when that is known.
func TestTraceSplitsFirst(t *testing.T) {
	fake, h := madeUp(t)
	ask := func(extra string) (api.TraceSplitsResponse, int) {
		before := len(fake.Requests())
		x := ofList[api.TraceSplitsResponse](t, h, "splits", listBody(firstSteps, extra))
		return x, len(fake.Requests()) - before
	}
	if x, n := ask(`,"traces":50`); attributeOf(t, x.Items[0].Attribute) != "resource.service.name" || x.Traces != 50 || n != 5 {
		t.Errorf("a first choice: %q of %d traces, %d reads", attributeOf(t, x.Items[0].Attribute), x.Traces, n)
	}
	if _, n := ask(`,"traces":50`); n != 0 {
		t.Errorf("the same again: %d reads", n)
	}
	if x, n := ask(""); x.Traces != 200 || n != 15 {
		t.Errorf("the whole one after it: %d traces, %d reads", x.Traces, n)
	}
	if x, n := ask(`,"traces":50`); x.Traces != 200 || n != 0 {
		t.Errorf("a first choice after the whole one: %d traces, %d reads", x.Traces, n)
	}
	for _, n := range []string{"0", "201"} {
		if rec := postJSON(h, listPath("splits", "demo"), listBody(firstSteps, `,"traces":`+n)); rec.Code != 400 {
			t.Errorf("%s traces: %d", n, rec.Code)
		}
	}
}

// What is kept for ten minutes is kept for all of them, wherever on the clock they begin, and not for a time that is further off.
func TestKeptNearEnd(t *testing.T) {
	now := time.UnixMilli(listTo)
	c := recent{now: func() time.Time { return now }, age: splitsAge, most: 9}
	edge := listTo / splitsAge.Milliseconds() * splitsAge.Milliseconds()
	c.putNear("a", edge-1000, 1)
	for _, x := range []struct {
		to   int64
		kept bool
	}{{edge - 1000, true}, {edge, true}, {edge + 500_000, true}, {edge + 599_000, false}, {edge - 60_000, true}} {
		if _, ok := c.near("a", x.to); ok != x.kept {
			t.Errorf("%d s after: %t", (x.to-edge+1000)/1000, ok)
		}
	}
	if _, ok := c.near("b", edge); ok {
		t.Error("another question")
	}
	now = now.Add(splitsAge)
	if _, ok := c.near("a", edge-1000); ok {
		t.Error("ten minutes later")
	}
}

// A trace that hangs costs its share of the time and nothing else: the split is chosen from the others.
func TestTraceSplitsHanging(t *testing.T) {
	var hang, wholes atomic.Int64
	up := proxied(t, func(w http.ResponseWriter, r *http.Request, next http.Handler) {
		if isWhole(r.URL.Path) && wholes.Add(1) <= hang.Load() {
			<-r.Context().Done()
			return
		}
		next.ServeHTTP(w, r)
	})
	a := analysisServer(up.URL, pulsusdb.Options{})
	ask := func(query string) api.TraceSplitsResponse {
		wholes.Store(0)
		return getJSON[api.TraceSplitsResponse](t, a.ask(context.Background(), a.serveSplits, listPath("splits", "demo"), listBody(query, "")))
	}
	hang.Store(1)
	start := time.Now()
	x := ask(firstSteps)
	if attributeOf(t, x.Items[0].Attribute) != "resource.service.name" || x.Completeness.Truncated || len(x.Completeness.Infos) != 1 {
		t.Errorf("one hangs: %+v", x)
	}
	if d := time.Since(start); d < 2900*time.Millisecond || d > 10*time.Second {
		t.Errorf("one hangs: %v", d)
	}
	hang.Store(10)
	a.wholeIn = 100 * time.Millisecond
	for range 2 { // what isn't whole isn't kept
		before := len(up.requests())
		x := ask(`{ kind = server }`)
		if len(x.Items) != 1 || attributeOf(t, x.Items[0].Attribute) != "name" || !x.Completeness.Truncated || len(up.requests()) == before {
			t.Errorf("all hang: %+v after %d reads", x, len(up.requests())-before)
		}
	}
}

// Reads by ids that fail leave a smaller sample, and that is said; when all fail there is no answer.
func TestTraceSplitsPart(t *testing.T) {
	var fail atomic.Int64
	up := proxied(t, func(w http.ResponseWriter, r *http.Request, next http.Handler) {
		if byIDs(r.Form.Get("q")) && fail.Add(-1) >= 0 {
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		next.ServeHTTP(w, r)
	})
	h, _ := queryGateway(t, up.URL, pulsusdb.Options{})
	fail.Store(1)
	if x := ofList[api.TraceSplitsResponse](t, h, "splits", listBody(firstSteps, "")); x.Traces != 150 || !x.Completeness.Truncated || attributeOf(t, x.Items[0].Attribute) != "resource.service.name" {
		t.Errorf("%d traces, %+v", x.Traces, x.Completeness)
	}
	fail.Store(100)
	wantError(t, "all fail", postJSON(h, listPath("splits", "demo"), listBody(firstSteps, "")), 502, "unavailable", "-", "")
}

// Each tenant's kept answers are its own, and so are those of programs.
func TestTraceSplitsKept(t *testing.T) {
	fake := pulsusfake.New(nil, pulsusfake.Options{Traces: true})
	h, _ := guarded(t, fake.ServeHTTP, pulsusdb.Options{}, traceTimes{}, func(r *http.Request) (core.Principal, core.Actor) {
		a := core.Actor{}
		if r.Header.Get("X-Program") != "" {
			a.Token = uuid.New()
		}
		return core.LocalPrincipal, a
	})
	for _, c := range []struct {
		tenant, program string
		kept            bool
	}{{"a", "", false}, {"a", "", true}, {"b", "", false}, {"b", "", true}, {"a", "1", false}, {"a", "1", true}} {
		before := len(fake.Requests())
		req := httptest.NewRequest("POST", listPath("splits", c.tenant), strings.NewReader(listBody(firstSteps, "")))
		req.Header.Set("X-Program", c.program)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != 200 || (len(fake.Requests()) == before) != c.kept {
			t.Errorf("%+v: %d after %d reads", c, rec.Code, len(fake.Requests())-before)
		}
	}
}

// Traces of 3,000 steps, each with a key of its own and a long value, and 200 traces with 60 attributes on each of 100 steps: what is
// held at once stays small, and the split is found all the same.
func TestTraceSplitsMemory(t *testing.T) {
	if testing.Short() || raceOn {
		t.Skip("it measures")
	}
	var sent atomic.Int64
	meter := newLiveMeter(25)
	places := []string{"a", "b", "c"}
	up := newLogUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		write := func(format string, args ...any) {
			n, _ := fmt.Fprintf(w, format, args...) //nolint:gosec // made-up numbers of a test
			sent.Add(int64(n))
		}
		if isWhole(r.URL.Path) {
			write(`{"resourceSpans":[`)
			for i := range 3000 {
				if i%250 == 0 {
					meter.look()
				}
				write(`%s{"resource":{"attributes":[{"key":"hall","value":{"stringValue":"%s"}}]},"scopeSpans":[{"spans":[{"spanId":"%016x","startTimeUnixNano":"5","endTimeUnixNano":"6","name":"x","kind":2,"attributes":[`,
					strings.Repeat(",", min(1, i)), places[i%3], i+1)
				for k := range 59 {
					write(`{"key":"key%02d","value":{"stringValue":"%d"}},`, k, i%2)
				}
				write(`{"key":"own %d %s","value":{"stringValue":"%d%s"}}]}]}]}`, i, strings.Repeat("k", 300), i, strings.Repeat("v", 500))
			}
			write(`]}`)
			return
		}
		q := r.Form.Get("q")
		ids := make([]string, 200)
		for i := range ids {
			ids[i] = fmt.Sprintf("%032x", i+1)
		}
		steps := 1
		if x := idsIn.FindStringSubmatch(q); x != nil {
			ids, steps = strings.Split(x[1], "|"), 100
		}
		write(`{"traces":[`)
		for i, id := range ids {
			write(`%s{"traceID":"%s","startTimeUnixNano":"1767268800000000000","durationMs":5,"spanSets":[{"matched":%d,"spans":[`, strings.Repeat(",", min(1, i)), id, steps)
			for s := range steps {
				if s == steps/2 {
					meter.look()
				}
				var own []string
				if strings.Contains(q, ".hall") {
					own = append(own, lbl("hall", "stringValue", places[s%3]))
					for k := range 59 {
						own = append(own, lbl(fmt.Sprintf("key%02d", k), "stringValue", fmt.Sprint(s%2)))
					}
				}
				write("%s%s", strings.Repeat(",", min(1, s)), madeStep(fmt.Sprintf("%x", s+1), fmt.Sprintf("%x", s), listFrom, 5, own...))
			}
			write(`]}]}`)
		}
		write(`]}`)
	})
	h, _ := queryGateway(t, up.URL, pulsusdb.Options{})
	var x api.TraceSplitsResponse
	start := time.Now()
	x = ofList[api.TraceSplitsResponse](t, h, "splits", listBody(firstSteps, ""))
	held := meter.held(t)
	t.Logf("%d MB answered by the source in %v, at most %.1f MB live", sent.Load()>>20, time.Since(start).Round(time.Millisecond), float64(held)/(1<<20))
	if held > 64<<20 || x.Traces != 200 || len(x.Items) != 20 || x.Completeness.Truncated {
		t.Errorf("%d bytes live, %d traces, %d attributes, %+v", held, x.Traces, len(x.Items), x.Completeness)
	}
}

// What isn't kept: that there were no traces, which may be otherwise at once, and what a slow trace left out. What is too large stays so.
func TestTraceSplitsAgain(t *testing.T) {
	var mode atomic.Value
	var wholes atomic.Int64
	up := proxied(t, func(w http.ResponseWriter, r *http.Request, next http.Handler) {
		switch of := mode.Load().(string); {
		case of == "none":
			writeJSONBody(w, `{"traces":[]}`)
		case of == "large" && isWhole(r.URL.Path) && wholes.Add(1) == 1:
			w.Header().Set("Content-Type", "application/json")
			_, _ = fmt.Fprint(w, `{"resourceSpans":[{"scopeSpans":[{"spans":[`)
			for i := range 20_000 {
				_, _ = fmt.Fprintf(w, `%s{"spanId":"%016x","name":"x","startTimeUnixNano":"5","endTimeUnixNano":"6","attributes":[{"key":"a","value":{"stringValue":"%d%s"}}]}`, strings.Repeat(",", min(1, i)), i+1, i, strings.Repeat("v", 500)) //nolint:gosec // numbers of a test
			}
			_, _ = fmt.Fprint(w, `]}]}]}`)
		default:
			next.ServeHTTP(w, r)
		}
	})
	h, _ := queryGateway(t, up.URL, pulsusdb.Options{})
	ask := func() (api.TraceSplitsResponse, int) {
		before := len(up.requests())
		x := ofList[api.TraceSplitsResponse](t, h, "splits", listBody(firstSteps, ""))
		return x, len(up.requests()) - before
	}
	mode.Store("none")
	for range 2 {
		if x, reads := ask(); len(x.Items) != 0 || x.Completeness.Truncated || reads != 1 {
			t.Errorf("no traces: %+v after %d reads", x, reads)
		}
	}
	mode.Store("large")
	if x, reads := ask(); x.Traces != 200 || len(x.Completeness.Infos) != 1 || reads != 15 {
		t.Errorf("one is large: %d traces, %+v, %d reads", x.Traces, x.Completeness, reads)
	}
	if _, reads := ask(); reads != 0 {
		t.Errorf("one is large: %d reads for the same question", reads)
	}
}

// The search finds traces and the reads of their steps none: that isn't kept, and it is said.
func TestTraceSplitsUnfound(t *testing.T) {
	var ill atomic.Bool
	ill.Store(true)
	up := altered(t, func(r *http.Request) bool { return ill.Load() && byIDs(r.Form.Get("q")) }, func(body map[string]any) { body["traces"] = []any{} })
	h, _ := queryGateway(t, up.URL, pulsusdb.Options{})
	if x := ofList[api.TraceSplitsResponse](t, h, "splits", listBody(firstSteps, "")); x.Traces != 0 || !mentions(x.Completeness.Infos, "200 traces weren't found again") {
		t.Errorf("%d traces, %+v", x.Traces, x.Completeness)
	}
	ill.Store(false)
	if x := ofList[api.TraceSplitsResponse](t, h, "splits", listBody(firstSteps, "")); x.Traces != 200 {
		t.Errorf("the empty answer was kept: %d traces", x.Traces)
	}
}

// A short time is enough for an answer also when no trace comes whole.
func TestTraceSplitsShort(t *testing.T) {
	up := proxied(t, func(w http.ResponseWriter, r *http.Request, next http.Handler) {
		if isWhole(r.URL.Path) {
			<-r.Context().Done()
			return
		}
		next.ServeHTTP(w, r)
	})
	h, _ := queryGateway(t, up.URL, pulsusdb.Options{})
	x := ofList[api.TraceSplitsResponse](t, h, "splits", listBody(firstSteps, `,"timeout_ms":5000`))
	if x.Traces != 200 || len(x.Items) != 1 || attributeOf(t, x.Items[0].Attribute) != "name" || !x.Completeness.Truncated {
		t.Errorf("%+v", x)
	}
}
