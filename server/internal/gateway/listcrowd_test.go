package gateway

import (
	"context"
	"encoding/json"
	"fmt"
	"math/rand/v2"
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

// What others do at the same time, what was known before, and the filters that are set: a list must be the same and say the truth.

// halves is a source in which an even pod is only on env="a", and an odd one only on env="b".
func halves() *listgen.World {
	two := func(b []byte, n int) []byte { return append(b, "ab"[n]) }
	return listgen.New(listgen.Spec{Metrics: 300, Series: 9000, Labels: []listgen.Label{{Name: "env", Values: 2, Text: two}, {Name: "pod", Values: 4000},
		{Name: "zone", Values: 30, Series: 2000, Metrics: 40}, {Name: "job", Values: 900}, {Name: "aslow", Values: 50}}})
}

// late makes every read for the values of these labels fail as one that took too long.
func late(labels ...string) listgen.Options {
	return listgen.Options{On: func(r *listgen.Read) {
		if slices.Contains(labels, r.Label) {
			r.Status, r.Cost = 503, 0
		}
	}}
}

// unhurried is a visit in which only the source makes a read late, whatever else the machine does.
func unhurried(t *testing.T, w *listgen.World, o listgen.Options) *listVisit {
	v := visitListsWith(t, w, o, pulsusdb.Options{Timeouts: pulsusdb.Timeouts{Metadata: 10 * time.Second}})
	v.a.within, v.a.wait = analysisDeadline, analysisWait
	l := &v.a.prom.lists
	l.slow, l.quick, l.brisk, l.find, l.wait = listSlow, listQuick, listQuick, listFind, listWait
	t.Cleanup(v.idle)
	return v
}

// itest:lists-filters. Examples and labels fit the filter also when nothing was read before.
func TestListsUnderAFilter(t *testing.T) {
	v := unhurried(t, halves(), listgen.Options{})
	l := v.values("pod", underA)
	v.wantValues("pod", l, "some many at_least 1001")
	if len(l.Items) < 50 {
		t.Errorf("%d examples", len(l.Items))
	}
	for _, x := range l.Items {
		if n := x.Value[len(x.Value)-1]; n%2 != 0 { // the signs 0, 2 … 8 are even numbers
			t.Errorf("%s is only on the other env", x.Value)
			break
		}
	}
	for _, places := range []int{4, 8, 16} {
		v := visitListsWith(t, listgen.Small(), listgen.Options{}, pulsusdb.Options{TenantConcurrency: places})
		one := fmt.Sprintf(`,"matchers":[{"label":"__name__","op":"=","value":%q}]`, listgen.Small().Name(4))
		v.want(fmt.Sprintf("with %d calls", places), v.labels(one), "all - exact 3")
		for _, x := range v.labels(one).Items {
			if x.Many {
				t.Errorf("%s has very many values on a metric of %d series", x.Name, listgen.Small().SeriesOf(4))
			}
		}
		if l := v.values("instance", one); l.Listed != "all" || l.Total.N != listgen.Small().SeriesOf(4) {
			t.Errorf("instance: %s", stateOf(l))
		}
	}
}

// One who leaves while something is read that everybody gets takes it from nobody.
func TestListsOfOneWhoLeaves(t *testing.T) {
	for _, kind := range []string{"counts", "metadata", "series"} {
		v := unhurried(t, listgen.Small(), listgen.Options{On: func(r *listgen.Read) {
			if r.Kind == kind {
				r.Cost = 8 * time.Second
			}
		}})
		ctx, leave := context.WithCancel(t.Context())
		gone := make(chan bool)
		go func() {
			if path, body := listNamesPath, v.body(""); kind == "metadata" {
				v.ask(ctx, path, body)
			} else {
				v.ask(ctx, path, v.labelsBody(""))
			}
			close(gone)
		}()
		eventually(t, "it is read", func() bool { return v.reads(kind) == 1 })
		leave()
		<-gone
		if kind == "metadata" {
			if l := v.metrics(""); len(l.Missing) > 0 {
				t.Errorf("%s: metrics lack %v", kind, l.Missing)
			}
			continue
		}
		if l := v.labels(""); len(l.Missing) > 0 {
			t.Errorf("%s: labels lack %v", kind, l.Missing)
		}
		if l := v.values("instance", ""); len(l.Items) == 0 || len(l.Missing) > 0 {
			t.Errorf("%s: %d examples, without %v", kind, len(l.Items), l.Missing)
		}
	}
}

// What is known already isn't missing because a read for it failed a moment ago.
func TestListsKnownThoughAReadFailed(t *testing.T) {
	var down atomic.Bool
	v := unhurried(t, listgen.Small(), listgen.Options{On: func(r *listgen.Read) { r.Lost = r.Kind == "counts" && down.Load() }})
	down.Store(true)
	if l := v.labels(""); !slices.Equal(l.Missing, []api.ListMissing{"series"}) {
		t.Errorf("%v", l.Missing)
	}
	v.src.Load().Reset()
	v.labels("")
	v.wantReads("a moment later", "counts", 0)
	down.Store(false)
	v.later(promPartialAge)
	if l := v.labels(""); len(l.Missing) > 0 {
		t.Errorf("after 15 seconds: %v", l.Missing)
	}
	// An older sample does, and is read anew meanwhile.
	down.Store(true)
	v.later(6 * time.Minute)
	if l := v.values("instance", ""); len(l.Items) < 100 || len(l.Missing) > 0 {
		t.Errorf("six minutes later: %d examples, without %v", len(l.Items), l.Missing)
	}
	v.idle()
	if l := v.labels(""); len(l.Missing) > 0 {
		t.Errorf("after the renewal failed: %v", l.Missing)
	}
}

// itest:lists-numbers-slow: a slow label takes the numbers of no other.
func TestListsNumbersBesideASlowLabel(t *testing.T) {
	var slow sync.Map
	v := unhurried(t, halves(), listgen.Options{On: func(r *listgen.Read) {
		if _, ok := slow.Load(r.Label); ok {
			r.Status, r.Cost = 503, 0
		}
	}})
	slow.Store("aslow", true)
	counted := func(l api.ListNamesResponse) (out string) {
		return names(l.Items, func(x api.ListName) string {
			if x.Values == nil {
				return "-"
			}
			return x.Name
		})
	}
	all := `,"only":["aslow","env","job","pod","zone"]`
	v.labels("")
	v.labels(all)
	if l := v.labels(`,"only":["zone"]`); counted(l) != "zone" || l.Listed != "all" {
		t.Errorf("zone alone: %s, %s", counted(l), state(l))
	}
	l := v.labels(all)
	if counted(l) != "- env job pod zone" || l.Listed != "some" || *l.Reason != "slow" || l.RetryAt == nil {
		t.Errorf("the next time: %s, %s", counted(l), state(l))
	}
	if x := v.values("env", `,"only":["a"]`); len(x.Items) != 1 || x.Items[0].Count == nil {
		t.Errorf("the metrics of a value: %+v", x.Items)
	}
	if n := len(readsOf(v, "aslow")); n != 1 {
		t.Errorf("%d reads of the slow one", n)
	}
	// A second one that is slow gives the source a rest, and then it begins with those that weren't.
	v = unhurried(t, halves(), late("aslow", "env"))
	v.labels("")
	for range 3 {
		v.labels(all)
	}
	v.wantReads("two slow ones", "values", 2)
	v.later(time.Minute)
	if l := v.labels(all); counted(l) != "- - job pod zone" {
		t.Errorf("after the rest: %s", counted(l))
	}
}

func readsOf(v *listVisit, label string) (out []listgen.Read) {
	return slices.DeleteFunc(v.src.Load().Reads(), func(r listgen.Read) bool { return r.Label != label })
}

// itest:lists-as-of: a number says of when it is, and an old one is read anew.
func TestListsNumbersOfWhen(t *testing.T) {
	of := func(pods int) *listgen.World {
		return listgen.New(listgen.Spec{Metrics: 100, Series: 5000, Labels: []listgen.Label{{Name: "pod", Values: pods}, {Name: "env", Values: 3}}})
	}
	v := unhurried(t, of(5), listgen.Options{})
	first := v.clock.Load()
	number := func(what string, want, at int64) {
		t.Helper()
		l := v.labels(`,"only":["pod"]`)
		if len(l.Items) != 1 || l.Items[0].Values.N != want || l.AsOf != at {
			t.Errorf("%s: %+v, %d s old", what, l.Items, (v.clock.Load()-l.AsOf)/1000)
		}
	}
	ofValue := func(what, value string, want int, at int64) {
		t.Helper()
		if l := v.values("pod", fmt.Sprintf(`,"only":[%q]`, value)); len(l.Items) != want || l.Listed != "all" || l.AsOf != at {
			t.Errorf("%s: %s, %d items, %d s old", what, stateOf(l), len(l.Items), (v.clock.Load()-l.AsOf)/1000)
		}
	}
	number("first", 5, first)
	ofValue("first", "pod-4", 1, first)
	ofValue("one that isn't there", "pod-499", 0, first)
	v.source(of(500), listgen.Options{})
	v.later(50 * time.Minute)
	number("50 minutes later", 5, first)
	ofValue("one that has come", "pod-499", 1, v.clock.Load())
	v.idle()
	number("then", 500, v.clock.Load())
	// In a list, too.
	now := v.clock.Load()
	v.later(4 * time.Minute)
	v.labels(`,"only":["env"]`)
	v.later(2 * time.Minute)
	if l := v.labels(""); l.AsOf != now+4*60_000 || l.Items[0].Values == nil || l.Items[1].Values != nil {
		t.Errorf("%d s old, %+v", (v.clock.Load()-l.AsOf)/1000, l.Items)
	}
}

// itest:lists-only: nobody gets what they didn't ask for, whatever is missing.
func TestListsOnlyWhatWasAsked(t *testing.T) {
	v := unhurried(t, listgen.Small(), listgen.Options{On: func(r *listgen.Read) {
		if r.Kind == "series" && strings.Contains(r.Match[0], listgen.Small().Name(4)) && len(r.Match) == 1 {
			r.Status, r.Cost = 503, 0
		}
	}})
	v.a.q.d.BoardQueries = boardQueries(core.BoardQuery{Text: `up{instance="of_a"}`, Uses: 1})
	v.labels("")
	v.values("env", "")
	for _, wait := range []string{`,"wait":false`, "", ""} { // not read, late, in a pause
		more := fmt.Sprintf(`,"metric":%q,"only":["nope"]`, listgen.Small().Name(4)) + wait
		if l := v.labels(more); len(l.Items) != 0 || l.Listed != "some" {
			t.Errorf("%s: %d labels, %s", more, len(l.Items), state(l))
		}
		for _, label := range []string{"env", "instance"} {
			if l := v.values(label, more); len(l.Items) != 0 || l.Listed != "some" {
				t.Errorf("%s: %d values of %s, %s", more, len(l.Items), label, stateOf(l))
			}
		}
	}
}

// itest:lists-crowd: several people at once, of whom some leave and some ask for what is too slow. Each gets what they would get alone.
func TestListsOfACrowd(t *testing.T) {
	w := halves()
	asks := []string{"labels ", "labels " + underA, `labels ,"find":"o"`, `labels ,"only":["env","zone"]`, "labels " + underA + `,"only":["job","pod"]`,
		`labels ,"metric":"` + w.Name(4) + `"`, `labels ,"metric":"` + w.Name(4) + `","only":["pod"]`}
	for _, label := range []string{"env", "pod", "job"} {
		for _, more := range []string{"", underA, `,"find":"-1"`, `,"find":"-001"` + underA, `,"find":"-00"`, `,"metric":"` + w.Name(4) + `"`} {
			asks = append(asks, label+" "+more)
		}
	}
	asks = append(asks, `pod ,"only":["pod-0001","pod-9999"]`, `pod ,"only":["pod-0001"]`+underA)
	slow := []string{"aslow ", `labels ,"only":["aslow"]`, `aslow ,"find":"-00"`}
	answer := func(ctx context.Context, v *listVisit, ask string) string {
		what, more, _ := strings.Cut(ask, " ")
		if what != "labels" {
			got := v.typed(ctx, what, more)
			got.l.AsOf, got.l.Next, got.l.Window, got.l.MinFind = 0, nil, nil, 0 // one letter is enough where somebody pressed the label
			for i := range got.l.Items {
				if !strings.Contains(more, `"only"`) && !strings.Contains(more, `"metric"`) {
					got.l.Items[i].Count = nil
				}
			}
			return canon(t, got.code, got.l)
		}
		rec := v.ask(ctx, listNamesPath, v.labelsBody(more))
		if rec.Code != 200 || rec.Body.Len() == 0 {
			return fmt.Sprint(rec.Code)
		}
		l := getJSON[api.ListNamesResponse](t, rec)
		l.AsOf, l.Next, l.Window = 0, nil, nil
		for i := range l.Items { // numbers that somebody else asked for may stand there too
			if !strings.Contains(more, `"only"`) && !strings.Contains(more, `"metric"`) {
				l.Items[i].Values, l.Items[i].Many = nil, false
			}
		}
		return canon(t, rec.Code, l)
	}
	alone := map[string]string{}
	for _, ask := range asks {
		alone[ask] = answer(t.Context(), unhurried(t, w, late("aslow")), ask)
	}
	for seed := range uint64(6) {
		v := unhurried(t, w, late("aslow"))
		r := rand.New(rand.NewPCG(seed, 1)) //nolint:gosec // a test that can be repeated
		for round := range 3 {
			var wg sync.WaitGroup
			for range 24 {
				ask, stays := asks[r.IntN(len(asks))], time.Duration(r.IntN(60))*time.Millisecond
				switch r.IntN(4) {
				case 0: // leaves
					wg.Go(func() {
						ctx, cancel := context.WithTimeout(t.Context(), stays)
						defer cancel()
						answer(ctx, v, ask)
					})
				case 1:
					ask = slow[r.IntN(len(slow))]
					wg.Go(func() { answer(t.Context(), v, ask) })
				default:
					wg.Go(func() {
						time.Sleep(stays / 2)
						if got := answer(t.Context(), v, ask); got != alone[ask] {
							t.Errorf("seed %d, round %d, %s:\n%.400s\nalone:\n%.400s", seed, round, ask, got, alone[ask])
						}
					})
				}
			}
			wg.Wait()
			v.later(6 * time.Minute)
		}
		v.idle()
	}
}

func canon(t *testing.T, code int, v any) string {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Error(err)
	}
	return fmt.Sprint(code, " ", string(b))
}

