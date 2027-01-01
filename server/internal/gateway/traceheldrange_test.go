package gateway

import (
	"cmp"
	"context"
	"fmt"
	"math/rand/v2"
	"net/http"
	"net/http/httptest"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusfake"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusfake/tracegen"
)

func slicedBody(query string, from, to int64, most int, extra string) string {
	return fmt.Sprintf(`{"query":%q,"from":%d,"to":%d,"slices":%d,"split":%s%s}`, query, from, to, most, byPlace, extra)
}

// clocked is a server whose clock stands at now, over a source.
func clocked(t *testing.T, up *logUpstream, now int64) (a *analysisRoutes, clock *atomic.Int64, ask func(body string) api.TraceHeldRangeResponse) {
	a, clock = analysisServer(up.URL, pulsusdb.Options{}), &atomic.Int64{}
	clock.Store(now)
	a.q.d.Now = func() time.Time { return time.UnixMilli(clock.Load()) }
	return a, clock, func(body string) api.TraceHeldRangeResponse {
		t.Helper()
		return getJSON[api.TraceHeldRangeResponse](t, a.ask(context.Background(), a.serveHeldRange, listPath("held/range", "demo"), body))
	}
}

// searches are the beginnings of the slices that were searched, in s, and how many other reads there were.
func searches(up *logUpstream) (at []int64, others int) {
	for _, r := range up.requests() {
		if byIDs(r.Form.Get("q")) {
			others++
			continue
		}
		s, _ := strconv.ParseInt(r.Form.Get("start"), 10, 64)
		at = append(at, s/1e9)
	}
	return at, others
}

func plainFake(t *testing.T) *logUpstream {
	return proxied(t, func(w http.ResponseWriter, r *http.Request, next http.Handler) { next.ServeHTTP(w, r) })
}

// Slices lie at the same places for whoever asks a little later, have a round length, and cover the time but for a part of one at its beginning.
func TestSlicesOf(t *testing.T) {
	const day, minute = int64(86_400_000), int64(60_000)
	for _, c := range []struct {
		from, to int64
		most     int
		n        int
		step     int64
	}{{listTo - day, listTo, 48, 48, 30 * minute}, {listTo - day + 1234, listTo + 1234, 48, 48, 30 * minute}, {listFrom, listTo, 48, 30, 2 * minute},
		{listTo - 400*day, listTo, 48, 26, 16 * day}, {5, 6, 48, 1, 1000}, {listFrom, listTo, 1, 1, 60 * minute}, {listFrom + 7, listTo, 2, 2, 0}} {
		got := slicesOf(c.from, c.to, c.most)
		if len(got) != c.n || c.step > 0 && got[0].to-got[0].at != c.step {
			t.Errorf("%+v: %d of %d ms", c, len(got), got[0].to-got[0].at)
		}
	}
	r := rand.New(rand.NewPCG(9, 9)) //nolint:gosec // the same each time
	for range 5000 {
		from := r.Int64N(2e12)
		to, most := from+1+r.Int64N(int64(1)<<(1+r.IntN(40))), 1+r.IntN(mostSlices)
		got := slicesOf(from, to, most)
		if len(got) == 0 || len(got) > most || got[len(got)-1].to < to {
			t.Fatalf("[%d, %d) in %d: %v", from, to, most, got)
		}
		step := got[0].to - got[0].at
		if got[0].at > from && got[0].at-from >= step {
			t.Fatalf("[%d, %d) in %d begins at %d", from, to, most, got[0].at)
		}
		for i, s := range got {
			if i > 0 && s.at != got[i-1].to || s.to <= s.at || most >= steppedSlices && (s.at%step != 0 || s.to-s.at != step) {
				t.Fatalf("[%d, %d) in %d: %v", from, to, most, got)
			}
		}
	}
}

func TestMedianOf(t *testing.T) {
	for _, c := range []struct {
		ns   []int64
		n    int
		want int64
	}{{[]int64{5}, 1, 5}, {[]int64{9, 1}, 2, 5}, {[]int64{9, 1, 4}, 3, 4}, {[]int64{8}, 2, 4}, {[]int64{8}, 3, 0}, {[]int64{8, 6}, 3, 6}} {
		if got := medianOf(c.ns, c.n); got != c.want {
			t.Errorf("%v of %d: %d", c.ns, c.n, got)
		}
	}
}

