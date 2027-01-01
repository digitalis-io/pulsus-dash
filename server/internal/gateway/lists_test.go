package gateway

import (
	"cmp"
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/authz"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusfake/listgen"
)

const (
	listNamesPath  = "/api/dash/v1/lists/names?tenant=demo"
	listValuesPath = "/api/dash/v1/lists/values?tenant=demo"
)

// listVisit is the routes of the lists over a made-up source that is twenty times faster, with limits that are so much shorter, and
// a clock of its own for how long things are kept.
type listVisit struct {
	t       *testing.T
	a       *analysisRoutes
	src     atomic.Pointer[listgen.Source]
	calls   callCount
	clock   atomic.Int64
	binding core.TenantBinding
	scope   core.DataScope
	token   uuid.UUID
}

// listWho is the key of who asks, in a context; without it, the one principal that there is while sign-in is off.
type listWho struct{}

var listToken = uuid.MustParse("018f0000-0000-7000-8000-000000000999")

var listNoon = time.Date(2026, 1, 1, 14, 2, 0, 0, time.UTC)

const underA = `,"matchers":[{"label":"env","op":"=","value":"a"}]`

func visitLists(t *testing.T, w *listgen.World, o listgen.Options) *listVisit {
	t.Helper()
	return visitListsWith(t, w, o, pulsusdb.Options{})
}

func visitListsWith(t *testing.T, w *listgen.World, o listgen.Options, c pulsusdb.Options) *listVisit {
	t.Helper()
	v := &listVisit{t: t, scope: core.FullTenantScope(), calls: callCount{next: &http.Transport{}}}
	v.clock.Store(listNoon.UnixMilli())
	v.source(w, o)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { v.src.Load().ServeHTTP(w, r) }))
	t.Cleanup(srv.Close)
	c.Transport, c.Timeouts.Metadata = &v.calls, cmp.Or(c.Timeouts.Metadata, 10*time.Second/faster)
	v.a = analysisServer(srv.URL, c)
	v.binding = core.TenantBinding{OrgID: pdbOrg, ID: demoBindingID, Slug: "demo", DatasourceURL: srv.URL, Kind: "pulsusdb"}
	v.a.q.d.Now = func() time.Time { return time.UnixMilli(v.clock.Load()) }
	v.a.q.d.BoardQueries = boardQueries()
	v.a.q.d.Bootstrap = func(context.Context) (core.BootstrapView, error) {
		return core.BootstrapView{Org: core.Org{ID: pdbOrg}, Bindings: []core.TenantBinding{v.binding}}, nil
	}
	v.a.within, v.a.wait = analysisDeadline/faster, analysisWait/faster
	l := &v.a.prom.lists
	l.slow, l.longest, l.dear = listSlow/faster, listLongest/faster, listDear/faster
	l.quick, l.brisk, l.find, l.wait = listQuick/faster, listBrisk/faster, listFind/faster, listWait/faster
	return v
}

func (v *listVisit) source(w *listgen.World, o listgen.Options) {
	o.Faster, o.Now = cmp.Or(o.Faster, faster), func() time.Time { return time.UnixMilli(v.clock.Load()) }
	v.src.Store(listgen.NewSource(w, o))
}

func (v *listVisit) later(d time.Duration) { v.clock.Add(d.Milliseconds()) }

func (v *listVisit) idle() {
	v.t.Helper()
	eventually(v.t, "all reads are over", func() bool { return v.calls.now.Load() == 0 && v.a.flights.waitingFor() == 0 })
}

func (v *listVisit) ask(ctx context.Context, path, body string) *httptest.ResponseRecorder {
	who, _ := ctx.Value(listWho{}).(string)
	rc := &core.RequestCtx{Principal: core.Principal{ID: cmp.Or(who, "local"), Role: "viewer"}, Scope: v.scope}
	rc.Actor.Token = v.token
	r := httptest.NewRequest("POST", path, strings.NewReader(body)).WithContext(context.WithValue(ctx, requestCtxKey{}, rc))
	w := httptest.NewRecorder()
	if h := v.a.prom.serveNames; path == listValuesPath {
		v.a.prom.serveValuesOf(w, r)
	} else {
		h(w, r)
	}
	return w
}

// metrics asks for metrics; the time is the last hour of the clock unless more has one.
func (v *listVisit) metrics(more string) api.ListNamesResponse {
	v.t.Helper()
	rec := v.ask(context.Background(), listNamesPath, v.body(more))
	out := getJSON[api.ListNamesResponse](v.t, rec)
	if rec.Body.Len() > listBytes+4096 {
		v.t.Errorf("%d bytes", rec.Body.Len())
	}
	return out
}

