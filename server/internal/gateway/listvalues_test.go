package gateway

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	promplan "github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/prom"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusfake/listgen"
)

func (v *listVisit) labelsBody(more string) string {
	return strings.Replace(v.body(more), `"what":"metrics"`, `"what":"labels"`, 1)
}

// valuesBody asks for the values of a label, or in all labels for "".
func (v *listVisit) valuesBody(label, more string) string {
	of := ""
	if label != "" {
		of = fmt.Sprintf(`,"of":{"name":%q}`, label)
	}
	return strings.Replace(v.body(more), `,"what":"metrics"`, of, 1)
}

func (v *listVisit) labels(more string) api.ListNamesResponse {
	v.t.Helper()
	return getJSON[api.ListNamesResponse](v.t, v.ask(context.Background(), listNamesPath, v.labelsBody(more)))
}

func (v *listVisit) values(label, more string) api.ListValuesResponse {
	v.t.Helper()
	rec := v.ask(context.Background(), listValuesPath, v.valuesBody(label, more))
	if rec.Body.Len() > listBytes+4096 {
		v.t.Errorf("%d bytes", rec.Body.Len())
	}
	return getJSON[api.ListValuesResponse](v.t, rec)
}

func stateOf(l api.ListValuesResponse) string {
	return state(api.ListNamesResponse{Listed: l.Listed, Reason: l.Reason, Total: l.Total})
}

func (v *listVisit) wantValues(what string, l api.ListValuesResponse, want string) {
	v.t.Helper()
	if got := stateOf(l); got != want {
		v.t.Errorf("%s: %s, not %s", what, got, want)
	}
}

func listedValues(l api.ListValuesResponse) string {
	return names(l.Items, func(x api.ListValue) string { return x.Value })
}

// finds are the reads by a pattern of values of a label.
func (v *listVisit) finds(label string) (n int) {
	for _, r := range v.src.Load().Reads() {
		if r.Kind == "values" && r.Found && r.Label == label {
			n++
		}
	}
	return n
}

// itest:lists-press: one read of 1,001 for a label; none for one that is known to have more; what is there when it is late.
func TestListsPress(t *testing.T) {
	v := visitLists(t, listgen.Large(), listgen.Options{})
	v.a.q.d.BoardQueries = boardQueries(core.BoardQuery{Text: `up{env="c",pod="of_another",user=~"zuzuzu|$x"}`, Uses: 2})
	l := v.values("env", "")
	v.wantValues("env", l, "all - exact 3")
	if listedValues(l) != "c a b" || l.Items[0].Uses != 2 || !l.Items[1].Checked || l.MinFind != 1 || l.Basis.Of != "source" {
		t.Errorf("%+v", l)
	}
	if r := v.src.Load().Reads(); len(r) != 1 || r[0].Limit != 1001 {
		t.Errorf("%+v", r)
	}
	v.values("env", "")
	v.wantReads("again", "values", 1)

	l = v.values("user", "")
	v.wantValues("user", l, "some many at_least 1001")
	if l.MinFind != 3 || l.Basis.Of != "sample" || l.RetryAt != nil || len(l.Items) == 0 || l.Items[0].Value != "zuzuzu" || l.Items[0].Checked {
		t.Errorf("%+v", l)
	}
	if m := v.labels(`,"only":["user"],"wait":false`); len(m.Items) != 1 || !m.Items[0].Many || m.Items[0].Values == nil || m.Items[0].Values.N != 1001 {
		t.Errorf("marked %+v", m.Items)
	}
	v.src.Load().Reset()
	v.later(time.Hour)
	l = v.values("user", "")
	if l.Listed != "some" || l.Reason == nil || *l.Reason != "many" || l.Total != nil && l.Total.N > 1000 { // there may be fewer in this hour
		t.Errorf("an hour later %s", stateOf(l))
	}
	v.wantReads("an hour later", "values", 0)
	month := v.clock.Load() - 30*dayMs
	v.values("user", fmt.Sprintf(`,"from":%d,"to":%d`, month-dayMs, month))
	v.wantReads("a day last month", "values", 1)

	began := time.Now()
	l = v.values("pod", "")
	if !strings.HasPrefix(stateOf(l), "some slow at_least ") || l.RetryAt == nil || time.Since(began) > 2*listSlow/faster {
		t.Errorf("pod: %s after %v", stateOf(l), time.Since(began))
	}
	if len(l.Items) < 10 || l.Items[0].Value != "of_another" || l.Items[0].Checked || !l.Items[1].Checked || !strings.HasPrefix(l.Items[1].Value, "pod-") {
		t.Errorf("%+v", l.Items[:min(2, len(l.Items))])
	}
}

// Examples fit the filter that is set.
func TestListsExamplesFit(t *testing.T) {
	v := visitLists(t, listgen.Small(), listgen.Options{})
	l := v.values("instance", underA)
	v.wantValues("instance", l, "some many at_least 1001")
	if len(l.Items) == 0 || *l.Basis.LookedAt != 150 {
		t.Fatalf("%+v", l)
	}
	for _, x := range l.Items[:min(5, len(l.Items))] {
		if c := v.values("instance", underA+fmt.Sprintf(`,"only":[%q]`, x.Value)); len(c.Items) != 1 || c.Items[0].Count == nil || c.Items[0].Count.N == 0 || *c.Counted != "metrics" {
			t.Errorf("%s isn't there: %+v", x.Value, c)
		}
	}
}