// A value that is too long to be listed is one that isn't there to see.
func TestListsOfAMetricWithALongValue(t *testing.T) {
	w := listgen.New(listgen.Spec{Metrics: 10, Series: 300, Labels: []listgen.Label{{Name: "sql", Values: 3, Text: func(b []byte, n int) []byte {
		return append(b, strings.Repeat("abc"[n:n+1], 100+100*n)...)
	}}}})
	v := unhurried(t, w, listgen.Options{})
	metric := fmt.Sprintf(`,"metric":%q`, w.Name(4))
	v.wantValues("values", v.values("sql", metric), "some - at_least 2")
	v.wantValues("others", v.values("sql", metric+`,"find":"aaa"`), "all - exact 1")
}

// A letter or two are too few only where there are known to be too many values.
func TestListsShortText(t *testing.T) {
	status := atomic.Int64{}
	v := unhurried(t, halves(), listgen.Options{On: func(r *listgen.Read) {
		if s := int(status.Load()); s != 0 && r.Kind == "values" {
			r.Status, r.Cost = s, 0
		}
	}})
	v.wantValues("all labels, nothing known", v.values("", `,"find":"a","wait":false`), "some reading at_least 0")
	wantError(t, "very many", v.ask(t.Context(), listValuesPath, v.valuesBody("pod", `,"find":"00"`)), 400, "invalid", "/find", "lists.find_short")
	status.Store(503)
	l := v.values("zone", `,"find":"-0"`)
	if !strings.HasPrefix(stateOf(l), "some slow at_least") || l.RetryAt == nil || len(l.Items) != 10 {
		t.Errorf("late: %s, %d items", stateOf(l), len(l.Items))
	}
	status.Store(429)
	if got := v.typed(t.Context(), "env", `,"find":"a"`); got.code != 429 {
		t.Errorf("busy: %d", got.code)
	}
}