func (v *listVisit) body(more string) string {
	if !strings.Contains(more, `"from"`) {
		now := v.clock.Load()
		more = fmt.Sprintf(`,"from":%d,"to":%d`, now-time.Hour.Milliseconds(), now) + more
	}
	return `{"lang":"promql","what":"metrics"` + more + `}`
}

// reads are those of a kind since the last reset, all of them for "".
func (v *listVisit) reads(kind string) (n int) {
	for _, r := range v.src.Load().Reads() {
		if kind == "" || r.Kind == kind {
			n++
		}
	}
	return n
}

func (v *listVisit) wantReads(what, kind string, want int) {
	v.t.Helper()
	if n := v.reads(kind); n != want {
		v.t.Errorf("%s: %d reads of %q, not %d", what, n, kind, want)
	}
}

// all goes through the pages.
func (v *listVisit) all(more string, between func(page int)) (names []string) {
	v.t.Helper()
	next := ""
	for page := 1; ; page++ {
		out := v.metrics(more + next)
		for _, x := range out.Items {
			names = append(names, x.Name)
		}
		if out.Next == nil {
			return names
		}
		if page > 1000 {
			v.t.Fatal("no end")
		}
		if between != nil {
			between(page)
		}
		next = fmt.Sprintf(`,"after":%q`, *out.Next)
	}
}

// ofType goes through the pages of some types.
func (v *listVisit) ofType(types ...string) (out []string) {
	v.t.Helper()
	next := ""
	for {
		l := v.metrics(fmt.Sprintf(`,"limit":200,"types":["%s"]%s`, strings.Join(types, `","`), next))
		for _, x := range l.Items {
			out = append(out, x.Name+" "+string(*x.Type))
		}
		if l.Next == nil || len(out) > 20_000 {
			return out
		}
		next = fmt.Sprintf(`,"after":%q`, *l.Next)
	}
}

// entries are the names as a list has them: the three of a histogram are one.
func entries(w *listgen.World) (out []string) {
	for i := range w.Metrics() {
		n := w.Name(i)
		if b, ok := strings.CutSuffix(n, "_bucket"); ok {
			out = append(out, b)
		} else if !strings.HasSuffix(n, "_seconds_count") && !strings.HasSuffix(n, "_seconds_sum") {
			out = append(out, n)
		}
	}
	return out
}

func state(l api.ListNamesResponse) string {
	why := api.ListReason("-")
	if l.Reason != nil {
		why = *l.Reason
	}
	total := "-"
	if l.Total != nil {
		total = fmt.Sprintf("%s %d", l.Total.Is, l.Total.N)
	}
	return fmt.Sprintf("%s %s %s", l.Listed, why, total)
}

func (v *listVisit) want(what string, l api.ListNamesResponse, want string) {
	v.t.Helper()
	if got := state(l); got != want {
		v.t.Errorf("%s: %s, not %s", what, got, want)
	}
}

func itemNames(l api.ListNamesResponse) string {
	return names(l.Items, func(x api.ListName) string { return x.Name })
}