// itest:lists-find: a value anywhere in a million; in ten million it is late, and then nothing is said to be absent.
func TestListsFind(t *testing.T) {
	v := visitLists(t, listgen.Large(), listgen.Options{})
	l := v.values("user", `,"find":"ZUZUZU"`)
	v.wantValues("the last by name", l, "all - exact 1")
	if listedValues(l) != "zuzuzu" || v.finds("user") != 1 {
		t.Errorf("%s by %d reads", listedValues(l), v.finds("user"))
	}
	joh := v.values("user", `,"find":"joh","limit":200`)
	if joh.Listed != "all" || len(joh.Items) != 200 || !strings.HasPrefix(joh.Items[199].Value, "joh") || joh.Next == nil {
		t.Errorf("%s", stateOf(joh))
	}
	v.src.Load().Reset()
	part := v.values("user", `,"find":"joha"`)
	if part.Listed != "all" || part.Total.N == 0 || part.Total.N >= joh.Total.N || !strings.HasPrefix(part.Items[0].Value, "joha") {
		t.Errorf("in a whole answer to a part of it: %s", stateOf(part))
	}
	v.wantValues("nobody", v.values("user", `,"find":"johq"`), "all - exact 0")
	v.wantReads("in a whole answer", "values", 0)

	wantError(t, "two letters", v.ask(t.Context(), listValuesPath, v.valuesBody("user", `,"find":"jo"`)), 400, "invalid", "/find", "lists.find_short")
	began := time.Now()
	l = v.values("pod", `,"find":"pod-9999999"`)
	if took := time.Since(began); !strings.HasPrefix(stateOf(l), "some slow") || l.RetryAt == nil || took < listFind/faster || took > 2*listFind/faster {
		t.Errorf("%s after %v", stateOf(l), took)
	}
	v.values("pod", `,"find":"pod-9999999"`)
	if n := v.finds("pod"); n != 1 {
		t.Errorf("%d reads for the same text", n)
	}
	v.values("pod", `,"find":"pod-9999998"`)
	if n := v.finds("pod"); n != 2 {
		t.Errorf("%d reads for two texts", n)
	}
}

// Of over 1,000 that are found those that begin with the text are asked for by themselves, and come first.
func TestListsFindMany(t *testing.T) {
	v := visitLists(t, listgen.Small(), listgen.Options{})
	l := v.values("instance", `,"find":"instance-"`)
	if l.Listed != "some" || l.Reason == nil || *l.Reason != "many" || l.Total.Is != "at_least" || l.Total.N < 1000 || l.Total.N > 3000 || v.finds("instance") != 2 {
		t.Errorf("%s by %d reads", stateOf(l), v.finds("instance"))
	}
	v.wantValues("a thousand", v.values("instance", `,"find":"ance-1"`), "all - exact 1000")
}

// itest:lists-labels: all of them at a small source; those of the sample, or of boards alone, where the source can't say.
func TestListsLabels(t *testing.T) {
	v := visitLists(t, listgen.Small(), listgen.Options{})
	v.a.q.d.BoardQueries = boardQueries(core.BoardQuery{Text: `sum by (env) (up{gone="x"})`, Uses: 3})
	l := v.labels(`,"limit":200`)
	v.want("small", l, "all - exact 557")
	if l.Items[0].Name != "env" || l.Items[0].Uses != 3 || slices.ContainsFunc(l.Items, func(x api.ListName) bool { return !x.Checked || x.Name == "gone" }) {
		t.Errorf("%+v", l.Items[0])
	}
	if i := slices.IndexFunc(l.Items, func(x api.ListName) bool { return x.Name == "instance" }); i < 0 || !l.Items[i].Many || l.Items[i].Values != nil {
		t.Errorf("instance at %d isn't marked, or has a number", i)
	}
	if n := v.reads(""); n > 3 { // the labels, the numbers of series, the sample
		t.Errorf("%d reads", n)
	}
	v.src.Load().Reset()
	if found := v.labels(`,"find":"audit"`); found.Listed != "all" || found.Total.N == 0 || found.Total.N > 40 {
		t.Errorf("%s", state(found))
	}
	v.wantReads("found in the list", "", 0)

	for name, c := range map[string]struct {
		w       *listgen.World
		nothing bool
	}{"large": {listgen.Large(), false}, "skewed": {listgen.Skewed(), false}, "nothing known": {listgen.Skewed(), true}} {
		v := patient(t, c.w, listgen.Options{On: func(r *listgen.Read) {
			if c.nothing && r.Kind == "counts" {
				r.Status = 503
			}
		}}, 0)
		v.a.q.d.BoardQueries = boardQueries(core.BoardQuery{Text: `up{of_a_board="x"}`, Uses: 3})
		l := v.labels("")
		if !strings.HasPrefix(state(l), "some slow at_least") || (l.Basis.Of == "sample") == c.nothing || l.Items[0].Name != "of_a_board" || l.Items[0].Checked {
			t.Errorf("%s: %s %+v", name, state(l), l.Items)
		}
		pod := slices.ContainsFunc(l.Items, func(x api.ListName) bool { return x.Name == "pod" && x.Checked && x.Many })
		if pod == c.nothing || !c.nothing && *l.Basis.LookedAt < 1 || c.nothing && len(l.Items) != 1 {
			t.Errorf("%s: pod %v, looked at %v", name, pod, l.Basis.LookedAt)
		}
		v.wantReads(name, "labels", 1)
	}
}