// Where there is one long place, it is for people: nothing goes on by itself.
func TestListsNothingGoesOnInTheOnlyLongPlace(t *testing.T) {
	v := visitListsWith(t, listgen.Large(), listgen.Options{}, pulsusdb.Options{TenantConcurrency: 8})
	v.metrics("")
	if n := v.calls.now.Load(); n != 0 {
		t.Errorf("%d reads go on", n)
	}
	v.wantValues("a search", v.values("user", `,"find":"zuzuzu"`), "all - exact 1")
}

// That a label has very many values is looked at again when somebody asks for that, once a minute.
func TestListsTryingAgainManyValues(t *testing.T) {
	of := func(pods int) *listgen.World {
		return listgen.New(listgen.Spec{Metrics: 100, Series: 5000, Labels: []listgen.Label{{Name: "pod", Values: pods}}})
	}
	v := unhurried(t, of(1100), listgen.Options{})
	v.wantValues("first", v.values("pod", ""), "some many at_least 1001")
	v.later(50 * time.Minute)
	v.source(of(1200), listgen.Options{})
	v.values("pod", `,"retry":true`)
	v.values("pod", `,"retry":true`)
	v.wantReads("tried twice in a minute", "values", 1)
	v.later(time.Hour)
	v.source(of(40), listgen.Options{})
	if l := v.values("pod", ""); *l.Reason != "many" {
		t.Errorf("without trying: %s", stateOf(l))
	}
	v.wantValues("tried", v.values("pod", `,"retry":true`), "all - exact 40")
	v.later(2 * time.Hour)
	v.wantValues("later", v.values("pod", ""), "all - exact 40")
}