// itest:lists-metrics, at the size of today: whole, each number exact, three reads for everybody.
func TestListsOfASmallSource(t *testing.T) {
	w := listgen.Small()
	v := visitLists(t, w, listgen.Options{})
	gauge, bucket := w.Name(4), w.Name(0)
	hist := strings.TrimSuffix(bucket, "_bucket")
	v.a.q.d.BoardQueries = boardQueries(core.BoardQuery{Text: gauge, Uses: 3}, core.BoardQuery{Text: "rate(" + bucket + "[5m]) / " + hist + "_count", Uses: 2},
		core.BoardQuery{Text: "gone_from_here", Uses: 9})
	l := v.metrics("")
	v.want("first", l, fmt.Sprintf("all - exact %d", len(entries(w))))
	if len(l.Items) != 100 || l.MinFind != 1 || l.RetryAt != nil || len(l.Missing) != 0 || l.Completeness.Truncated || l.AsOf != v.clock.Load() {
		t.Errorf("%+v", l)
	}
	a, b := l.Items[0], l.Items[1]
	if b.Name != hist || b.Uses != 2 || *b.Type != "histogram" || *b.Help == "" || strings.Join(*b.Parts, " ") != hist+"_bucket "+hist+"_count "+hist+"_sum" {
		t.Errorf("%+v", b)
	}
	if a.Name != gauge || a.Uses != 3 || !a.Checked || a.Parts != nil || *a.Series != (api.ListCount{N: w.SeriesOf(4), Is: api.ListCountIsExact}) {
		t.Errorf("%+v", a)
	}
	for i, x := range l.Items[3:] {
		if before := l.Items[i+2]; x.Series.N > before.Series.N || x.Series.N == before.Series.N && x.Name < before.Name {
			t.Errorf("%s before %s", before.Name, x.Name)
		}
	}
	v.wantReads("first", "", 3)
	// Everything else is worked out from these.
	v.src.Load().Reset()
	if all := v.all(`,"limit":200`, nil); len(all) != len(entries(w)) {
		t.Errorf("%d of %d", len(all), len(entries(w)))
	}
	found := v.metrics(`,"find":"Checkout_Err","limit":200`)
	want := 0
	for _, n := range entries(w) {
		if strings.Contains(n, "checkout_err") {
			want++
		}
	}
	v.want("found", found, fmt.Sprintf("all - exact %d", want))
	if found.MinFind != 1 || len(v.metrics(`,"find":"q"`).Items) != 100 {
		t.Error("a letter is enough in a whole list")
	}
	// What begins with the text comes first.
	if got := v.metrics(`,"find":"session"`).Items; !strings.HasPrefix(got[0].Name, "session_") || !strings.HasPrefix(got[99].Name, "session_") {
		t.Errorf("%s first", got[0].Name)
	}
	// By any of its names.
	if got := v.metrics(fmt.Sprintf(`,"only":[%q,"nothing",%q]`, hist+"_sum", gauge)); itemNames(got) != gauge+" "+hist {
		t.Error(itemNames(got))
	}
	v.want("nothing found", v.metrics(`,"find":"nothing of that"`), "all - exact 0")
	// By a word of what is said about it, too, which a page shows.
	if l := v.metrics(`,"find":"made UP","limit":1`); l.Listed != "all" || l.Total.N == 0 {
		t.Errorf("by its description: %s", state(l))
	}
	// Those that a function fits, with their number.
	fit := 0
	for _, n := range v.ofType("histogram") {
		if !strings.HasSuffix(n, " histogram") {
			t.Errorf("%s isn't asked for", n)
		}
		fit++
	}
	v.want("of a type", v.metrics(`,"types":["histogram"]`), fmt.Sprintf("all - exact %d", fit))
	if both := len(v.ofType("histogram", "counter")); fit == 0 || both <= fit || both >= len(entries(w)) {
		t.Errorf("%d histograms, %d with counters", fit, both)
	}
	v.wantReads("later", "", 0)
}

// itest:lists-metrics, with a million metrics: the largest at once, the first by name after half a minute, by one read; a search that
// the source refuses; a whole name; a filter.
func TestListsOfALargeSource(t *testing.T) {
	w := listgen.Large()
	v := visitLists(t, w, listgen.Options{})
	far := w.Name(777_777) // not among the first, nor the largest
	began := time.Now()
	first := make(chan api.ListNamesResponse)
	go func() { first <- v.metrics("") }()
	eventually(t, "the largest stand there while the names are read", func() bool {
		l := v.metrics(`,"wait":false`)
		return len(l.Items) == 100 && *l.Reason == "reading" && l.Items[0].Series.N == 5_000_000
	})
	if time.Since(began) > listSlow/faster {
		t.Errorf("only after %v", time.Since(began))
	}
	l := <-first
	if took := time.Since(began); took < listSlow/faster || took > 2*listSlow/faster {
		t.Errorf("said after %v that it is slow", took)
	}
	if state(l)[:18] != "some slow at_least" || l.Total.N < 5000 || l.Total.N > 10_000 || l.MinFind != 3 || *l.RetryAt <= v.clock.Load() || !l.Items[0].Checked {
		t.Errorf("%s %+v", state(l), l.Items[0])
	}
	if l.Items[0].Series.N != 5_000_000 {
		t.Errorf("first is %+v", l.Items[0])
	}
	// Who asks now isn't kept waiting for the same.
	began = time.Now()
	if again := v.metrics(""); state(again) != state(l) || time.Since(began) > listSlow/faster/2 {
		t.Errorf("%s after %v", state(again), time.Since(began))
	}
	eventually(t, "the names are there", func() bool { return v.metrics("").Reason == nil })
	l = v.metrics(`,"limit":200`)
	if state(l)[:15] != "some - at_least" || l.Total.N < 12_000 || l.Total.N > 20_000 || l.RetryAt != nil || !l.Completeness.Truncated {
		t.Errorf("%s %+v", state(l), l.Completeness)
	}
	v.wantReads("names of a million", "names", 1)

	v.src.Load().Reset()
	hand := v.metrics(`,"find":"checkout"`)
	if state(hand)[:21] != "some refused at_least" || len(hand.Items) != 100 || hand.RetryAt == nil {
		t.Errorf("%s", state(hand))
	}
	whole := v.metrics(fmt.Sprintf(`,"find":%q`, far))
	if state(whole) != "some refused at_least 1" || itemNames(whole) != strings.TrimSuffix(far, "_bucket") || !whole.Items[0].Checked {
		t.Errorf("%s %s", state(whole), itemNames(whole))
	}
	v.want("a whole name", v.metrics(fmt.Sprintf(`,"only":[%q,"nothing"]`, far)), "all - exact 1")
	v.wantReads("a pattern and a look for the whole name for each text, and the two names", "", 5)
	wantError(t, "two letters", v.ask(context.Background(), listNamesPath, v.body(`,"find":"ch"`)), 400, "invalid", "/find", "lists.find_short")

	v.src.Load().Reset()
	under := v.metrics(`,"matchers":[{"label":"env","op":"=","value":"a"}]`)
	if state(under)[:11] != "all - exact" || under.Total.N < 5000 {
		t.Errorf("%s", state(under))
	}
	some := v.metrics(`,"matchers":[{"label":"env","op":"=","value":"a"}],"find":"queue"`)
	if some.Listed != "all" || some.Total.N == 0 || some.Total.N > under.Total.N/5 {
		t.Errorf("%s", state(some))
	}
	v.wantReads("under a filter", "names", 1)
	if r := v.src.Load().Reads()[0]; r.Kind != "names" || r.Limit != 10_001 {
		t.Errorf("%+v", r)
	}
	if n := v.calls.most.Load(); n > 2 {
		t.Errorf("%d reads at once for one person", n)
	}
}

