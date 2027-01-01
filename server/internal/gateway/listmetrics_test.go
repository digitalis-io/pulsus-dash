package gateway

import (
	"context"
	"fmt"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusfake/listgen"
)

// worlds are two sources with the same metrics, whose numbers of series differ.
func worlds(metrics int) (w, grown *listgen.World) {
	spec := listgen.Spec{Metrics: metrics, Series: 60_000, Labels: []listgen.Label{{Name: "pod", Values: 60_000}}}
	w = listgen.New(spec)
	spec.Series = 200_000
	spec.Least = 30
	return w, listgen.New(spec)
}

// itest:lists-pages: who goes through the pages goes through the list of the first one, whatever became of it meanwhile.
func TestListsPagesOfOneList(t *testing.T) {
	w, grown := worlds(2500)
	check := func(t *testing.T, got, want []string) {
		t.Helper()
		got, want = slices.Sorted(slices.Values(got)), slices.Sorted(slices.Values(want))
		if !slices.Equal(got, want) {
			t.Errorf("%d entries of %d, %d different", len(got), len(want), len(slices.Compact(slices.Clone(got))))
		}
	}
	change := func(v *listVisit, to *listgen.World, o listgen.Options) {
		first := v.metrics("").AsOf
		v.source(to, o)
		v.later(5 * time.Minute)
		eventually(t, "it is read anew", func() bool { return v.metrics("").AsOf > first })
	}
	t.Run("numbers that came later", func(t *testing.T) {
		var busy atomic.Bool
		busy.Store(true)
		v := visitLists(t, w, listgen.Options{On: func(r *listgen.Read) {
			if r.Kind == "counts" && busy.Load() {
				r.Status = 429
			}
		}})
		check(t, v.all(`,"limit":200`, func(page int) {
			if page == 1 {
				busy.Store(false)
				v.later(16 * time.Second)
				v.metrics("")
			}
		}), entries(w))
	})
	t.Run("other numbers twice", func(t *testing.T) {
		v := visitLists(t, w, listgen.Options{})
		check(t, v.all(`,"limit":200`, func(page int) {
			switch page {
			case 2:
				change(v, grown, listgen.Options{})
			case 4:
				change(v, w, listgen.Options{})
			}
		}), entries(w))
	})
	t.Run("names that are late", func(t *testing.T) {
		late := listgen.Options{On: func(r *listgen.Read) {
			if r.Kind == "names" {
				r.Cost = 200 * time.Second
			}
		}}
		v := visitLists(t, w, late)
		v.metrics("")
		check(t, v.all(`,"limit":200`, func(page int) {
			if page == 2 {
				v.source(grown, late)
				v.later(5 * time.Minute)
				v.metrics(`,"only":["nothing"]`) // the numbers are read anew
				v.metrics("")
			}
		}), entries(w))
	})
	t.Run("a search", func(t *testing.T) {
		w, grown := worlds(12_000)
		v := visitLists(t, w, listgen.Options{})
		var want []string
		for _, n := range entries(w) {
			if strings.Contains(n, "checkout_error") {
				want = append(want, n)
			}
		}
		check(t, v.all(`,"find":"checkout_error","limit":3`, func(page int) {
			if page == 1 || page == 3 {
				v.source([]*listgen.World{grown, w}[page/3], listgen.Options{})
				v.later(5 * time.Minute)
				v.metrics(`,"find":"checkout_error"`)
			}
		}), want)
	})
}