// A value of a board that a search hasn't found is gone.
func TestListsSearchedValueOfABoard(t *testing.T) {
	v := unhurried(t, halves(), listgen.Options{})
	v.a.q.d.BoardQueries = boardQueries(core.BoardQuery{Text: `up{pod=~"gonegone|pod-0001"}`, Uses: 2})
	first := func() string { return v.values("pod", "").Items[0].Value }
	if got := first(); got != "gonegone" {
		t.Error(got)
	}
	v.wantValues("searched", v.values("pod", `,"find":"gonegone"`), "all - exact 0")
	if got := first(); got != "pod-0001" {
		t.Error(got)
	}
}

// A label that isn't among those that are known is found by its whole name.
func TestListsWholeNameOfALabel(t *testing.T) {
	v := unhurried(t, halves(), listgen.Options{On: func(r *listgen.Read) {
		if r.Kind == "labels" || r.Kind == "counts" {
			r.Status, r.Cost = 503, 0
		}
	}})
	v.a.q.d.BoardQueries = boardQueries(core.BoardQuery{Text: `up{zone="x",zonk="y"}`, Uses: 2})
	l := v.labels(`,"find":"zone"`)
	if len(l.Items) != 1 || l.Items[0].Name != "zone" || !l.Items[0].Checked || l.Items[0].Uses != 2 || l.Listed != "some" || l.Items[0].Values.N != 30 {
		t.Errorf("%s %+v", state(l), l.Items)
	}
	if l := v.labels(`,"find":"zonk"`); len(l.Items) != 0 || l.Listed != "some" {
		t.Errorf("%s %+v", state(l), l.Items)
	}
}