// At four times the cost the names never come: the largest stay, the source is left alone, and a whole name is still found.
func TestListsOfASourceThatIsTooSlow(t *testing.T) {
	v := visitLists(t, listgen.Large(), listgen.Options{Slower: 4})
	v.metrics("")
	eventually(t, "the long read is given up", func() bool { return v.a.flights.waitingFor() == 0 && v.calls.now.Load() == 0 })
	l := v.metrics("")
	if state(l)[:9] != "some slow" || *l.RetryAt != v.clock.Load()+time.Minute.Milliseconds() || len(l.Items) != 100 {
		t.Errorf("%s %v", state(l), l.RetryAt)
	}
	if got := v.metrics(fmt.Sprintf(`,"only":[%q]`, listgen.Large().Name(777_777))); got.Listed != "all" || len(got.Items) != 1 {
		t.Errorf("%s", state(got))
	}
	n := 0
	for _, r := range v.src.Load().Reads() {
		if r.Kind == "names" && len(r.Match) == 0 {
			n++
		}
	}
	if n != 1 {
		t.Errorf("%d reads of all names", n)
	}
}

// itest:lists-time: whole hours, one read for all who ask in the same; the list of the hour before until the new one is there.
func TestListsTime(t *testing.T) {
	yesterday := listNoon.Add(-24 * time.Hour)
	w := listgen.SmallWith(map[int]listgen.Life{5: {To: yesterday}, 6: {From: listNoon.Add(2 * time.Hour)}})
	v := visitLists(t, w, listgen.Options{})
	all := len(entries(listgen.Small()))
	l := v.metrics("")
	v.want("at 14:02", l, fmt.Sprintf("all - exact %d", all-2))
	if h := time.Hour.Milliseconds(); l.Window.From != v.clock.Load()/h*h-h || l.Window.To != v.clock.Load()/h*h+h {
		t.Errorf("%+v", l.Window)
	}
	v.later(4 * time.Minute)
	v.metrics("")
	v.wantReads("at 14:06", "names", 1)
	old := *l.Window
	v.later(55 * time.Minute)
	l = v.metrics(`,"wait":false`)
	v.want("at 15:01, at once", l, fmt.Sprintf("some reading at_least %d", all-2))
	if *l.Window != old || len(l.Items) != 100 {
		t.Errorf("%+v", l.Window)
	}
	v.wantReads("nothing is read for it", "names", 1)
	l = v.metrics("")
	v.want("then", l, fmt.Sprintf("all - exact %d", all-2))
	if l.Window.From != old.From+time.Hour.Milliseconds() {
		t.Errorf("%+v", l.Window)
	}
	v.wantReads("at 15:01", "names", 2)
	// Last week: whole days, with what ended yesterday; the numbers of series are of now.
	now := v.clock.Load()
	l = v.metrics(fmt.Sprintf(`,"from":%d,"to":%d,"only":[%q]`, now-8*dayMs, now-dayMs/2, w.Name(5)))
	if len(l.Items) != 1 || l.Window.From%dayMs != 0 || l.Window.To%dayMs != 0 || l.Window.To-l.Window.From != 9*dayMs {
		t.Errorf("%+v %+v", l.Items, l.Window)
	}
	l = v.metrics(fmt.Sprintf(`,"from":%d,"to":%d`, now-50*time.Hour.Milliseconds(), now-48*time.Hour.Milliseconds()))
	v.want("the day before yesterday", l, fmt.Sprintf("all - exact %d", all-1))
	if l.Items[0].Series.Is != "about" {
		t.Errorf("%+v", l.Items[0].Series)
	}
	// An hour that ends with the clock's isn't taken for the one that begins there.
	end := listNoon.Add(2 * time.Hour).Truncate(time.Hour).UnixMilli()
	v.src.Load().Reset()
	v.metrics(fmt.Sprintf(`,"from":%d,"to":%d`, end-time.Hour.Milliseconds(), end))
	if r := v.src.Load().Reads()[0]; r.To.UnixMilli() != end-time.Minute.Milliseconds() {
		t.Errorf("until %v", r.To)
	}
}