// Three servers don't know each other's lists: the next page goes on behind the last entry, and says that it is of another list if it is.
func TestListsPagesAtAnotherServer(t *testing.T) {
	w, grown := worlds(2500)
	walk := func(next *listgen.World) (got []string, changed int) {
		vs := []*listVisit{visitLists(t, w, listgen.Options{}), visitLists(t, next, listgen.Options{})}
		after := ""
		for page := 0; ; page++ {
			if page > 100 {
				t.Fatal("no end")
			}
			l := vs[page%2].metrics(`,"limit":200` + after)
			if l.Changed != nil && *l.Changed {
				changed++
			}
			for _, x := range l.Items {
				got = append(got, x.Name)
			}
			if l.Next == nil {
				return got, changed
			}
			after = fmt.Sprintf(`,"after":%q`, *l.Next)
		}
	}
	got, changed := walk(w)
	if n := len(slices.Compact(slices.Sorted(slices.Values(got)))); n != 2000 || len(got) != 2000 || changed != 0 {
		t.Errorf("the same source: %d entries, %d different, changed %d times", len(got), n, changed)
	}
	if got, changed = walk(grown); len(got) <= 200 || changed == 0 {
		t.Errorf("other numbers: %d entries, changed %d times", len(got), changed)
	}
	// So it is when the list isn't kept any more.
	v := visitLists(t, w, listgen.Options{})
	l := v.metrics("")
	v.source(grown, listgen.Options{})
	v.later(2 * time.Hour)
	if l = v.metrics(fmt.Sprintf(`,"after":%q`, *l.Next)); l.Changed == nil || !*l.Changed || len(l.Items) == 0 {
		t.Errorf("%+v", l)
	}
}

// Somebody's search doesn't put everybody's list in its order.
func TestListsSearchAndPlainAtOnce(t *testing.T) {
	v := visitLists(t, listgen.Small(), listgen.Options{})
	want := v.metrics("").Items[0].Name
	for range 3 {
		v.later(2 * time.Hour)
		v.src.Load().Reset()
		var wg sync.WaitGroup
		wg.Go(func() { v.metrics(`,"find":"warehouse_worker"`) })
		eventually(t, "it is read", func() bool { return v.reads("names") == 1 })
		for range 2 {
			if got := v.metrics("").Items[0].Name; got != want {
				t.Errorf("%s first, not %s", got, want)
			}
		}
		wg.Wait()
	}
}

// Entries of q.only are all in the one answer that there is.
func TestListsOnlyIsOnePage(t *testing.T) {
	w := listgen.Small()
	v := visitLists(t, w, listgen.Options{})
	if l := v.metrics(fmt.Sprintf(`,"limit":2,"only":[%q,%q,%q,%q]`, w.Name(3), w.Name(4), w.Name(5), w.Name(6))); len(l.Items) != 4 || l.Next != nil {
		t.Errorf("%d items, next %v", len(l.Items), l.Next)
	}
}

// Many time ranges, each looked at while it is read and after: none pushes the pages of another out, and an old one is made again.
func TestListsOfManyTimesStay(t *testing.T) {
	v := visitLists(t, listgen.Large(), listgen.Options{On: func(r *listgen.Read) {
		if r.Kind == "names" {
			r.Cost = 0
		}
	}})
	at := func(days int64) string {
		end := listNoon.UnixMilli() - days*dayMs
		return fmt.Sprintf(`,"from":%d,"to":%d`, end-3_600_000, end)
	}
	next := *v.metrics(at(0)).Next
	for days := range int64(4) {
		v.metrics(at(days+1) + `,"wait":false`)
		v.metrics(at(days + 1))
	}
	if l := v.metrics(at(0) + fmt.Sprintf(`,"after":%q`, next)); l.Changed != nil {
		t.Error("the list is gone after four others")
	}
	for days := range int64(8) {
		v.metrics(at(days + 10))
	}
	v.later(31 * time.Minute)
	v.source(listgen.Large(), listgen.Options{On: func(r *listgen.Read) { r.Cost = 200 * time.Second }})
	if l := v.metrics(at(0)); l.Reason != nil || l.Total.N < 12_000 {
		t.Errorf("half an hour later: %s", state(l))
	}
}

// Time ranges don't push each other's names out.
func TestListsOfManyTimes(t *testing.T) {
	v := visitLists(t, listgen.Large(), listgen.Options{On: func(r *listgen.Read) { r.Cost = 0 }})
	for round, want := range []int{10, 0, 0} {
		v.src.Load().Reset()
		for days := range int64(10) {
			end := v.clock.Load() - days*dayMs
			if l := v.metrics(fmt.Sprintf(`,"from":%d,"to":%d`, end-3_600_000, end)); l.Reason != nil {
				t.Errorf("%s", state(l))
			}
		}
		v.wantReads(fmt.Sprintf("round %d", round), "names", want)
	}
}