// itest:lists-numbers: one after the other, and no more once one was slow.
func TestListsNumbers(t *testing.T) {
	w := listgen.Small()
	v := visitLists(t, w, listgen.Options{})
	v.a.prom.lists.brisk = listBrisk // whatever else the machine does
	var ask []string
	for _, x := range v.labels("").Items[:12] {
		ask = append(ask, x.Name)
	}
	v.src.Load().Reset()
	v.calls.most.Store(0)
	only := `,"only":["` + strings.Join(ask, `","`) + `"]`
	l := v.labels(only)
	if l.Listed != "all" || len(l.Items) != 12 || v.reads("values") != 12 || v.calls.most.Load() != 1 {
		t.Errorf("%s, %d by %d reads, %d at once", state(l), len(l.Items), v.reads("values"), v.calls.most.Load())
	}
	for _, x := range l.Items {
		want := api.ListCount{N: int64(w.Label(x.Name).Values), Is: api.ListCountIsExact}
		if want.N > 1000 {
			want = api.ListCount{N: 1001, Is: api.ListCountIsAtLeast}
		}
		if x.Values == nil || *x.Values != want || x.Many != (want.N > 1000) {
			t.Errorf("%s: %+v, not %+v", x.Name, x, want)
		}
	}
	v.labels(only)
	v.values(ask[0], "")
	v.wantReads("a label whose number was read", "values", 12)
	if got := v.labels(`,"only":["nothing"]`); got.Listed != "all" || len(got.Items) != 0 {
		t.Errorf("%+v", got)
	}

	v = visitLists(t, listgen.Large(), listgen.Options{})
	for range 3 {
		if l = v.labels(`,"only":["env","user","pod"]`); l.Listed != "some" || *l.Reason != "slow" {
			t.Errorf("%s", state(l))
		}
	}
	v.wantReads("a slow source, after two", "values", 2)
	// That it was too slow for a number doesn't keep anybody from pressing it.
	v.wantValues("env", v.values("env", ""), "all - exact 3")
}

// The numbers of metrics that have a value, and a value that isn't there.
func TestListsOnlyValues(t *testing.T) {
	v := visitLists(t, listgen.Large(), listgen.Options{})
	v.a.q.d.BoardQueries = boardQueries(core.BoardQuery{Text: `up{user="gone"}`, Uses: 2})
	l := v.values("user", `,"only":["zuzuzu","gone"]`)
	if l.Listed != "all" || listedValues(l) != "zuzuzu" || l.Items[0].Count.Is != "exact" || l.Items[0].Count.N == 0 || *l.Counted != "metrics" {
		t.Errorf("%+v", l)
	}
	if l := v.values("user", ""); slices.ContainsFunc(l.Items, func(x api.ListValue) bool { return x.Value == "gone" }) {
		t.Error("a value that the source hasn't got is still offered")
	}
}

// itest:lists-boards-unchecked: values of boards that a tenant lacks are marked, or not there.
func TestListsValuesOfBoards(t *testing.T) {
	v := visitLists(t, listgen.Small(), listgen.Options{})
	v.a.q.d.BoardQueries = boardQueries(core.BoardQuery{Text: `up{env="of_a",instance="of_a"}`, Uses: 9})
	v.wantValues("whole", v.values("env", ""), "all - exact 3")
	l := v.values("instance", "")
	if l.Items[0].Value != "of_a" || l.Items[0].Checked || l.Items[0].Count != nil || l.Total.N != 1001 {
		t.Errorf("%+v", l.Items[0])
	}
	v.a.q.d.Authz = noBoards{}
	if l := v.values("instance", ""); slices.ContainsFunc(l.Items, func(x api.ListValue) bool { return x.Value == "of_a" || x.Uses > 0 }) {
		t.Error("without the right to read boards")
	}
}

// itest:lists-names-first: who asks for metrics doesn't wait for a read of labels, and at ten seconds the names go on.
func TestListsNamesFirst(t *testing.T) {
	v := visitLists(t, listgen.Large(), listgen.Options{})
	var wg sync.WaitGroup
	wg.Go(func() { v.labels("") })
	eventually(t, "the labels are read", func() bool { return v.reads("labels") == 1 })
	began := time.Now()
	if l := v.metrics(underA); l.Listed != "all" || time.Since(began) > listSlow/faster {
		t.Errorf("%s after %v", state(l), time.Since(began))
	}
	wg.Go(func() { v.metrics("") })
	wg.Wait()
	eventually(t, "the names are there", func() bool { return v.metrics("").Reason == nil })
	v.wantReads("labels", "labels", 1)
	v.wantReads("names", "names", 2)
}

type typed struct {
	code   int
	reason string
	l      api.ListValuesResponse
}

func (v *listVisit) typed(ctx context.Context, label, more string) typed {
	rec := v.ask(ctx, listValuesPath, v.valuesBody(label, more))
	out := typed{code: rec.Code}
	if rec.Code == http.StatusOK && rec.Body.Len() > 0 {
		out.l = getJSON[api.ListValuesResponse](v.t, rec)
	}
	if strings.Contains(rec.Body.String(), `"superseded"`) {
		out.reason = "superseded"
	}
	return out
}