// Kept for 5 minutes, or 30 where the read was dear; then the old list at once and one read for everybody.
func TestListsAreKeptByTheirCost(t *testing.T) {
	var cost atomic.Int64
	v := visitLists(t, listgen.Small(), listgen.Options{On: func(r *listgen.Read) {
		if r.Kind == "names" {
			r.Cost = time.Duration(cost.Load())
		}
	}})
	for name, c := range map[string]struct{ cost, kept time.Duration }{"quick": {0, 5 * time.Minute}, "dear": {3 * time.Second, 30 * time.Minute}} {
		v.clock.Store(listNoon.UnixMilli() + int64(len(name))*100*dayMs)
		cost.Store(int64(c.cost))
		v.metrics("")
		v.src.Load().Reset()
		v.later(c.kept - 2*time.Minute)
		v.metrics("")
		v.idle() // the numbers may have been renewed by then, and that is done once in a minute
		v.wantReads(name, "names", 0)
		v.later(2 * time.Minute)
		if l := v.metrics(""); l.Listed != "all" || l.AsOf != v.clock.Load()-c.kept.Milliseconds() {
			t.Errorf("%s: %s, as of %d", name, state(l), l.AsOf)
		}
		for range 5 {
			v.metrics("")
		}
		eventually(t, "it is read anew", func() bool { return v.metrics("").AsOf >= v.clock.Load()-120_000 }) // its numbers may be of two minutes ago
		v.wantReads(name+" renewed", "names", 1)
	}
}

// itest:lists-back-off.
func TestListsBackOff(t *testing.T) {
	var how atomic.Pointer[func(*listgen.Read)]
	set := func(f func(*listgen.Read)) { how.Store(&f) }
	late := func(r *listgen.Read) { r.Cost = 100 * time.Second }
	good := func(*listgen.Read) {}
	body := `,"matchers":[{"label":"env","op":"=","value":"a"}]` // 10 s, and no going on
	visit := func() *listVisit {
		return visitLists(t, listgen.Small(), listgen.Options{On: func(r *listgen.Read) {
			if r.Kind == "names" {
				(*how.Load())(r)
			}
		}})
	}
	t.Run("one late read", func(t *testing.T) {
		set(late)
		v := visit()
		l := v.metrics(body)
		v.want("late", l, "some slow at_least 0")
		if *l.RetryAt != v.clock.Load()+60_000 {
			t.Errorf("again at %d", *l.RetryAt)
		}
		set(good)
		v.later(59 * time.Second)
		v.metrics(body)
		v.metrics(body + `,"retry":true`) // somebody tried less than a minute ago
		v.wantReads("within a minute", "names", 1)
		v.later(time.Second)
		if l := v.metrics(body); l.Listed != "all" {
			t.Errorf("after a minute: %s", state(l))
		}
	})
	t.Run("always late", func(t *testing.T) {
		set(late)
		v := visit()
		v.clock.Store(listNoon.Truncate(24 * time.Hour).UnixMilli())
		window := fmt.Sprintf(`,"from":%d,"to":%d`, v.clock.Load()-dayMs, v.clock.Load()) + body
		v.metrics(window)
		for i, pause := range []time.Duration{1, 2, 4, 8} {
			v.later(pause*time.Minute - time.Second)
			v.metrics(window)
			v.wantReads(fmt.Sprintf("just before the end of pause %d", i), "names", i+1)
			if i == 3 { // by hand, in the middle of one: for everybody together
				v.metrics(window + `,"retry":true`)
				v.metrics(window + `,"retry":true`)
				v.wantReads("by hand", "names", i+2)
				break
			}
			v.later(time.Second)
			v.metrics(window)
			v.wantReads(fmt.Sprintf("after pause %d", i), "names", i+2)
		}
	})
	t.Run("up to an hour", func(t *testing.T) {
		set(late)
		v := visit()
		q := v.a.prom.listAsking(&core.RequestCtx{Tenant: core.TenantCtx{Binding: v.binding}}, nil, stretch{0, 1})
		for i, want := range []time.Duration{1, 2, 4, 8, 16, 32, 60, 60} {
			_ = q.learn(t.Context(), "k", false, pulsusdb.NewError(pulsusdb.KindTimeout))
			v.later(want*time.Minute - time.Second)
			if q.pause("k") == nil {
				t.Errorf("pause %d is too short", i)
			}
			v.later(time.Second)
			if q.pause("k") != nil {
				t.Errorf("pause %d is too long", i)
			}
		}
		_ = q.learn(t.Context(), "k", false, nil) // a good one ends it
		_ = q.learn(t.Context(), "k", false, pulsusdb.NewError(pulsusdb.KindTooBroad))
		if v.later(time.Minute); q.pause("k") != nil {
			t.Error("a good read doesn't count")
		}
	})
	t.Run("a lost connection, a busy source", func(t *testing.T) {
		for status, f := range map[int]func(*listgen.Read){502: func(r *listgen.Read) { r.Lost = true }, 429: func(r *listgen.Read) { r.Status = 429 }} {
			set(f)
			v := visit()
			if rec := v.ask(t.Context(), listNamesPath, v.body(body)); rec.Code != status {
				t.Errorf("%d %s", rec.Code, rec.Body)
			}
			set(good)
			if l := v.metrics(body); l.Listed != "all" {
				t.Errorf("at once after %d: %s", status, state(l))
			}
		}
	})
	t.Run("the old list stays", func(t *testing.T) {
		set(good)
		v := visit()
		v.clock.Store(listNoon.UnixMilli())
		first := v.metrics(body)
		set(late)
		for range 4 {
			v.later(6 * time.Minute)
			if l := v.metrics(body); state(l) != state(first) || l.AsOf != first.AsOf {
				t.Errorf("%s of %d", state(l), l.AsOf)
			}
			eventually(t, "the renewal is over", func() bool { return v.calls.now.Load() == 0 && v.a.flights.waitingFor() == 0 })
		}
		v.later(35 * time.Minute) // and the next hour stands on it, too
		l := v.metrics(body)
		if state(l)[:9] != "some slow" || l.AsOf != first.AsOf || *l.Window != *first.Window {
			t.Errorf("%s %+v", state(l), l.Window)
		}
	})
	t.Run("refused", func(t *testing.T) {
		set(func(r *listgen.Read) { r.Status = 422 })
		v := visit()
		v.want("refused", v.metrics(body), "some refused at_least 0")
	})
}