// unit:held-range: a day in 48 slices, each the medians over its 20 most recent requests by the path of their page. A minute later only those are read that
// aren't finished.
func TestTraceHeldRange(t *testing.T) {
	up := plainFake(t)
	now := listTo + 12*60_000
	a, clock, ask := clocked(t, up, now)
	x := ask(slicedBody(firstSteps, now-dayMs, now, 48, ""))
	at, others := searches(up)
	if len(x.Slices) != 48 || x.Completeness.Truncated || len(at) != 48 || others != 14 {
		t.Fatalf("%d slices by %d and %d reads, %+v", len(x.Slices), len(at), others, x.Completeness)
	}
	for i, s := range x.Slices {
		if want := (now-dayMs)/1_800_000*1_800_000 + int64(i+1)*1_800_000; s.At != want || *s.To != want+1_800_000 {
			t.Fatalf("slice %d is from %d to %d", i, s.At, *s.To)
		}
		if i%6 != 0 && i != 47 {
			continue
		}
		// Worked out again from the whole traces.
		each, n := map[string][]int64{}, 0
		for sec := min(*s.To, time.Now().UnixMilli()) / 10_000 * 10; n < 20 && sec*1000 >= s.At; sec -= 10 {
			tr, _ := tracegen.ByID(fmt.Sprintf("7ace000000000001%016x", sec))
			start := int64(0)
			for sp := range tr.Spans {
				start = sp.Start / 1e6
				break
			}
			if start < s.At || start >= *s.To {
				continue
			}
			n++
			one := map[string]int64{}
			path, _ := pathIn(t, tr)
			for _, p := range path {
				one[p.value.Value] += p.to - p.from
			}
			for v, ns := range one {
				each[v] = append(each[v], ns)
			}
		}
		if s.Traces != n || s.About != nil {
			t.Errorf("slice %d has %d traces, want %d", i, s.Traces, n)
		}
		listed := 0
		for v, ns := range each {
			m := medianOf(ns, n)
			if m == 0 {
				continue
			}
			listed++
			if !slices.ContainsFunc(s.Held, func(h api.TraceHeldBy) bool { return h.Value.Value == v && h.Ns == m }) {
				t.Errorf("slice %d: %s held %d ns, not in %+v", i, v, m, s.Held)
			}
		}
		if len(s.Held) != listed || listed == 0 || !slices.IsSortedFunc(s.Held, func(x, y api.TraceHeldBy) int { return cmp.Compare(y.Ns, x.Ns) }) {
			t.Errorf("slice %d: %d values, want %d", i, len(s.Held), listed)
		}
	}
	for _, c := range []struct {
		name   string
		later  int64
		body   func(now int64) string
		again  int // slices
		others int // reads
	}{
		{"a minute later", 60_000, func(now int64) string { return slicedBody(firstSteps, now-dayMs, now, 48, "") }, 1, 1},
		{"a part of the same time", 0, func(now int64) string { return slicedBody(firstSteps, now-dayMs/2, now, 24, "") }, 1, 1},
		{"just after a slice ended", 19 * 60_000, func(now int64) string { return slicedBody(firstSteps, now-dayMs, now, 48, "") }, 2, 2},
		{"a time that is over", 0, func(now int64) string { return slicedBody(firstSteps, now-dayMs, now-3_600_000, 47, "") }, 0, 0},
		{"another query", 0, func(now int64) string { return slicedBody(`{ kind = server }`, now-dayMs/8, now, 6, "") }, 6, 3},
		{"a filter", 0, func(now int64) string {
			return slicedBody(firstSteps, now-dayMs/8, now, 6, `,"filters":[{"name":"cloud.region","value":"eu-west"}]`)
		}, 6, 3},
		{"another split", 0, func(now int64) string {
			return strings.Replace(slicedBody(firstSteps, now-dayMs/8, now, 6, ""), byPlace, `{"intrinsic":"name"}`, 1)
		}, 6, 3},
	} {
		clock.Add(c.later)
		up.reset()
		if y := ask(c.body(clock.Load())); y.Completeness.Truncated {
			t.Errorf("%s: %+v", c.name, y.Completeness)
		}
		if at, others := searches(up); len(at) != c.again || others != c.others {
			t.Errorf("%s: %d slices were searched, %d other reads", c.name, len(at), others)
		}
	}
	// A day is as long as a slice is kept.
	clock.Add(dayMs)
	up.reset()
	ask(slicedBody(firstSteps, now-dayMs, now, 48, ""))
	if at, _ := searches(up); len(at) != 48 {
		t.Errorf("a day later %d slices were searched", len(at))
	}
	if a.slices.bytes > slicesKept {
		t.Errorf("%d bytes kept", a.slices.bytes)
	}
}