func lateNames(r *listgen.Read) {
	if r.Kind == "names" && len(r.Match) == 0 {
		r.Cost = 200 * time.Second
	}
}

// What a read under a filter hasn't found may be there all the same, and what it has shown to be gone goes by the name that it is listed by.
func TestListsAbsent(t *testing.T) {
	v := visitLists(t, listgen.Large(), listgen.Options{On: lateNames})
	far := listgen.Large().Name(777_778)
	v.a.q.d.BoardQueries = boardQueries(core.BoardQuery{Text: far, Uses: 9}, core.BoardQuery{Text: "gone_seconds_bucket", Uses: 5})
	if l := v.metrics(""); l.Items[0].Name != far || l.Items[1].Name != "gone_seconds" {
		t.Fatalf("%+v", l.Items[:2])
	}
	v.metrics(fmt.Sprintf(`,"only":[%q],"matchers":[{"label":"env","op":"=","value":"nope"}]`, far))
	if l := v.metrics(""); l.Items[0].Name != far {
		t.Errorf("a metric that isn't there under a filter is hidden without it: %+v", l.Items[0])
	}
	v.metrics(`,"only":["gone_seconds_bucket"]`)
	if l := v.metrics(""); slices.ContainsFunc(l.Items, func(x api.ListName) bool { return x.Name == "gone_seconds" }) {
		t.Error("a histogram that isn't there is still listed")
	}
}

// Trying again by hand counts from its beginning, also for who leaves.
func TestListsRetryIsOnceAMinute(t *testing.T) {
	v := visitLists(t, listgen.Small(), listgen.Options{On: func(r *listgen.Read) {
		if r.Kind == "names" {
			r.Cost = 100 * time.Second
		}
	}})
	v.metrics(underA)
	v.later(time.Minute / 2)
	v.metrics(underA + `,"retry":true`) // less than a minute after the first
	v.wantReads("too early", "names", 1)
	v.later(time.Minute) // the first pause is over; another late read makes one of two minutes
	v.metrics(underA)
	v.later(time.Minute)
	v.src.Load().Reset()
	for range 15 {
		ctx, cancel := context.WithTimeout(t.Context(), 40*time.Millisecond)
		v.ask(ctx, listNamesPath, v.body(underA+`,"retry":true`))
		cancel()
	}
	v.wantReads("fifteen who leave", "names", 1)
}

// Of an answer that the source calls a part the seconds count from when it came, not from when it was asked for.
func TestKeptPartCountsFromItsEnd(t *testing.T) {
	now := time.Unix(1_800_000_000, 0)
	k := keptReads{now: func() time.Time { return now }, one: 1000, all: 1000, most: 10}
	k.putAt(demoBindingID, "k", found{v: 1, brief: true}, now.Add(-30*time.Second), 0)
	now = now.Add(promPartialAge - time.Second)
	if !k.has("k", time.Minute) {
		t.Error("it isn't kept")
	}
	if now = now.Add(time.Second); k.has("k", time.Minute) {
		t.Error("it is kept for too long")
	}
}

// A pause is the source's own error to who doesn't know of pauses.
func TestPauseIsTheSourcesError(t *testing.T) {
	v := visitLists(t, listgen.Small(), listgen.Options{})
	q := v.a.prom.listAsking(&core.RequestCtx{Tenant: core.TenantCtx{Binding: v.binding}}, nil, stretch{0, 1})
	for kind, want := range map[pulsusdb.ErrorKind]int{pulsusdb.KindTimeout: 504, pulsusdb.KindTooBroad: 422} {
		k := fmt.Sprint(kind)
		if e := v.a.q.failure(t.Context(), q.learn(t.Context(), k, false, pulsusdb.NewError(kind))); e.status != want {
			t.Errorf("%d, not %d", e.status, want)
		}
		first := q.pause(k).(*paused).until
		_ = q.learn(t.Context(), k, false, q.pause(k)) // a read that found the pause says nothing new
		if got := q.pause(k).(*paused).until; !got.Equal(first) {
			t.Errorf("the pause grew until %v", got)
		}
	}
}

