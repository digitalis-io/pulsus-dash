package gateway

import (
	"context"
	"fmt"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	promplan "github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/prom"
)

// unit:prom-preview-query (T07-038): what is drawn of each type, by concrete names, and how many in a query.
func TestPromPreviewQuery(t *testing.T) {
	types := typesOf(map[string]pulsusdb.MetricMetadata{"c": {Type: "counter"}, "g": {Type: "gauge"}, "h": {Type: "histogram"}, "s": {Type: "summary"},
		"bare_total": {Type: "gauge"}, "level_total": {Type: "gauge", Help: "H"}})
	m, _ := promplan.ReadMatchers([]promplan.Matcher{{Label: "x", Op: "=~", Value: "a|b"}}, nil)
	for name, want := range map[string]string{
		"c":           `c sum(rate({x=~"a|b",__name__="c"}[2m]))`,
		"q_total":     `q_total sum(rate({x=~"a|b",__name__="q_total"}[2m]))`,
		"g":           `g avg({x=~"a|b",__name__="g"})`,
		"bare_total":  `bare_total sum(rate({x=~"a|b",__name__="bare_total"}[2m]))`,
		"level_total": `level_total avg({x=~"a|b",__name__="level_total"})`,
		"s":           `s avg({x=~"a|b",__name__="s"})`,
		"h":           `h_count sum(rate({x=~"a|b",__name__="h_count"}[2m]))`,
		"h_bucket":    `h_count sum(rate({x=~"a|b",__name__="h_count"}[2m]))`,
		"h_sum":       `h_sum sum(rate({x=~"a|b",__name__="h_sum"}[2m]))`,
		"q_bucket":    `q_count sum(rate({x=~"a|b",__name__="q_count"}[2m]))`,
		"unknown":     `unknown avg({x=~"a|b",__name__="unknown"})`,
		`a.b"`:        `a.b" avg({x=~"a|b",__name__="a.b\""})`,
	} {
		if read, expr := drawnOf(name, types, m, "2m"); read+" "+expr != want {
			t.Errorf("%s: %s %s, want %s", name, read, expr, want)
		}
	}
	if q := previewQuery([]drawn{{expr: "avg(a)"}, {expr: "avg(b)"}}); q != `label_replace(avg(a), "pulsus_dash_preview", "0", "", "") or label_replace(avg(b), "pulsus_dash_preview", "1", "", "")` {
		t.Error(q)
	}
	of := func(n int, series int64, size int) string {
		ds := make([]drawn, n)
		for i := range ds {
			ds[i] = drawn{series: series, expr: strings.Repeat("x", size)}
		}
		var sizes []int
		for _, b := range batches(ds) {
			sizes = append(sizes, len(b))
		}
		return fmt.Sprint(sizes)
	}
	if got := of(4, 2000, 10) + of(12, 10, 10) + of(3, 3000, 10) + of(12, 10, 30<<10) + of(0, 0, 0); got != "[2 2][12][1 1 1][2 2 2 2 2 2][]" {
		t.Error(got)
	}
	for _, c := range []struct{ span, step int64 }{{3_600_000, 60_000}, {3_900_000, 65_000}, {300_000, 5000}, {86_400_000, 1_440_000}, {7 * 86_400_000, 1_440_000}} {
		if g := gridOf(stretch{10*86_400_000 - c.span, 10 * 86_400_000}); g.step != c.step || g.to != 10*86_400_000 || (g.to-g.from)/g.step != 59 {
			t.Errorf("%d: %+v", c.span, g)
		}
	}
}

func previewsOf(out api.PromPreviewsResponse) string {
	return names(out.Previews, func(p api.PromPreview) string {
		if p.Points == nil {
			return p.Name + ":" + string(*p.Reason)
		}
		x := (*p.Points)[0]
		if x == nil || p.Reason != nil || len(*p.Points) != previewPoints {
			return fmt.Sprintf("%s:%d points", p.Name, len(*p.Points))
		}
		return fmt.Sprintf("%s:%v", p.Name, *x)
	})
}

func (v *promVisit) queries() (out []string) {
	for _, r := range v.u.requests() {
		if r.Path == rangeCall {
			out = append(out, r.Form.Get("query"))
		}
	}
	return out
}