// Who may see something else gets nothing that was kept: neither another tenant nor a program.
func TestTraceHeldRangeKeptApart(t *testing.T) {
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
		req := httptest.NewRequest("POST", listPath("held/range", c.tenant), strings.NewReader(slicedBody(firstSteps, listFrom, listTo, 6, "")))
		req.Header.Set("X-Program", c.program)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != 200 || (len(fake.Requests()) == before) != c.kept {
			t.Errorf("%+v: %d after %d reads", c, rec.Code, len(fake.Requests())-before)
		}
	}
}

// What is kept has a bound; what was asked for longest ago goes first.
func TestKeptSlices(t *testing.T) {
	now := time.UnixMilli(listTo)
	k := newKeptSlices(func() time.Time { return now })
	k.most = 10_000
	one := func(i int64) sliceKey { return sliceKey{timeSlice: timeSlice{i, i + 1}} }
	for i := range int64(100) {
		k.put(one(i), &heldSlice{held: []heldShare{{pulsusdb.TraceValue{Type: "string", Value: strings.Repeat("v", 552)}, 5}}}) // 1,000 bytes
		if s, _ := k.get(one(0)); s == nil {
			t.Fatalf("what is asked for each time is gone after %d", i)
		}
	}
	for i := range int64(100) {
		if s, _ := k.get(one(i)); (s != nil) != (i == 0 || i > 90) {
			t.Errorf("slice %d is there: %t", i, s != nil)
		}
	}
	if k.bytes != 10_000 || len(k.m) != 10 || k.order.Len() != 10 {
		t.Errorf("%d bytes, %d slices", k.bytes, len(k.m))
	}
	k.put(one(99), &heldSlice{})
	k.put(one(500), &heldSlice{held: []heldShare{{pulsusdb.TraceValue{Value: strings.Repeat("v", 20_000)}, 5}}}) // more than there is room for
	if k.bytes != 0 || len(k.m) != 0 {
		t.Errorf("%d bytes, %d slices", k.bytes, len(k.m))
	}
}