// itest:lists-typing: a page has one search at a time, and the newest text is next; pages don't end each other's, whoever asks.
func TestListsTyping(t *testing.T) {
	for _, off := range []bool{true, false} {
		v := visitLists(t, listgen.Large(), listgen.Options{})
		var wg sync.WaitGroup
		first, gone := context.WithCancel(t.Context())
		defer gone()
		var got [4]typed
		ask := func(i int, ctx context.Context, who, page, text string) {
			wg.Go(func() {
				got[i] = v.typedBy(ctx, who, fmt.Sprintf(`,"find":%q,"page":%q`, text, page))
			})
		}
		ask(0, first, "local", "one", "bab")
		eventually(t, "the first is read", func() bool { return v.finds("user") == 1 })
		gone() // the browser lets go of it
		time.Sleep(time.Second / faster)
		ask(1, t.Context(), "local", "one", "bac")
		time.Sleep(time.Second / faster)
		ask(2, t.Context(), "local", "one", "bad")
		who, page := "local", "two"
		if !off { // somebody else, whose page happens to have the same text
			who, page = "somebody else", "one"
		}
		ask(3, t.Context(), who, page, "caf")
		wg.Wait()
		if got[1].code != 429 || got[1].reason != "superseded" || got[2].l.Listed != "all" || got[3].l.Listed != "all" {
			t.Errorf("sign-in off %v: %d %s, %s, %s", off, got[1].code, got[1].reason, stateOf(got[2].l), stateOf(got[3].l))
		}
		if n := v.finds("user"); n != 3 {
			t.Errorf("%d reads for two texts of a page and one of the other", n)
		}
		if l := v.values("user", `,"find":"bab","wait":false`); l.Listed != "all" {
			t.Errorf("what was begun isn't kept: %s", stateOf(l))
		}
	}
	// Programs without a page replace nothing.
	v := visitLists(t, listgen.Large(), listgen.Options{})
	var wg sync.WaitGroup
	for _, text := range []string{"bab", "bac", "bad"} {
		wg.Go(func() {
			if got := v.typed(t.Context(), "user", fmt.Sprintf(`,"find":%q`, text)); got.l.Listed != "all" {
				t.Errorf("%s: %+v", text, got)
			}
		})
	}
	wg.Wait()
	if n := v.calls.most.Load(); n > 2 {
		t.Errorf("%d at once", n)
	}
}

// typedBy is a search in user by somebody.
func (v *listVisit) typedBy(ctx context.Context, who, more string) typed {
	return v.typed(context.WithValue(ctx, listWho{}, who), "user", more)
}

// People who wait go before a read that would go on by itself.
func TestListsPeopleFirst(t *testing.T) {
	v := visitLists(t, listgen.Large(), listgen.Options{})
	var wg sync.WaitGroup
	wg.Go(func() { v.metrics("") })
	eventually(t, "the names are read", func() bool { return v.reads("names") == 1 })
	time.Sleep(listSlow / faster * 6 / 10)
	for _, text := range []string{"bab", "bac", "bad"} { // two are read, and one waits
		wg.Go(func() {
			if got := v.typed(t.Context(), "user", fmt.Sprintf(`,"find":%q`, text)); got.l.Listed != "all" {
				t.Errorf("%s: %+v", text, got)
			}
		})
	}
	wg.Wait()
	v.idle()
	if l := v.metrics(""); !strings.HasPrefix(state(l), "some slow") || *l.RetryAt != v.clock.Load()+60_000 {
		t.Errorf("%s", state(l))
	}
}

// itest:lists-late-label: two late texts close a label for a while, and then one is tried.
func TestListsLateLabel(t *testing.T) {
	v := visitLists(t, listgen.Large(), listgen.Options{})
	crowd := func(from int) {
		var wg sync.WaitGroup
		for who := range 10 {
			wg.Go(func() {
				for i := range 2 {
					got := v.typed(t.Context(), "pod", fmt.Sprintf(`,"find":"pod-%d","page":"p%d"`, from+who*10+i, who))
					if got.code != 429 && !strings.HasPrefix(stateOf(got.l), "some slow") {
						t.Errorf("%d %s", got.code, stateOf(got.l))
					}
				}
			})
		}
		wg.Wait()
		v.idle()
	}
	for i, pause := range []time.Duration{1, 2, 4} {
		crowd(1000 * (i + 1))
		if n := v.finds("pod"); n != 2+i {
			t.Errorf("round %d: %d reads", i, n)
		}
		l := v.values("pod", `,"find":"pod-77"`)
		if !strings.HasPrefix(stateOf(l), "some slow") || *l.RetryAt != v.clock.Load()+pause.Nanoseconds()*60_000 {
			t.Errorf("round %d: %s, again at %v", i, stateOf(l), l.RetryAt)
		}
		if i == 0 {
			v.wantValues("another label", v.values("user", `,"find":"zuzuzu"`), "all - exact 1")
		}
		v.later(pause * time.Minute)
	}
}