// A read that somebody waits for ends when they go; one that goes on by itself is kept. Only one does at a time.
func TestListsLongReads(t *testing.T) {
	v := visitLists(t, listgen.Large(), listgen.Options{})
	ctx, cancel := context.WithTimeout(t.Context(), listSlow/faster/2)
	defer cancel()
	v.ask(ctx, listNamesPath, v.body(""))
	eventually(t, "it ends when nobody waits", func() bool {
		r := v.src.Load().Reads()
		return slices.ContainsFunc(r, func(r listgen.Read) bool { return r.Kind == "names" && r.Left })
	})
	v.src.Load().Reset()
	// Two others at once, of other days: one goes on, and the other is tried again later.
	var wg sync.WaitGroup
	window := func(days int64) string {
		return fmt.Sprintf(`,"from":%d,"to":%d`, v.clock.Load()-days*dayMs-3_600_000, v.clock.Load()-days*dayMs)
	}
	for days := range int64(2) {
		wg.Go(func() {
			if l := v.metrics(window(days)); state(l)[:9] != "some slow" {
				t.Errorf("%s", state(l))
			}
		})
	}
	wg.Wait()
	eventually(t, "one is there", func() bool { return v.metrics(window(0)).Reason == nil || v.metrics(window(1)).Reason == nil })
	v.wantReads("two days", "names", 2)
	if n := v.calls.most.Load(); n > 4 {
		t.Errorf("%d reads at once", n)
	}
	v.later(time.Minute)
	v.metrics(window(0))
	v.metrics(window(1))
	v.wantReads("the other one after a minute", "names", 3)
}