// itest:prom-previews.
func TestPromPreviews(t *testing.T) {
	src := &promSource{meta: `"h":[{"type":"histogram"}]`, counts: map[string]int{"huge": 4000, "m9": 3000, "m8": 3001}}
	var list []string
	for i := range 10 {
		src.add(fmt.Sprint("m", i), "x", "1").add(fmt.Sprint("m", i), "x", "2")
		list = append(list, fmt.Sprintf(`"m%d"`, i))
	}
	src.add("huge").add("h_count").add("h_bucket", "le", "1")
	v := visitProm(t, src, pulsusdb.Options{})
	body := sel("", `,"names":[`+strings.Join(list[:9], ",")+`,"huge","none","h"]`)
	out := askProm[api.PromPreviewsResponse](v, previewsPath, body)
	if got := previewsOf(out); got != "m0:2 m1:2 m2:2 m3:2 m4:2 m5:2 m6:2 m7:2 m8:too_many huge:too_many none:no_data h:1" || out.Completeness.Truncated {
		t.Errorf("%s %+v", got, out.Completeness)
	}
	qs := v.queries()
	if len(qs) != 1 || strings.Contains(qs[0], "huge") || strings.Contains(qs[0], "m8") || strings.Contains(qs[0], "=~") || strings.Count(qs[0], "label_replace") != 10 {
		t.Errorf("%q", qs)
	}
	v.u.reset()
	v.later(previewAge - time.Second)
	askProm[api.PromPreviewsResponse](v, previewsPath, body)
	askProm[api.PromPreviewsResponse](v, previewsPath, sel("", `,"names":["h","m3","none"]`)) // others, of which each is there
	if n := len(v.calls()); n != 0 {
		t.Errorf("within a minute %v", v.calls())
	}
	v.later(time.Second)
	askProm[api.PromPreviewsResponse](v, previewsPath, body)
	if n := len(v.calls()); n != 1 {
		t.Errorf("after a minute %v", v.calls())
	}
	// Matchers and filters narrow them; which metric it is, is said by its name.
	if got := previewsOf(askProm[api.PromPreviewsResponse](v, previewsPath, sel(`{"label":"x","op":"=","value":"1"},{"label":"__name__","op":"=","value":"m0"}`, `,"names":["m1"]`))); got != "m1:1" {
		t.Error(got)
	}
	if got := previewsOf(askProm[api.PromPreviewsResponse](v, previewsPath, sel("", `,"names":["m1"],"filters":[{"name":"x","value":"3"}]`))); got != "m1:no_data" {
		t.Error(got)
	}
}

// A name that is refused costs its own chart alone, and is never sent.
func TestPromPreviewsOfRefusedNames(t *testing.T) {
	v := visitProm(t, (&promSource{}).add("a").add("b"), pulsusdb.Options{})
	out := askProm[api.PromPreviewsResponse](v, previewsPath, sel("", `,"names":["a","ALERTS","b"]`))
	if got := previewsOf(out); got != "a:1 ALERTS:failed b:1" {
		t.Errorf("%s", got)
	}
	if qs := v.queries(); len(qs) != 1 || strings.Contains(qs[0], "ALERTS") {
		t.Errorf("%q", qs)
	}
	v.u.reset()
	if got := previewsOf(askProm[api.PromPreviewsResponse](v, previewsPath, sel("", `,"names":["ALERTS"]`))); got != "ALERTS:failed" || len(v.calls()) != 0 {
		t.Errorf("%s %v", got, v.calls())
	}
	// A matcher narrows every chart, so there it is the request that is refused.
	if rec := v.ask(context.Background(), previewsPath, sel(`{"label":"x","op":"=","value":"ALERTS"}`, `,"names":["a"]`)); rec.Code != 400 {
		t.Errorf("%d %s", rec.Code, rec.Body)
	}
}

// A source that says nothing of a histogram's base name (or has a gauge without help and unit for its buckets): the start knows it by
// the ending of its buckets, and only by that name can it be drawn. The page asks for it so.
func TestPromPreviewsOfHistogramByItsBuckets(t *testing.T) {
	for _, meta := range []string{"", `"h_bucket":[{"type":"gauge"}],"h_count":[{"type":"gauge"}]`, `"h":[{"type":"gauge"}]`} {
		src := (&promSource{meta: meta}).add("h_count").add("h_sum").add("h_bucket", "le", "1")
		v := visitProm(t, src, pulsusdb.Options{})
		for _, m := range askProm[api.PromStartMetrics](v, startMetrics, "").Metrics {
			if m.Name == "h_bucket" && m.Type != "histogram" {
				t.Errorf("%s: %+v", meta, m)
			}
		}
		if got := previewsOf(askProm[api.PromPreviewsResponse](v, previewsPath, sel("", `,"names":["h","h_bucket"]`))); got != "h:no_data h_bucket:1" {
			t.Errorf("%s: %s", meta, got)
		}
	}
}

// Of a longer time range the last 24 hours are drawn; what is to come isn't asked for, and a gap is one.
func TestPromPreviewsTimes(t *testing.T) {
	src := (&promSource{}).add("a")
	v := visitProm(t, src, pulsusdb.Options{})
	const hour = int64(3_600_000)
	now := int64(1_767_225_600_000) + 20*60_000
	v.clock.Store(now)
	src.until = (now - 6*hour) / 1000
	out := askProm[api.PromPreviewsResponse](v, previewsPath, fmt.Sprintf(`{"names":["a"],"from":%d,"to":%d}`, now-7*24*hour, now))
	to := now + 40*60_000 // the hour's end
	if out.To != to || out.Step != 24*60_000 || out.From != to-59*out.Step {
		t.Errorf("%+v", out)
	}
	f := v.u.requests()[len(v.u.requests())-1].Form
	if want := fmt.Sprint((to-2*out.Step)/1000) + " 1440"; f.Get("end")+" "+f.Get("step") != want {
		t.Errorf("up to %s by %s, want %s", f.Get("end"), f.Get("step"), want)
	}
	ps := *out.Previews[0].Points
	if ps[0] == nil || ps[59] != nil || ps[45] != nil || len(ps) != 60 {
		t.Errorf("%v", ps)
	}
}