// itest:lists-fifty.
func TestListsFifty(t *testing.T) {
	v := visitLists(t, listgen.Large(), listgen.Options{})
	all := func(f func(i int)) {
		var wg sync.WaitGroup
		for i := range 50 {
			wg.Go(func() { f(i) })
		}
		wg.Wait()
	}
	all(func(int) { v.wantValues("env", v.values("env", ""), "all - exact 3") })
	v.wantReads("fifty people", "values", 1)
	v.calls.most.Store(0)
	rc := &core.RequestCtx{Principal: core.LocalPrincipal, Scope: core.FullTenantScope(), Tenant: core.TenantCtx{Org: pdbOrg, Binding: v.binding}}
	user := listgen.Large().Label("user")
	all(func(i int) {
		if i == 49 { // a board among them
			eventually(t, "the long places are taken", func() bool { return v.calls.now.Load() == 2 })
			if _, err := v.a.q.d.PulsusDB.SeriesCounts(t.Context(), rc); err != nil {
				t.Error(err)
			}
			return
		}
		if got := v.typed(t.Context(), "user", fmt.Sprintf(`,"find":%q,"page":"p%d"`, user.Value(i * 20_001)[:3], i)); got.code != 200 && got.code != 429 {
			t.Errorf("%+v", got)
		}
	})
	if n := v.calls.most.Load(); n != 3 {
		t.Errorf("%d reads at once, with that of the board", n)
	}
}

// A text in all labels, step by step, until the source gets slow.
func TestListsEverywhere(t *testing.T) {
	w := listgen.Small()
	v := visitLists(t, w, listgen.Options{})
	v.a.prom.lists.quick = listQuick
	v.labels("")
	labels := map[string]bool{}
	next := ""
	for step := 0; ; step++ {
		v.src.Load().Reset()
		l := v.values("", `,"find":"_audit-1","limit":200`+next)
		if n := v.reads(""); n > stepReads {
			t.Errorf("%d reads in a step", n)
		}
		for _, x := range l.Items {
			labels[*x.Label] = true
			if !strings.Contains(x.Value, "_audit-1") || w.Label(*x.Label) == nil || !x.Checked {
				t.Errorf("%+v", x)
			}
		}
		if l.Next == nil {
			if l.Listed != "all" {
				t.Errorf("the last step: %s", stateOf(l))
			}
			break
		}
		if l.Listed != "some" || l.Total != nil && l.Total.Is == "exact" || step > 100 {
			t.Fatalf("step %d: %s", step, stateOf(l))
		}
		next = fmt.Sprintf(`,"after":%q`, *l.Next)
	}
	if len(labels) < 10 {
		t.Errorf("only in %d labels", len(labels))
	}

	v = visitLists(t, listgen.Large(), listgen.Options{})
	v.labels("")
	v.src.Load().Reset()
	l := v.values("", `,"find":"zuzuzu"`)
	if l.Listed != "some" || l.Reason == nil || *l.Reason != "slow" || l.Next != nil {
		t.Errorf("%s %v", stateOf(l), l.Next)
	}
	if n := v.reads("values"); n > stepReads {
		t.Errorf("%d reads", n)
	}
}

// A text in all labels is looked for first where a person looks: in the labels that boards use, then in the widest spread, and last in those
// with very many values. Each label has its turn, also when the order changes between two steps, which the answer then doesn't hide.
func TestListsEverywhereByUse(t *testing.T) {
	two := func(b []byte, n int) []byte { return append(append(b, "api-"...), "ab"[n]) }
	spec := listgen.Spec{Metrics: 300, Series: 9000, Labels: []listgen.Label{{Name: "crowd", Values: 4000}}}
	for i := range 40 {
		spec.Labels = append(spec.Labels, listgen.Label{Name: fmt.Sprintf("l%02d", i), Values: 2, Text: two})
	}
	spec.Labels = append(spec.Labels, listgen.Label{Name: "workload", Values: 2, Text: two})
	v := unhurried(t, listgen.New(spec), listgen.Options{})
	uses := core.BoardQuery{Text: `up{workload="x",crowd="y"}`, Uses: 5}
	v.a.q.d.BoardQueries = boardQueries(uses)
	v.values("crowd", "") // now it is known to have too many
	l := v.values("", `,"find":"api","limit":200`)
	if len(l.Items) == 0 || *l.Items[0].Label != "workload" {
		t.Fatalf("%s %+v", stateOf(l), l.Items)
	}
	seen := map[string]int{}
	for step := 0; ; step++ {
		for _, x := range l.Items {
			seen[*x.Label]++
		}
		if l.Next == nil {
			break
		}
		if step > 20 {
			t.Fatal("no end")
		}
		l = v.values("", fmt.Sprintf(`,"find":"api","limit":200,"after":%q`, *l.Next))
	}
	for i := range 40 {
		if n := seen[fmt.Sprintf("l%02d", i)]; n != 2 {
			t.Errorf("l%02d: %d values", i, n)
		}
	}
	if l.Listed != "all" {
		t.Errorf("the end: %s", stateOf(l))
	}

	first := unhurried(t, listgen.New(spec), listgen.Options{})
	l = first.values("", `,"find":"api","limit":200`)
	other := unhurried(t, listgen.New(spec), listgen.Options{})
	other.a.q.d.BoardQueries = boardQueries(core.BoardQuery{Text: `up{l39="x"}`, Uses: 9})
	if l.Next == nil {
		t.Fatal("one step was enough")
	}
	for l.Next != nil {
		l = other.values("", fmt.Sprintf(`,"find":"api","limit":200,"after":%q`, *l.Next))
	}
	if l.Listed != "some" {
		t.Errorf("another order: %s", stateOf(l))
	}
}