// A source that is too slow for the time there is: here it answers some reads of each request and hangs on the others. What was read stays, each
// request goes on from there, and no finished slice that was answered is read again. However slow it is, each one gets further.
func TestTraceHeldRangeSlow(t *testing.T) {
	for _, c := range []struct {
		name  string
		quick time.Duration
		reads int64 // searches of each request that are answered
		want  []int // slices of each answer
	}{
		// 2 slices, then 8. One of the 12 isn't finished, and is read each time.
		{"many at once", time.Hour, 10, []int{10, 12}},
		{"two at once", 0, 2, []int{2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12}},
	} {
		var left atomic.Int64
		up := newLogUpstream(t, func(w http.ResponseWriter, r *http.Request) {
			if isSearch(r) && left.Add(-1) < 0 {
				<-r.Context().Done()
				return
			}
			start, _ := strconv.ParseInt(r.Form.Get("start"), 10, 64)
			ids := []string{fmt.Sprintf("%032x", start)}
			if x := idsIn.FindStringSubmatch(r.Form.Get("q")); x != nil {
				ids = strings.Split(x[1], "|")
			}
			var out []string
			for _, id := range ids {
				out = append(out, fmt.Sprintf(`{"traceID":%q,"startTimeUnixNano":"%d","durationMs":5,"spanSets":[{"matched":1,"spans":[%s]}]}`, id, listFrom*1e6, madeStep("1", "", listFrom, 5)))
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = fmt.Fprintf(w, `{"traces":[%s]}`, strings.Join(out, ",")) //nolint:gosec // ids of a test
		})
		a, _, ask := clocked(t, up, listTo+60_000)
		a.within, a.quickIn = time.Second, c.quick
		had := map[int64]bool{}
		for n, want := range c.want {
			up.reset()
			left.Store(c.reads)
			x := ask(slicedBody(firstSteps, listTo-3_600_000, listTo, 24, ""))
			if len(x.Slices) != want || x.Completeness.Truncated != (want < 12) {
				t.Fatalf("%s, request %d: %d slices, want %d, %+v", c.name, n+1, len(x.Slices), want, x.Completeness)
			}
			at, _ := searches(up)
			for _, s := range at {
				if had[s*1000] && s*1000 != listTo-300_000 {
					t.Errorf("%s: the slice at %d was read again", c.name, s)
				}
			}
			for _, s := range x.Slices {
				had[s.At] = true
			}
		}
	}
}

// A step that comes three minutes late counts; what is finished isn't read again. Of a trace nobody can tell who held it, it is left out and said, also
// how many were read in part; and one that nobody held for long counts.
func TestTraceHeldRangeSteps(t *testing.T) {
	step := func(id, parent, kind, place string, at, took int64) string {
		return fmt.Sprintf(`{"spanID":%q,"name":%q,"startTimeUnixNano":"%d","durationNanos":"%d","attributes":[%s,%s,%s,%s]}`, id, "in "+place, (listFrom+at)*1e6+1, took*1e6,
			lbl("span:parentID", "stringValue", parent), lbl("kind", "stringValue", kind), lbl("status", "stringValue", "unset"), lbl("service.name", "stringValue", place))
	}
	var late atomic.Bool
	trace := func(id, matched int, took int64, steps ...string) string {
		return fmt.Sprintf(`{"traceID":"%032x","startTimeUnixNano":"%d","durationMs":%d,"spanSets":[{"matched":%d,"spans":[%s]}]}`, id, listFrom*1e6, took, max(matched, len(steps)), strings.Join(steps, ","))
	}
	up := newLogUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		if start, _ := strconv.ParseInt(r.Form.Get("start"), 10, 64); !byIDs(r.Form.Get("q")) && start != listFrom*1e6 {
			writeJSONBody(w, `{"traces":[]}`)
			return
		}
		a := step("1", "", "server", "a", 0, 100)
		plain := []string{a}
		if late.Load() {
			plain = append(plain, step("2", "1", "internal", "b", 10, 80))
		}
		even := []string{step("1", "", "server", "a", 0, 100)}
		for i := range int64(5) { // each holds a fifth
			even = append(even, step(strconv.FormatInt(i+2, 10), "1", "internal", string(rune('c'+i)), i*20, 20))
		}
		writeJSONBody(w, `{"traces":[`+strings.Join([]string{
			trace(1, 0, 100, plain...),
			trace(2, 0, 100, a, step("3", "dead", "server", "x", 5, 90)), // whoever called that may have waited for it
			trace(3, 150, 100, plain...),
			trace(4, 0, 100, even...),
			trace(5, 0, 0, step("1", "", "server", "a", 0, 0)),
		}, ",")+`]}`)
	})
	_, clock, ask := clocked(t, up, listFrom+60_000)
	text := func(x api.TraceHeldRangeResponse) string {
		if len(x.Slices) == 0 {
			return "nothing"
		}
		s := x.Slices[0]
		out := fmt.Sprint(s.Traces)
		if s.About != nil {
			out += fmt.Sprintf(" about %d", *s.About)
		}
		for _, h := range s.Held {
			out += fmt.Sprintf(" %s %d", h.Value.Value, h.Ns/1e6)
		}
		return out
	}
	body := slicedBody(`{ }`, listFrom, listFrom+300_000, 5, "") // minutes
	x := ask(body)
	if got := text(x); got != "3 about 1 a 100" || len(x.Slices) != 5 || !mentions(x.Completeness.Infos, "1 trace isn't counted") || !mentions(x.Completeness.Infos, "1 trace was worked out from a part") ||
		!mentions(x.Completeness.Infos, "1 trace isn't counted, since its first step has no length") || x.Completeness.Truncated {
		t.Errorf("%s, %+v", got, x.Completeness)
	}
	if n := len(up.requests()); n != 2 {
		t.Errorf("%d reads, though four of the slices haven't begun", n)
	}
	late.Store(true)
	clock.Store(listFrom + 4*60_000)
	if got := text(ask(body)); got != "3 about 1 b 80 a 20" {
		t.Errorf("a late step: %s", got)
	}
	clock.Store(listFrom + 6*60_000)
	ask(body)
	late.Store(false)
	if got := text(ask(body)); got != "3 about 1 b 80 a 20" {
		t.Errorf("a finished slice was read again: %s", got)
	}
}