// itest:lists-typing, in all labels: six texts one after another cost little more than one, and only the newest waits.
func TestListsTypingInAllLabels(t *testing.T) {
	w := listgen.Small()
	v := unhurried(t, w, listgen.Options{})
	v.labels("")
	v.src.Load().Reset()
	next := ""
	for _, text := range []string{"audit-", "audit-1", "audit-10", "audit-101", "audit-1012", "audit-10123"} {
		l := v.values("", fmt.Sprintf(`,"find":%q,"page":"one"`, text))
		if l.Listed != "some" || l.Next == nil {
			t.Errorf("%s: %s", text, stateOf(l))
		} else {
			next = *l.Next
		}
	}
	if n := v.reads(""); n > 2*stepReads {
		t.Errorf("%d reads for six texts", n)
	}
	n := v.reads("")
	v.values("", fmt.Sprintf(`,"find":"audit-10123","page":"one","after":%q`, next))
	if n = v.reads("") - n; n < stepReads-2 || n > stepReads {
		t.Errorf("%d reads in the next step", n)
	}

	v = unhurried(t, w, listgen.Options{On: func(r *listgen.Read) { r.Cost = time.Second }})
	v.labels("")
	v.src.Load().Reset()
	var wg sync.WaitGroup
	var got [3]typed
	for i := range got {
		wg.Go(func() { got[i] = v.typed(t.Context(), "", fmt.Sprintf(`,"find":"zu%d","page":"one"`, i)) })
		eventually(t, "it is asked", func() bool { return v.reads("values") > 0 })
		time.Sleep(20 * time.Millisecond)
	}
	wg.Wait()
	if got[0].code != 200 || got[1].reason != "superseded" || got[2].code != 200 {
		t.Errorf("%d, %d %s, %d", got[0].code, got[1].code, got[1].reason, got[2].code)
	}
	if n := v.reads("values"); n > 2*stepReads {
		t.Errorf("%d reads", n)
	}
}