// The labels and values of one metric are counted in its table.
func TestListsOfAMetric(t *testing.T) {
	w := listgen.Small()
	v := visitLists(t, w, listgen.Options{})
	metric := fmt.Sprintf(`,"metric":%q`, w.Name(0))
	l := v.labels(metric)
	if l.Listed != "all" || l.Total.Is != "exact" || l.Basis.Of != "source" {
		t.Errorf("%s", state(l))
	}
	i := slices.IndexFunc(l.Items, func(x api.ListName) bool { return x.Name == "instance" })
	if i < 0 || *l.Items[i].Values != (api.ListCount{N: w.SeriesOf(0), Is: "exact"}) {
		t.Fatalf("%+v", l.Items)
	}
	vs := v.values("instance", metric)
	if vs.Listed != "all" || vs.Total.N != w.SeriesOf(0) || *vs.Counted != "series" || *vs.Items[0].Count != (api.ListCount{N: 1, Is: "exact"}) {
		t.Errorf("%s %+v", stateOf(vs), vs.Items[0])
	}
	v.wantReads("of a metric", "", 1)
	// Its last day, and that is what the answer says.
	now := v.clock.Load()
	vs = v.values("instance", metric+fmt.Sprintf(`,"from":%d,"to":%d`, now-3*dayMs, now))
	if vs.Window.To-vs.Window.From != dayMs {
		t.Errorf("%+v", vs.Window)
	}
}

// itest:lists-pages, of values.
func TestListsPagesOfValues(t *testing.T) {
	w := listgen.New(listgen.Spec{Metrics: 100, Series: 5000, Labels: []listgen.Label{{Name: "pod", Values: 950}}})
	v := visitLists(t, w, listgen.Options{})
	var mu sync.Mutex
	var uses []core.BoardQuery
	v.a.q.d.BoardQueries = func(context.Context, core.OrgID) ([]core.BoardQuery, error) {
		mu.Lock()
		defer mu.Unlock()
		return uses, nil
	}
	var got []string
	next := ""
	for page := 0; ; page++ {
		l := v.values("pod", next)
		for _, x := range l.Items {
			got = append(got, x.Value)
		}
		if l.Next == nil {
			break
		}
		if page == 3 { // the order changes, and the list is read anew
			mu.Lock()
			uses = []core.BoardQuery{{Text: fmt.Sprintf(`up{pod=%q}`, got[0]), Uses: 1}, {Text: `up{pod="pod-940"}`, Uses: 7}}
			mu.Unlock()
			v.later(6 * time.Minute)
			v.values("pod", "")
			v.idle()
		}
		next = fmt.Sprintf(`,"after":%q`, *l.Next)
	}
	slices.Sort(got)
	if n := len(slices.Compact(slices.Clone(got))); n != 950 || len(got) != 950 {
		t.Errorf("%d values, %d different", len(got), n)
	}
}

// itest:lists-scope, of values.
func TestListsScopeOfValues(t *testing.T) {
	v := visitLists(t, listgen.Small(), listgen.Options{})
	ask := func(what string, want int) {
		t.Helper()
		v.src.Load().Reset()
		if l := v.values("env", `,"wait":false`); (l.Listed == "all") != (want == 0) {
			t.Errorf("%s: %s is known", what, stateOf(l))
		}
		if l := v.values("instance", `,"wait":false`); (l.Reason != nil && *l.Reason == "many") != (want == 0) {
			t.Errorf("%s: %s is known", what, stateOf(l))
		}
		v.values("env", "")
		v.values("instance", "")
		v.wantReads(what, "values", want)
	}
	ask("first", 2)
	ask("again", 0)
	v.token = listToken
	ask("a program", 2)
	v.binding.ID = listToken
	ask("another tenant", 2)
	v.binding.ScopeSeq++
	ask("another scope", 2)
}

func TestListsChecksOfValues(t *testing.T) {
	v := visitLists(t, listgen.Small(), listgen.Options{})
	for body, want := range map[string]string{
		v.valuesBody("", ""):                                                   "/of field.required",
		v.valuesBody("", `,"only":["a"]`):                                      "/of field.required",
		v.valuesBody("__name__", ""):                                           "/of/name field.range",
		v.valuesBody(strings.Repeat("x", 257), ""):                             "/of/name field.range",
		`{"lang":"promql","from":1,"to":2,"of":{}}`:                            "/of/name field.required",
		`{"lang":"promql","from":1,"to":2,"of":{"name":""}}`:                   "/of/name field.range",
		`{"lang":"promql","from":1,"to":2,"of":{"name":"x","scope":"span"}}`:   "/of/scope field.unexpected",
		`{"lang":"promql","from":1,"to":2,"of":{"name":"x","source":"label"}}`: "/of/source field.unexpected",
		`{"lang":"promql","from":3,"to":2,"of":{"name":"x"}}`:                  "/to field.range",
	} {
		at, key, _ := strings.Cut(want, " ")
		wantError(t, body[:min(len(body), 100)], v.ask(t.Context(), listValuesPath, body), 400, "invalid", at, key)
	}
	v.wantReads("nothing", "", 0)
}