// A source that refuses isn't asked for the other slices, and one part that fails doesn't keep the others away.
func TestTraceHeldRangeFails(t *testing.T) {
	var fail atomic.Int64
	up := proxied(t, func(w http.ResponseWriter, r *http.Request, next http.Handler) {
		if fail.Add(-1) >= 0 {
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		next.ServeHTTP(w, r)
	})
	_, _, ask := clocked(t, up, listTo+3_600_000)
	fail.Store(1)
	if x := ask(slicedBody(firstSteps, listFrom, listTo, 12, "")); len(x.Slices) != 11 || !mentions(x.Completeness.Warnings, "failed for 1 of 12 parts") {
		t.Errorf("%d slices, %+v", len(x.Slices), x.Completeness)
	}
	a, _, _ := clocked(t, up, listTo+3_600_000)
	fail.Store(1000)
	up.reset()
	wantError(t, "all fail", a.ask(context.Background(), a.serveHeldRange, listPath("held/range", "demo"), slicedBody(firstSteps, listFrom, listTo, 12, "")), 502, "unavailable", "-", "")
	if n := len(up.requests()); n != 6 && n != 7 { // the second of two that run may begin just before the sixth has failed
		t.Errorf("%d reads of a source that refuses", n)
	}
}

// 48 slices of traces that each have 100 values of their own of 1,000 bytes: what is held stays small, and no slice has more than 50 values.
func TestTraceHeldRangeMemory(t *testing.T) {
	if testing.Short() || raceOn {
		t.Skip("it measures")
	}
	var n, sent atomic.Int64
	long := strings.Repeat("v", 1000)
	meter := newLiveMeter(25)
	up := newLogUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		var ids []string
		if x := idsIn.FindStringSubmatch(r.Form.Get("q")); x != nil {
			ids = strings.Split(x[1], "|")
		}
		_, _ = w.Write([]byte(`{"traces":[`))
		for i := range max(20, len(ids)) {
			id, steps := fmt.Sprintf("%032x", n.Add(1)), 1
			if ids != nil {
				id, steps = ids[i], 100
			}
			_, _ = fmt.Fprintf(w, `%s{"traceID":%q,"startTimeUnixNano":"1767268800000000000","durationMs":100,"spanSets":[{"matched":%d,"spans":[`, strings.Repeat(",", min(1, i)), id, steps) //nolint:gosec // made-up numbers of a test
			for s := range steps {
				if s == steps/2 {
					meter.look()
				}
				var own []string
				if ids != nil {
					own = []string{lbl("service.name", "stringValue", strconv.FormatInt(n.Add(1), 10)+long)}
				}
				b, _ := fmt.Fprint(w, strings.Repeat(",", min(1, s))+madeStep(fmt.Sprintf("%x", s+1), fmt.Sprintf("%x", s), listFrom+int64(s), int64(100-s), own...))
				sent.Add(int64(b))
			}
			_, _ = w.Write([]byte(`]}]}`))
		}
		_, _ = w.Write([]byte(`]}`))
	})
	a, _, ask := clocked(t, up, listTo+3_600_000)
	x := ask(slicedBody(`{ }`, listTo-dayMs, listTo, 48, ""))
	held := meter.held(t)
	t.Logf("%d MB answered by the source, at most %.1f MB live, %d kB kept", sent.Load()>>20, float64(held)/(1<<20), a.slices.bytes>>10)
	if sent.Load() < 100<<20 || held > 40<<20 || len(x.Slices) != 48 {
		t.Errorf("%d bytes answered, %d live, %d slices", sent.Load(), held, len(x.Slices))
	}
}