// A histogram is found whole by any of its names.
func TestListsFindHistograms(t *testing.T) {
	w, _ := worlds(12_000)
	v := visitLists(t, w, listgen.Options{})
	base := strings.TrimSuffix(w.Name(11_000), "_bucket")
	parts := base + "_bucket " + base + "_count " + base + "_sum"
	for _, find := range []string{base + "_sum", base + "_bucket", base + "_co", base} {
		l := v.metrics(fmt.Sprintf(`,"find":%q`, find))
		if itemNames(l) != base || l.Listed != "all" || *l.Items[0].Type != "histogram" || (l.Items[0].Parts != nil) != (find == base) {
			t.Errorf("%s: %s %+v", find, state(l), l.Items)
		}
	}
	if l := v.metrics(fmt.Sprintf(`,"only":[%q]`, base)); l.Items[0].Parts == nil || strings.Join(*l.Items[0].Parts, " ") != parts {
		t.Errorf("%+v", l.Items)
	}
	// Of many none is left out.
	n := 0
	for _, x := range entries(w) {
		if strings.HasSuffix(x, "0_seconds") {
			n++
		}
	}
	v.want("many by their endings", v.metrics(`,"find":"0_seconds_sum"`), fmt.Sprintf("all - exact %d", n))
	for _, x := range v.metrics(`,"find":"bucket","limit":200`).Items {
		if x.Parts != nil && len(*x.Parts) != 3 {
			t.Fatalf("%+v", x)
		}
	}
}

// When everything is late, what is known is the answer, and no error.
func TestListsAllLate(t *testing.T) {
	for _, places := range []int{16, 4} {
		v := visitListsWith(t, listgen.Small(), listgen.Options{On: func(r *listgen.Read) { r.Cost = 200 * time.Second }}, pulsusdb.Options{TenantConcurrency: places})
		var wg sync.WaitGroup
		for days := range int64(2) {
			wg.Go(func() {
				end := v.clock.Load() - days*dayMs
				rec := v.ask(t.Context(), listNamesPath, v.body(fmt.Sprintf(`,"from":%d,"to":%d`, end-3_600_000, end)))
				if rec.Code != 200 || !strings.Contains(rec.Body.String(), `"reason":"slow"`) || !strings.Contains(rec.Body.String(), `"missing":["types","series"]`) {
					t.Errorf("%d places: %d %s", places, rec.Code, rec.Body)
				}
			})
		}
		wg.Wait()
	}
}

// Who doesn't wait costs no read, and is refused nothing that could be looked for in what is there.
func TestListsWithoutWaiting(t *testing.T) {
	w, _ := worlds(12_000)
	v := visitLists(t, w, listgen.Options{})
	if l := v.metrics(`,"find":"q","wait":false`); l.Listed != "some" || *l.Reason != "reading" {
		t.Errorf("%s", state(l))
	}
	v.metrics("")
	v.later(4 * time.Minute)
	v.metrics(`,"find":"checkout_error"`)
	v.later(2 * time.Minute) // now types and numbers are older than five minutes, and the search isn't
	v.src.Load().Reset()
	if l := v.metrics(`,"find":"checkout_error","wait":false`); l.Listed != "all" || len(l.Items) == 0 {
		t.Errorf("%s", state(l))
	}
	v.idle()
	v.wantReads("without waiting", "", 0)
}

// An answer is as old as the oldest thing in it.
func TestListsAsOf(t *testing.T) {
	v := visitLists(t, listgen.Small(), listgen.Options{})
	first := v.metrics("").AsOf
	v.later(4 * time.Minute)
	if l := v.metrics(underA); l.AsOf != first {
		t.Errorf("%d ms younger than its numbers", l.AsOf-first)
	}
}

// What can't be read about the entries isn't asked for at each request.
func TestListsPartThatFailsRests(t *testing.T) {
	var status atomic.Int64
	status.Store(429)
	v := visitLists(t, listgen.Small(), listgen.Options{On: func(r *listgen.Read) {
		if s := int(status.Load()); r.Kind == "counts" && s != 0 {
			r.Status = s
		}
	}})
	for range 20 {
		if l := v.metrics(""); len(l.Missing) != 1 || l.Missing[0] != "series" {
			t.Fatalf("missing %v", l.Missing)
		}
		v.metrics(`,"find":"checkout"`)
		v.values("instance", "") // whose examples need the numbers, too
	}
	v.wantReads("twenty rounds", "counts", 1)
	status.Store(0)
	v.later(promPartialAge)
	if l := v.metrics(""); len(l.Missing) != 0 {
		t.Errorf("15 seconds later %v are missing", l.Missing)
	}
}