// itest:lists-honest: what an answer says of itself is true, for lists over every source.
func TestListsHonest(t *testing.T) {
	for name, w := range map[string]*listgen.World{"small": listgen.Small(), "skewed": listgen.Skewed(), "large": listgen.Large()} {
		t.Run(name, func(t *testing.T) {
			t.Parallel() // they mostly wait
			v := visitLists(t, w, listgen.Options{})
			srv := httptest.NewServer(listgen.NewSource(w, listgen.Options{On: func(r *listgen.Read) { r.Cost, r.Status = 0, 200 }}))
			defer srv.Close()
			c := pulsusdb.New(pulsusdb.Options{Limits: pulsusdb.Limits{MaxValues: 2_000_000, MetaBody: 1 << 30}, Timeouts: pulsusdb.Timeouts{Metadata: time.Minute}})
			// truth is what the source has, without limits of time and number; label "" is the labels.
			truth := func(label, match string) map[string]bool {
				rc := &core.RequestCtx{Scope: core.FullTenantScope(), Tenant: core.TenantCtx{Org: pdbOrg, Binding: core.TenantBinding{OrgID: pdbOrg, ID: demoBindingID, DatasourceURL: srv.URL, Kind: "pulsusdb"}}}
				now := time.UnixMilli(v.clock.Load())
				m := pulsusdb.MatchQuery{Start: now.Add(-time.Hour), End: now, Limit: 2_000_000}
				if match != "" {
					m.Match = []string{match}
				}
				r, err := c.LabelValues(t.Context(), rc, label, m)
				if label == "" {
					r, err = c.Labels(t.Context(), rc, m)
				}
				if err != nil {
					t.Fatal(err)
				}
				out := map[string]bool{}
				for _, x := range r.Values {
					out[x] = true
				}
				delete(out, nameLabel)
				return out
			}
			check := func(what string, listed api.ListListed, total *api.ListCount, sure []string, all map[string]bool, paged bool) {
				t.Helper()
				for _, x := range sure {
					if !all[x] {
						t.Errorf("%s: %q isn't there", what, x)
					}
				}
				n := int64(len(all))
				if total != nil && (total.Is == "exact" && total.N != n || total.Is == "at_least" && total.N > n) || listed == "all" && !paged && len(sure) != len(all) {
					t.Errorf("%s: %s, %+v, %d given of %d", what, listed, total, len(sure), n)
				}
			}
			l := v.labels(`,"limit":200`)
			var sure []string
			for _, x := range l.Items {
				if x.Checked {
					sure = append(sure, x.Name)
				}
			}
			check("labels", l.Listed, l.Total, sure, truth("", ""), l.Next != nil)
			for _, label := range []string{"le", "pod", "env", "user", "instance", "batch_audit", "thread_cache"} {
				if w.Label(label) == nil || label == "pod" && name == "large" {
					continue
				}
				for _, filtered := range []bool{false, true} {
					body, match := "", ""
					if filtered {
						body, match = `,"matchers":[{"label":"le","op":"=","value":"0.5"}]`, `{le="0.5"}`
						if label == "le" {
							match = ""
						}
					}
					all := truth(label, match)
					for _, find := range []string{"", "-10", "0.5", "zuz", "audit-00"} {
						fits, ask := all, body+`,"limit":200`
						if find != "" {
							fits = map[string]bool{}
							for x := range all {
								if strings.Contains(x, find) {
									fits[x] = true
								}
							}
							ask += fmt.Sprintf(`,"find":%q`, find)
						}
						got := v.typed(t.Context(), label, ask)
						if got.code != 200 {
							t.Fatalf("%s %s: %d", label, ask, got.code)
						}
						sure = nil
						for _, x := range got.l.Items {
							if x.Checked {
								sure = append(sure, x.Value)
							}
						}
						check(label+ask, got.l.Listed, got.l.Total, sure, fits, got.l.Next != nil)
					}
				}
			}
		})
	}
}

// A sample is of small metrics, evenly; where there are few, of larger ones, and never of more series than a read may have.
func TestSampleOf(t *testing.T) {
	counts := func(n int, series int64) map[string]int64 {
		out := map[string]int64{"ALERTS": 1}
		for i := range n {
			out[fmt.Sprintf("m%05d", i)] = series
		}
		return out
	}
	with := func(m map[string]int64, name string, series int64) map[string]int64 { m[name] = series; return m }
	for name, c := range map[string]struct {
		names  []string
		counts map[string]int64
		rest   int64
		want   int
		first  string
	}{
		"small ones":                     {nil, counts(1500, 20), 0, 150, "m00000"},
		"few small ones":                 {nil, counts(100, 20), 0, 100, "m00000"},
		"of up to 500, 20,000 together":  {nil, counts(1500, 500), 0, 35, "m00000"},
		"larger ones":                    {nil, counts(1500, 9000), 0, 2, "m00000"},
		"the smallest of large ones":     {nil, with(counts(5, 50_000), "small", 30_000), 0, 1, "small"},
		"none that is small enough":      {nil, counts(1500, 50_001), 0, 0, ""},
		"uncounted, without series":      {[]string{"x"}, counts(1, 20), 0, 1, "m00000"},
		"uncounted, no larger than 9000": {[]string{"a", "b"}, counts(1, 9000), 9000, 2, "a"},
		"nothing known":                  {[]string{"a"}, nil, 0, 0, ""},
	} {
		got := sampleOf(c.names, c.counts, c.rest)
		if len(got) != c.want || c.want > 0 && got[0] != c.first {
			t.Errorf("%s: %d, %v", name, len(got), got[:min(3, len(got))])
		}
	}
}