// A metric whose number of series isn't known is not read; a failure is an answer, and isn't repeated within a minute.
func TestPromPreviewsFailures(t *testing.T) {
	var fail atomic.Value
	fail.Store(rangeCall)
	src := (&promSource{fails: func(path, _ string) int {
		if path == fail.Load() {
			return 422
		}
		return 0
	}}).add("a")
	v := visitProm(t, src, pulsusdb.Options{})
	body := sel("", `,"names":["a"]`)
	for range 2 {
		out := askProm[api.PromPreviewsResponse](v, previewsPath, body)
		if got := previewsOf(out); got != "a:failed" || !out.Completeness.Truncated {
			t.Errorf("%s %+v", got, out)
		}
	}
	if n := len(v.queries()); n != 1 {
		t.Errorf("%d queries", n)
	}
	fail.Store("")
	v.later(previewAge)
	if got := previewsOf(askProm[api.PromPreviewsResponse](v, previewsPath, body)); got != "a:1" {
		t.Error(got)
	}
	v = visitProm(t, src, pulsusdb.Options{})
	fail.Store(countsCall)
	if rec := v.ask(context.Background(), previewsPath, body); rec.Code != 422 || len(v.queries()) != 0 || strings.Contains(rec.Body.String(), "private") {
		t.Errorf("%d %s, %v", rec.Code, rec.Body, v.queries())
	}
	fail.Store("")
	src.warnOn.Store(countsCall)
	if got := previewsOf(askProm[api.PromPreviewsResponse](v, previewsPath, sel("", `,"names":["a","unlisted"]`))); got != "a:1 unlisted:failed" {
		t.Error(got)
	}
	src.warnOn.Store("")
	// Without the types their names have to do, for a moment.
	v = visitProm(t, src, pulsusdb.Options{})
	fail.Store(metaCall)
	for range 2 {
		if got := previewsOf(askProm[api.PromPreviewsResponse](v, previewsPath, body)); got != "a:1" {
			t.Error(got)
		}
		v.later(promPartialAge)
	}
	if n := len(v.queries()); n != 2 {
		t.Errorf("%d queries", n)
	}
}

// Identical requests are one query, which ends when all have gone; then nothing is kept of it.
func TestPromPreviewsEndWithTheLastRequest(t *testing.T) {
	hold := make(chan struct{})
	src := (&promSource{hold: func(path string) <-chan struct{} {
		if path == rangeCall {
			return hold
		}
		return nil
	}}).add("a").add("b")
	v := visitProm(t, src, pulsusdb.Options{})
	ctx, leave := context.WithCancel(context.Background())
	done := make(chan int, 6)
	for i := range 6 {
		go func() {
			done <- v.ask(ctx, previewsPath, sel("", fmt.Sprintf(`,"names":[%s]`, []string{`"a","b"`, `"b","a"`}[i%2]))).Body.Len()
		}()
	}
	eventually(t, "six wait for one query", func() bool { return len(v.queries()) == 1 && v.a.flights.waitingFor() == 6 })
	reqs := v.u.requests()
	leave()
	for range 6 {
		if n := <-done; n != 0 {
			t.Errorf("%d bytes", n)
		}
	}
	select {
	case <-reqs[len(reqs)-1].Done:
	case <-time.After(10 * time.Second):
		t.Fatal("the database still works on it")
	}
	close(hold)
	if got := previewsOf(askProm[api.PromPreviewsResponse](v, previewsPath, sel("", `,"names":["a","b"]`))); got != "a:1 b:1" {
		t.Error(got)
	}
}

// Many small charts push out neither a tenant's lists nor another tenant's charts.
func TestPromPreviewsAreBoundedByTenant(t *testing.T) {
	v := visitProm(t, (&promSource{}).add("a").add("b").add("c"), pulsusdb.Options{})
	if k := &v.a.prom.previews; k.one != 4<<20 || k.all != 16<<20 || k.most != 2048 {
		t.Errorf("%d %d %d", k.one, k.all, k.most)
	}
	v.a.prom.previews.one = 12_000
	askProm[api.PromListsResponse](v, listsPath, sel("", `,"want":"names"`))
	for _, n := range []string{"a", "b", "c"} {
		askProm[api.PromPreviewsResponse](v, previewsPath, sel("", `,"names":["`+n+`"]`))
		if n := v.a.prom.previews.bytesOf(v.binding.ID); n == 0 || n > 12_000 {
			t.Errorf("%d bytes", n)
		}
	}
	v.u.reset()
	askProm[api.PromListsResponse](v, listsPath, sel("", `,"want":"names"`))
	if n := len(v.calls()); n != 0 {
		t.Errorf("the lists have gone: %v", v.calls())
	}
}