// Types and descriptions that weren't read make a list by them a part: it has no number that may be wrong, and says what is missing.
func TestListsByTypeWithoutTheTypes(t *testing.T) {
	for what, c := range map[string]struct {
		status int
		cost   time.Duration
		why    string
	}{"failing": {502, 0, "reading"}, "refused": {422, 0, "refused"}, "late": {200, time.Minute, "slow"}} {
		var well atomic.Bool
		v := visitLists(t, listgen.Small(), listgen.Options{On: func(r *listgen.Read) {
			if r.Kind == "metadata" && !well.Load() {
				r.Status, r.Cost = c.status, c.cost
			}
		}})
		for _, wait := range []string{"", `,"wait":false`} {
			for _, by := range []string{`,"types":["gauge"]`, `,"types":["unknown"]`, `,"find":"made up"`, `,"find":"made up","types":["counter"]`, `,"types":["histogram"],"limit":1`} {
				l := v.metrics(by + wait)
				v.want(what+by+wait, l, "some "+c.why+" -")
				if !slices.Equal(l.Missing, []api.ListMissing{"types"}) || l.RetryAt == nil {
					t.Errorf("%s%s%s: without %v, again at %v", what, by, wait, l.Missing, l.RetryAt)
				}
				if l.Next != nil {
					v.want("its next page", v.metrics(by+wait+`,"after":"`+*l.Next+`"`), "some "+c.why+" -")
				}
			}
			// All names are there, and what has the text in its name is there for sure.
			if l := v.metrics(wait); l.Listed != "all" || l.Total.Is != "exact" || !slices.Equal(l.Missing, []api.ListMissing{"types"}) {
				t.Errorf("%s%s: %s without %v", what, wait, state(l), l.Missing)
			}
			if l := v.metrics(`,"find":"seconds"` + wait); l.Listed != "some" || l.Total == nil || l.Total.Is != "at_least" || l.MinFind != 1 {
				t.Errorf("%s%s, by name: %s", what, wait, state(l))
			}
		}
		well.Store(true)
		v.later(time.Minute)
		if l := v.metrics(`,"types":["gauge"]`); l.Listed != "all" || l.Total.N != 2100 || len(l.Missing) != 0 {
			t.Errorf("%s, a minute later: %s", what, state(l))
		}
	}
}

// Of a part of the types those that it has are counted.
func TestListsByTypeWithAPartOfTheTypes(t *testing.T) {
	src := (&promSource{meta: `"a":[{"type":"gauge","help":"one"}]`}).add("a", "x", "1").add("b", "x", "1")
	src.warnOn.Store("/api/v1/metadata")
	v := visitProm(t, src, pulsusdb.Options{})
	v.a.q.d.BoardQueries = boardQueries()
	ask := func(more string) api.ListNamesResponse {
		rec := httptest.NewRecorder()
		v.a.prom.serveNames(rec, v.request(listNamesPath, sel("", `,"lang":"promql","what":"metrics"`+more)))
		return getJSON[api.ListNamesResponse](t, rec)
	}
	for more, want := range map[string]string{`,"types":["gauge"]`: "some reading at_least 1", `,"types":["unknown"]`: "some reading -", `,"find":"one"`: "some reading at_least 1", `,"find":"two"`: "some reading -"} {
		if l := ask(more); state(l) != want || !slices.Equal(l.Missing, []api.ListMissing{"types"}) {
			t.Errorf("%s: %s, without %v", more, state(l), l.Missing)
		}
	}
	v.later(promPartialAge)
	src.warnOn.Store("")
	for more, want := range map[string]string{`,"types":["gauge"]`: "all - exact 1", `,"types":["unknown"]`: "all - exact 1", `,"find":"two"`: "all - exact 0"} {
		if l := ask(more); state(l) != want || len(l.Missing) != 0 {
			t.Errorf("later, %s: %s, without %v", more, state(l), l.Missing)
		}
	}
}