// For which times a label that has very many values in one is taken to have them, and for which that is sure.
func TestKnownMany(t *testing.T) {
	v := visitLists(t, listgen.Small(), listgen.Options{})
	const h = 3_600_000
	none, _ := promplan.ReadMatchers(nil, nil)
	in := func(from, to int64) *listAsk {
		rc := &core.RequestCtx{Tenant: core.TenantCtx{Binding: v.binding}}
		return &listAsk{promAsk: v.a.prom.listAsking(rc, none, stretch{from * h, to * h}), window: stretch{from * h, to * h}}
	}
	in(100, 102).learnMany("x", &textList{cut: true})
	for _, c := range []struct {
		from, to     int64
		many, surely bool
	}{{100, 102, true, true}, {90, 110, true, true}, {101, 103, true, false}, {106, 108, true, false}, {107, 109, false, false}, {100, 101, false, false}, {98, 101, false, false}, {101, 102, false, false}, {10, 12, false, false}} {
		if many, surely := in(c.from, c.to).knownMany("x"); many != c.many || surely != c.surely {
			t.Errorf("%d to %d: %v, %v", c.from, c.to, many, surely)
		}
	}
	if many, _ := in(100, 102).knownMany("y"); many {
		t.Error("another label")
	}
	if v.later(6 * time.Hour); func() bool { many, _ := in(100, 102).knownMany("x"); return many }() {
		t.Error("after six hours")
	}
}

// patient is a visit that waits three seconds for a sample: to read one is our own work, which isn't faster here.
func patient(t *testing.T, w *listgen.World, o listgen.Options, places int) *listVisit {
	v := visitListsWith(t, w, o, pulsusdb.Options{TenantConcurrency: places, Timeouts: pulsusdb.Timeouts{Metadata: 3 * time.Second}})
	v.a.within, v.a.prom.lists.slow = 8*time.Second, 3*time.Second
	return v
}

// With a single place for everything a search still gets its turn, and a list of labels what is known.
func TestListsWithOnePlace(t *testing.T) {
	v := patient(t, listgen.Large(), listgen.Options{}, 4)
	l := v.labels("")
	if !strings.HasPrefix(state(l), "some slow") || len(l.Items) == 0 {
		t.Errorf("%s", state(l))
	}
	v.idle()
	v.wantValues("a search", v.values("user", `,"find":"zuzuzu"`), "all - exact 1")
	if n := v.calls.most.Load(); n != 1 {
		t.Errorf("%d reads at once", n)
	}
}

// Who doesn't wait costs no read, whatever they ask for.
func TestListsOfValuesWithoutWaiting(t *testing.T) {
	v := visitLists(t, listgen.Small(), listgen.Options{})
	for _, known := range []bool{false, true} {
		for _, more := range []string{"", `,"find":"in"`, `,"find":"instance-1"`, `,"only":["instance-0001"]`, `,"metric":"up"`} {
			if l := v.values("instance", more+`,"wait":false`); l.Listed != "some" || l.Reason == nil {
				t.Errorf("%v %s: %s", known, more, stateOf(l))
			}
		}
		v.labels(`,"only":["env"],"wait":false`)
		v.labels(`,"metric":"up","wait":false`)
		v.values("", `,"find":"abc","wait":false`)
		v.idle()
		v.wantReads("without waiting", "", 0)
		v.values("instance", "")
		v.src.Load().Reset()
	}
}

// Pages of values and of labels go on at another server, too.
func TestListsOfValuesAtAnotherServer(t *testing.T) {
	w := listgen.New(listgen.Spec{Metrics: 100, Series: 5000, Labels: []listgen.Label{{Name: "pod", Values: 950}}})
	vs := []*listVisit{visitLists(t, w, listgen.Options{}), visitLists(t, w, listgen.Options{})}
	var got []string
	after := ""
	for page := 0; page < 20; page++ {
		l := vs[page%2].values("pod", after)
		if l.Changed != nil {
			t.Errorf("page %d of the same values is called changed", page)
		}
		for _, x := range l.Items {
			got = append(got, x.Value)
		}
		if l.Next == nil {
			break
		}
		after = fmt.Sprintf(`,"after":%q`, *l.Next)
	}
	slices.Sort(got)
	if n := len(slices.Compact(slices.Clone(got))); n != 950 || len(got) != 950 {
		t.Errorf("%d values, %d different", len(got), n)
	}
	l := vs[0].values("pod", "")
	third := visitLists(t, w, listgen.Options{})
	third.a.q.d.BoardQueries = boardQueries(core.BoardQuery{Text: `up{pod="pod-500"}`, Uses: 7})
	if l = third.values("pod", fmt.Sprintf(`,"after":%q`, *l.Next)); l.Changed == nil || !*l.Changed || len(l.Items) != 100 {
		t.Errorf("another order: %v, %d items", l.Changed, len(l.Items))
	}
}