// The same newest text twice, as from a card that asks again: both are answered.
func TestListsSameTextTwice(t *testing.T) {
	v := unhurried(t, listgen.Large(), listgen.Options{})
	var wg sync.WaitGroup
	for i, text := range []string{"bab", "bac", "bac"} {
		wg.Go(func() {
			if got := v.typed(t.Context(), "user", fmt.Sprintf(`,"find":%q,"page":"one"`, text)); got.l.Listed != "all" {
				t.Errorf("%d: %+v", i, got)
			}
		})
		if i == 0 {
			eventually(t, "the first is read", func() bool { return v.finds("user") == 1 })
		}
	}
	wg.Wait()
}

// At a source of a million metrics the first sample has three, taken for large; when they turn out small there is a second one.
func TestListsSecondSample(t *testing.T) {
	var most atomic.Int64
	v := unhurried(t, listgen.Large(), listgen.Options{On: func(r *listgen.Read) {
		switch r.Kind {
		case "labels":
			r.Status = 503
		case "series":
			most.Store(max(most.Load(), r.Cost.Milliseconds()))
		}
		r.Cost = 0
	}})
	v.metrics("")
	v.src.Load().Reset()
	l := v.labels(`,"limit":200`)
	if l.Basis.Of != "sample" || *l.Basis.LookedAt < 150 || len(l.Items) < 30 {
		t.Errorf("%+v, %d labels", l.Basis, len(l.Items))
	}
	v.wantReads("the samples", "series", 2)
	if most := most.Load(); most > 1000 {
		t.Errorf("%d ms for a sample", most)
	}
}

// The page asks for metrics and labels at once, and the names take half a minute: as soon as they are there the sample is renewed, and
// nobody has to ask for that or to wait for it.
func TestListsSampleOnceTheNamesAreThere(t *testing.T) {
	sampled := make(chan struct{})
	v := unhurried(t, listgen.Large(), listgen.Options{On: func(r *listgen.Read) {
		switch r.Kind {
		case "labels":
			r.Status = 503
		case "names":
			<-sampled
		}
	}})
	v.a.prom.lists.longest = listLongest
	var wg sync.WaitGroup
	wg.Go(func() { v.metrics("") })
	few := v.labels(`,"limit":200`)
	close(sampled)
	wg.Wait()
	if few.Basis.Of != "sample" || *few.Basis.LookedAt > 10 {
		t.Fatalf("without the names: %+v", few.Basis)
	}
	eventually(t, "the names are there", func() bool { return v.metrics(`,"wait":false`).Reason == nil })
	eventually(t, "a sample of more metrics", func() bool {
		l := v.labels(`,"limit":200,"wait":false`)
		return l.Basis.Of == "sample" && *l.Basis.LookedAt >= 150 && len(l.Items) > 10*len(few.Items)
	})
	v.idle()
	v.wantReads("the sample, and two of the new one", "series", 3)
}

// With a single place the sample is read before the names. When both are late there is still an answer.
func TestListsAllLateInOnePlace(t *testing.T) {
	v := visitListsWith(t, halves(), listgen.Options{On: func(r *listgen.Read) { r.Cost = time.Minute }}, pulsusdb.Options{TenantConcurrency: 4, Timeouts: pulsusdb.Timeouts{Metadata: time.Minute}})
	if l := v.labels(""); !strings.HasPrefix(state(l), "some slow") || l.RetryAt == nil || !slices.Equal(l.Missing, []api.ListMissing{"series"}) {
		t.Errorf("%s, without %v", state(l), l.Missing)
	}
}
