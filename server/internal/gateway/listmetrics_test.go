package gateway

import (
	"context"
	"fmt"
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
	t.Run("gone", func(t *testing.T) {
		v := visitLists(t, w, listgen.Options{})
		l := v.metrics("")
		v.later(2 * time.Hour)
		rec := v.ask(t.Context(), listNamesPath, v.body(fmt.Sprintf(`,"after":%q`, *l.Next)))
		wantError(t, "a list that isn't kept any more", rec, 400, "invalid", "/after", "lists.gone")
	})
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
		if e := v.a.q.failure(t.Context(), q.learn(t.Context(), k, pulsusdb.NewError(kind))); e.status != want {
			t.Errorf("%d, not %d", e.status, want)
		}
		first := q.pause(k).(*paused).until
		_ = q.learn(t.Context(), k, q.pause(k)) // a read that found the pause says nothing new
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
		if itemNames(l) != base || l.Listed != "all" || l.Items[0].Parts == nil || strings.Join(*l.Items[0].Parts, " ") != parts || *l.Items[0].Type != "histogram" {
			t.Errorf("%s: %s %+v", find, state(l), l.Items)
		}
	}
	for _, x := range v.metrics(`,"find":"bucket","limit":200`).Items {
		if x.Checked && (x.Parts == nil || len(*x.Parts) != 3) {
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