// itest:lists-pages: none twice, none left out, though the list is read anew and its order changes.
func TestListsPages(t *testing.T) {
	spec := listgen.Spec{Metrics: 2500, Series: 60_000, Labels: []listgen.Label{{Name: "pod", Values: 60_000}}}
	w := listgen.New(spec)
	spec.Series = 90_000 // the large ones are larger
	grown := listgen.New(spec)
	v := visitLists(t, w, listgen.Options{})
	want := entries(w)
	check := func(what string, got, want []string) {
		t.Helper()
		got, want = slices.Sorted(slices.Values(got)), slices.Sorted(slices.Values(want))
		if !slices.Equal(got, want) {
			t.Errorf("%s: %d entries of %d, %d of them different", what, len(got), len(want), len(slices.Compact(got)))
		}
	}
	renew := func(int) {
		first := v.metrics("").AsOf
		v.later(5 * time.Minute)
		eventually(t, "it is read anew", func() bool { return v.metrics("").AsOf > first })
	}
	check("as it is", v.all(`,"limit":200`, nil), want)
	check("renewed twice", v.all(`,"limit":200`, func(page int) {
		if page == 3 || page == 5 {
			renew(page)
		}
	}), want)
	check("with other numbers", v.all(`,"limit":200`, func(page int) {
		if page == 2 {
			v.source(grown, listgen.Options{})
			renew(page)
		}
	}), want)
	var some []string
	for _, n := range want {
		if strings.Contains(n, "session") {
			some = append(some, n)
		}
	}
	check("found", v.all(`,"find":"session","limit":7`, nil), some)
}

// itest:lists-scope: nothing of another tenant, scope or kind of access, and no uses without the right to read boards.
func TestListsScope(t *testing.T) {
	v := visitLists(t, listgen.Small(), listgen.Options{})
	gauge := listgen.Small().Name(4)
	v.a.q.d.BoardQueries = boardQueries(core.BoardQuery{Text: gauge, Uses: 3})
	reads := func(what string, want int) api.ListNamesResponse {
		t.Helper()
		v.src.Load().Reset()
		if known := v.metrics(`,"wait":false`); (known.Listed == "all") != (want == 0) {
			t.Errorf("%s: known %s", what, state(known))
		}
		v.wantReads(what+" without waiting", "", 0)
		l := v.metrics("")
		v.wantReads(what, "", want)
		return l
	}
	reads("first", 3)
	reads("again", 0)
	v.token = uuid.New()
	reads("a program", 3)
	v.token = uuid.Nil
	v.binding.ID = uuid.New()
	reads("another tenant", 3)
	v.binding.ScopeOrgID = "b"
	reads("another organisation at the source", 3)
	v.binding.ScopeSeq++
	if l := reads("after a change of access", 3); l.Items[0].Name != gauge || l.Items[0].Uses != 3 {
		t.Errorf("%+v", l.Items[0])
	}
	v.a.q.d.Authz = noBoards{}
	v.src.Load().Reset()
	l := v.metrics("")
	if l.Items[0].Name == gauge || slices.ContainsFunc(l.Items, func(x api.ListName) bool { return x.Uses != 0 }) || len(l.Missing) != 0 {
		t.Errorf("%+v", l.Items[0])
	}
	v.wantReads("without the right to read boards", "", 0)
	v.scope = core.DataScope{}
	if rec := v.ask(t.Context(), listNamesPath, v.body("")); rec.Code != 403 {
		t.Errorf("no full scope: %d", rec.Code)
	}
}

type noBoards struct{ authz.Roles }

func (noBoards) Holds(_ context.Context, _ *core.RequestCtx, p core.Permission) (bool, error) {
	return p != core.PermBoardRead, nil
}

// What only boards know is said to be unchecked, and goes once the source has been asked for it. A whole list has none of it.
func TestListsNamesOfBoards(t *testing.T) {
	v := visitLists(t, listgen.Large(), listgen.Options{On: func(r *listgen.Read) {
		if r.Kind == "names" && len(r.Match) == 0 {
			r.Cost = 200 * time.Second
		}
	}})
	far := listgen.Large().Name(777_778)
	v.a.q.d.BoardQueries = boardQueries(core.BoardQuery{Text: "of_another_tenant", Uses: 9}, core.BoardQuery{Text: far, Uses: 2}, core.BoardQuery{Text: `ALERTS{a="b"}`, Uses: 4})
	l := v.metrics("")
	if l.Items[0].Name != "of_another_tenant" || l.Items[0].Checked || l.Items[0].Series != nil || l.Items[1].Name != far || l.Items[1].Checked || !l.Items[2].Checked {
		t.Errorf("%+v", l.Items[:3])
	}
	total := l.Total.N
	if l := v.metrics(`,"only":["of_another_tenant"]`); len(l.Items) != 0 || l.Listed != "all" {
		t.Errorf("%+v", l)
	}
	if l := v.metrics(""); l.Items[0].Name != far || l.Total.N != total {
		t.Errorf("%+v", l.Items[0])
	}
	v.want("under a filter boards prove nothing", v.metrics(`,"matchers":[{"label":"nothing","op":"=","value":"a"}]`), "all - exact 0")
}

// What is wrong is refused before anything is read.
func TestListsChecks(t *testing.T) {
	v := visitLists(t, listgen.Small(), listgen.Options{})
	long := strings.Repeat("x", 257)
	for body, want := range map[string]string{
		`{"what":"metrics","from":1,"to":2}`:                                   "/lang field.required",
		`{"lang":"sql","what":"metrics","from":1,"to":2}`:                      "/lang field.range",
		`{"lang":"logql","what":"labels","from":1,"to":2}`:                     "/lang lists.not_yet",
		`{"lang":"logql","what":"metrics","from":1,"to":2}`:                    "/lang lists.not_yet",
		`{"lang":"promql","from":1,"to":2}`:                                    "/what field.required",
		`{"lang":"promql","what":"all","from":1,"to":2}`:                       "/what field.range",
		`{"lang":"promql","what":"metrics","to":2}`:                            "/from field.required",
		`{"lang":"promql","what":"metrics","from":2,"to":2}`:                   "/to field.range",
		`{"lang":"promql","what":"metrics","from":-1,"to":2}`:                  "/from field.range",
		v.body(`,"query":"{ }"`):                                               "/query field.unexpected",
		v.body(`,"limit":201`):                                                 "/limit field.range",
		v.body(`,"limit":0`):                                                   "/limit field.range",
		v.body(`,"find":""`):                                                   "/find field.range",
		v.body(`,"find":"` + long + `"`):                                       "/find field.range",
		v.body(`,"find":"ALERTS"`):                                             "/find query.reserved",
		v.body(`,"only":[]`):                                                   "/only field.range",
		v.body(`,"only":["a"],"find":"abc"`):                                   "/only field.range",
		v.body(`,"only":["a","` + long + `"]`):                                 "/only/1 field.range",
		v.body(`,"only":["ALERTS"]`):                                           "/only query.reserved",
		v.body(`,"only":["` + strings.Repeat(`a","`, 20) + `a"]`):              "/only field.range",
		v.body(`,"after":"nothing of ours"`):                                   "/after field.range",
		v.body(`,"page":"` + long + `"`):                                       "/page field.range",
		v.body(`,"types":[]`):                                                  "/types field.range",
		v.body(`,"types":["gauge","odd"]`):                                     "/types/1 field.range",
		`{"lang":"promql","what":"labels","from":1,"to":2,"types":["gauge"]}`:  "/types field.unexpected",
		v.body(`,"metric":""`):                                                 "/metric field.range",
		v.body(`,"matchers":[{"label":"a","op":"~","value":"b"}]`):             "/matchers/0/op field.range",
		v.body(`,"matchers":[{"label":"__name__","op":"=","value":"ALERTS"}]`): "/matchers query.reserved",
	} {
		at, key, _ := strings.Cut(want, " ")
		code := "invalid"
		if key == "query.reserved" {
			code = "virtual_unsupported"
		}
		wantError(t, body[:min(len(body), 120)], v.ask(t.Context(), listNamesPath, body), 400, code, at, key)
	}
	v.wantReads("nothing", "", 0)
	// The metric alone is its own list.
	if l := v.metrics(fmt.Sprintf(`,"metric":%q`, listgen.Small().Name(3))); l.Listed != "all" || itemNames(l) != listgen.Small().Name(3) {
		t.Errorf("%s %s", state(l), itemNames(l))
	}
}

// Exactly 10,000 names are a whole list, one more isn't; of a source that says it gave a part, the list says so and lasts for seconds.
func TestListsWhereWholeEnds(t *testing.T) {
	for metrics, want := range map[int]api.ListListed{10_000: "all", 10_001: "some"} {
		w := listgen.New(listgen.Spec{Metrics: metrics, Series: 300_000, Labels: []listgen.Label{{Name: "pod", Values: 300_000}}})
		if l := visitLists(t, w, listgen.Options{}).metrics(""); l.Listed != want || (l.Total.Is == "exact") != (want == "all") {
			t.Errorf("%d: %s", metrics, state(l))
		}
	}
	src := (&promSource{}).add("a", "x", "1").add("b", "x", "1")
	src.warnOn.Store(namesCall)
	v := visitProm(t, src, pulsusdb.Options{})
	ask := func() api.ListNamesResponse {
		rec := httptest.NewRecorder()
		v.a.prom.serveNames(rec, v.request(listNamesPath, sel("", `,"lang":"promql","what":"metrics"`)))
		return getJSON[api.ListNamesResponse](t, rec)
	}
	if l := ask(); l.Listed != "some" || l.Total.Is != "at_least" || strings.Join(l.Completeness.Warnings, "") != "a part of the data is missing" {
		t.Errorf("%s %+v", state(l), l.Completeness)
	}
	v.later(promPartialAge)
	src.warnOn.Store("")
	if l := ask(); l.Listed != "all" {
		t.Errorf("%s", state(l))
	}
}
