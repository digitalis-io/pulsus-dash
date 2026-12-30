package gateway

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	promplan "github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/prom"
)

// facetsOf is an answer in short: matched of series, the labels, and the values with their series.
func facetsOf(f api.PromFacetsResponse) string {
	out := fmt.Sprintf("%d/%d %s", f.Matched, f.Series, names(f.Labels, func(l api.PromFacetLabel) string { return fmt.Sprintf("%s:%d", l.Name, l.Distinct) }))
	if v := f.Values; v != nil {
		out += fmt.Sprintf(" | %s %d/%d %s", v.Label, v.Found, v.Distinct, names(v.Items, func(x api.PromFacetValue) string { return fmt.Sprintf("%s=%d", x.Value, x.Series) }))
	}
	return out
}

// itest:prom-facets (T07-037).
func TestPromFacets(t *testing.T) {
	src := (&promSource{}).add("m", "x", "a", "y", "1", "z", "Q.1").add("m", "x", "a", "y", "2").add("m", "x", "b", "y", "1", "z", "qx1").
		add("m", "x", "b", "y", "1", "w", "1").add("m", "x", "c\nd", "y", "3").add("m", "y", "1").add("other", "x", "a", "v", "1")
	v := visitProm(t, src, pulsusdb.Options{})
	ask := func(matchers, more string) string {
		t.Helper()
		out := askProm[api.PromFacetsResponse](v, facetsPath, sel(matchers, `,"metric":"m"`+more))
		if out.Metric != "m" || !out.Complete || out.Completeness.Truncated || out.AsOf != v.clock.Load() {
			t.Errorf("%+v", out)
		}
		return facetsOf(out)
	}
	m := func(label, op, value string) string {
		b, _ := json.Marshal(map[string]string{"label": label, "op": op, "value": value})
		return string(b)
	}
	const all = "6/6 w:1 x:3 y:3 z:2"
	if got := ask("", ""); got != all {
		t.Error(got)
	}
	if n := len(v.calls()); n != 1 || v.u.requests()[0].Form.Get("match[]") != `{__name__="m"}` {
		t.Errorf("%d reads, %v", n, v.u.requests())
	}
	v.u.reset()
	for _, c := range []struct{ matchers, more, want string }{
		// The values of a label are those that could be chosen instead; matched is what all matchers leave.
		{m("x", "=", "a"), `,"label":"x"`, "2/6 w:0 x:3 y:2 z:1 | x 3/3 a=2 b=2 c\nd=1"},
		{m("x", "=", "a") + "," + m("y", "=", "1"), `,"label":"x"`, "1/6 w:0 x:2 y:2 z:1 | x 2/2 b=2 a=1"},
		{m("y", "=", "1"), `,"label":"x"`, "4/6 w:1 x:2 y:3 z:2 | x 2/2 b=2 a=1"},
		// As the database matches: whole values, a dot takes a new line too, and a label that isn't there is empty.
		{m("x", "=~", "a|c.d"), "", "3/6 w:0 x:3 y:3 z:1"},
		{m("x", "=~", "c"), "", "0/6 w:0 x:3 y:0 z:0"},
		{m("x", "!~", "a|b"), "", "2/6 w:0 x:3 y:2 z:0"},
		{m("x", "=", ""), "", "1/6 w:0 x:3 y:1 z:0"},
		{m("x", "!=", ""), "", "5/6 w:1 x:3 y:3 z:2"},
		{m("none", "=", ""), "", all},
		{m("none", "=", "1"), "", "0/6 w:0 x:0 y:0 z:0"},
		{m("__name__", "=~", "m|n"), "", all},
		{m("__name__", "=", "n"), "", "0/6 w:0 x:0 y:0 z:0"},
		// Two of one label are both its own.
		{m("x", "!=", "a") + "," + m("x", "!=", "b"), `,"label":"x"`, "2/6 w:0 x:3 y:2 z:0 | x 3/3 a=2 b=2 c\nd=1"},
		// The filters of a board hold for the label's own values too.
		{"", `,"label":"x","filters":[{"name":"x","value":"b"}]`, "2/6 w:1 x:1 y:1 z:1 | x 1/1 b=2"},
		{"", `,"label":"z","contains":"q.1"`, all + " | z 1/2 Q.1=1"},
		{"", `,"label":"z","contains":"Q"`, all + " | z 2/2 Q.1=1 qx1=1"},
		{"", `,"label":"x","limit":1`, all + " | x 3/3 a=2"},
		{m("y", "=", "1"), `,"label":"x","only":["b","c\nd","zz","a"]`, "4/6 w:1 x:2 y:3 z:2 | x 2/2 b=2 c\nd=0 zz=0 a=1"},
		{"", `,"label":"none"`, all + " | none 0/0 "},
	} {
		if got := ask(c.matchers, c.more); got != c.want {
			t.Errorf("%s %s:\n %s, want\n %s", c.matchers, c.more, got, c.want)
		}
	}
	if n := len(v.calls()); n != 0 {
		t.Errorf("%d reads for other matchers", n)
	}
	v.later(promListAge)
	ask("", "")
	if n := len(v.calls()); n != 1 {
		t.Errorf("after five minutes %d reads", n)
	}
}

// matched is under all matchers as they were sent, those of label too; without them the page asks with them left out.
func TestPromFacetsMatched(t *testing.T) {
	src := (&promSource{}).add("m", "x", "a", "y", "1").add("m", "x", "b", "y", "1").add("m", "x", "b", "y", "1", "z", "1").add("m", "x", "a", "y", "2")
	v := visitProm(t, src, pulsusdb.Options{})
	x, y := `{"label":"x","op":"=","value":"a"}`, `{"label":"y","op":"=","value":"1"}`
	if n := askProm[api.PromFacetsResponse](v, facetsPath, sel(x+","+y, `,"metric":"m","label":"x"`)).Matched; n != 1 {
		t.Errorf("under both: %d", n)
	}
	if n := askProm[api.PromFacetsResponse](v, facetsPath, sel(y, `,"metric":"m","label":"x"`)).Matched; n != 3 {
		t.Errorf("under y alone: %d", n)
	}
	if n := len(v.calls()); n != 1 {
		t.Errorf("%d reads", n)
	}
}

// The series are those of the page's time, but of its last day at most; so a week and its last day are one read.
func TestPromFacetsLastDay(t *testing.T) {
	v := visitProm(t, (&promSource{}).add("m", "x", "1"), pulsusdb.Options{})
	const hour = int64(3_600_000)
	to := int64(1_767_225_600_000)
	for i, days := range []int64{7, 30} {
		askProm[api.PromFacetsResponse](v, facetsPath, fmt.Sprintf(`{"metric":"m","from":%d,"to":%d}`, to-days*24*hour, to))
		reqs := v.u.requests()
		if len(reqs) != 1 {
			t.Fatalf("%d: %d reads", i, len(reqs))
		}
		if f := reqs[0].Form; f.Get("start") != fmt.Sprint((to-24*hour)/1000) || f.Get("end") != fmt.Sprint(to/1000) {
			t.Errorf("%v", f)
		}
	}
}

func seriesOfM(n int, value func(int) string) *promSource {
	src := &promSource{}
	for i := range n {
		src.add("m", "x", value(i), "y", "1")
	}
	return src
}

// itest:prom-facets, bounds: a tenant's tables have 16 MiB, its own oldest goes, and another tenant's stay.
func TestPromTablesAreBoundedByTenant(t *testing.T) {
	src := &promSource{}
	for m := range 6 {
		for i := range 500 {
			src.add(fmt.Sprint("m", m), "x", fmt.Sprintf("%0100d", i))
		}
	}
	v := visitProm(t, src, pulsusdb.Options{})
	k := &v.a.prom.tables
	if k.one != 16<<20 || k.all != 64<<20 {
		t.Errorf("%d of a tenant, %d of all", k.one, k.all)
	}
	k.one = 200_000 // of a table are about 64,000
	ask := func(m int) int {
		v.u.reset()
		askProm[api.PromFacetsResponse](v, facetsPath, sel("", fmt.Sprintf(`,"metric":"m%d"`, m)))
		return len(v.calls())
	}
	mine := v.binding.ID
	other := uuid.New()
	v.binding.ID = other
	ask(0)
	v.binding.ID = mine
	for m := range 6 {
		ask(m)
		if n := k.bytesOf(mine); n > k.one || n == 0 {
			t.Errorf("%d bytes", n)
		}
	}
	if ask(5) != 0 || ask(0) != 1 {
		t.Error("not the oldest has gone")
	}
	v.binding.ID = other
	if ask(0) != 0 {
		t.Error("another tenant's has gone")
	}
	// The lists have a place of their own.
	if n := v.a.prom.kept.bytesOf(mine); n != 0 {
		t.Errorf("%d bytes of tables among the lists", n)
	}
}

// A cut table says so.
func TestPromFacetsOfTooManySeries(t *testing.T) {
	v := visitProm(t, seriesOfM(pulsusdb.MaxLabelSeries+1, func(i int) string { return fmt.Sprint(i % 7) }), pulsusdb.Options{})
	out := askProm[api.PromFacetsResponse](v, facetsPath, sel("", `,"metric":"m"`))
	if out.Complete || !out.Completeness.Truncated || out.Series != pulsusdb.MaxLabelSeries {
		t.Errorf("%+v", out)
	}
	v.later(promPartialAge) // the bound is ours: another read would give no more
	v.u.reset()
	askProm[api.PromFacetsResponse](v, facetsPath, sel("", `,"metric":"m"`))
	if n := len(v.calls()); n != 0 {
		t.Errorf("%d reads", n)
	}
}

// slowly is a pattern that is accepted and takes some milliseconds for each of the values of slowSeries.
var slowly = fmt.Sprintf(`{"label":"x","op":"=~","value":%q}`, ".*(a.{20}){9}[b-d].*")

func slowSeries(n int) *promSource {
	return seriesOfM(n, func(i int) string { return strings.Repeat("a", 240) + fmt.Sprint(i) })
}

// Patterns are worked out once for a request, are tried once on each value, and have a bounded time for it.
func TestPromFacetsPatternsAreBounded(t *testing.T) {
	v := visitProm(t, seriesOfM(300, func(i int) string { return fmt.Sprint(i % 10) }), pulsusdb.Options{})
	for path, more := range map[string]string{facetsPath: `,"metric":"m","label":"x"`, joinsPath: `,"metric":"m","with":{"metric":"m"}`} {
		before := promplan.PatternsCompiled()
		v.a.prom.tried.Store(0)
		if rec := v.ask(context.Background(), path, sel(`{"label":"x","op":"=~","value":"1|2.*"},{"label":"y","op":"!~","value":"b.*"}`, more)); rec.Code != 200 {
			t.Fatal(rec.Body)
		}
		if n := promplan.PatternsCompiled() - before; n != 2 {
			t.Errorf("%s: %d worked out", path, n)
		}
		if n := v.a.prom.tried.Load(); n > 13 { // of ten values and one, and none
			t.Errorf("%s: tried %d times", path, n)
		}
	}
	dear := fmt.Sprintf(`{"label":"x","op":"=~","value":%q}`, strings.Repeat("a{999}", 100))
	wantError(t, "dear", v.ask(context.Background(), facetsPath, sel(dear, `,"metric":"m"`)), 400, "invalid", "/matchers/0/value", "field.range")
	wantError(t, "dear, on the right", v.ask(context.Background(), joinsPath, sel("", `,"metric":"m","with":{"metric":"m","matchers":[`+dear+`]}`)), 400, "invalid", "/with/matchers/0/value", "field.range")

	v = visitProm(t, slowSeries(20_000), pulsusdb.Options{})
	v.a.prom.look = 200 * time.Millisecond
	askProm[api.PromFacetsResponse](v, facetsPath, sel("", `,"metric":"m"`))
	began := time.Now()
	if rec := v.ask(context.Background(), facetsPath, sel(slowly, `,"metric":"m"`)); rec.Code != 504 || time.Since(began) > 5*time.Second {
		t.Errorf("%d after %v", rec.Code, time.Since(began))
	}
	if n := v.a.prom.tried.Load(); n == 0 || n > 10_000 {
		t.Errorf("tried on %d values", n)
	}
}

// Counting takes a place as a read does, is one run for all who ask the same, and ends with the last of them.
func TestPromFacetsCountInAPlace(t *testing.T) {
	v := visitProm(t, slowSeries(20_000), pulsusdb.Options{})
	v.a.prom.look = time.Hour
	askProm[api.PromFacetsResponse](v, facetsPath, sel("", `,"metric":"m"`))
	v.u.reset()
	body := sel(slowly, `,"metric":"m"`)
	full := make(chan struct{}, 4)
	for range 4 {
		full <- struct{}{}
	}
	v.a.places.Store(v.binding.ID, full)
	v.a.wait = 20 * time.Millisecond
	v.a.prom.tried.Store(0)
	if rec := v.ask(context.Background(), facetsPath, body); rec.Code != 429 || rec.Header().Get("Retry-After") == "" || v.a.prom.tried.Load() != 0 {
		t.Errorf("%d, tried on %d values", rec.Code, v.a.prom.tried.Load())
	}
	for range 4 {
		<-full
	}
	ctx, leave := context.WithCancel(context.Background())
	done := make(chan struct{}, 5)
	for range 5 {
		go func() { v.ask(ctx, facetsPath, body); done <- struct{}{} }()
	}
	eventually(t, "they wait", func() bool { return v.a.flights.waitingFor() == 5 && v.a.prom.tried.Load() > 5 })
	if n := len(full); n != 1 {
		t.Errorf("%d places for five", n)
	}
	leave()
	for range 5 {
		<-done
	}
	eventually(t, "it ends", func() bool { return len(full) == 0 })
	n := v.a.prom.tried.Load()
	time.Sleep(50 * time.Millisecond)
	if again := v.a.prom.tried.Load(); again != n || n >= 20_000 {
		t.Errorf("tried on %d values, then on %d", n, again)
	}
	if n := len(v.calls()); n != 0 {
		t.Errorf("%d reads", n)
	}
}

// itest:prom-browse-checks, for the routes over tables and small charts.
func TestPromTableChecks(t *testing.T) {
	v := visitProm(t, (&promSource{}).add("a"), pulsusdb.Options{})
	long := `"` + strings.Repeat("a", 257) + `"`
	one := `{"label":"a","op":"=","value":"a"}`
	for _, c := range []struct{ path, body, code, at, key string }{
		{facetsPath, sel("", ""), "invalid", "/metric", "field.required"},
		{facetsPath, sel("", `,"metric":""`), "invalid", "/metric", "field.range"},
		{facetsPath, sel("", `,"metric":`+long), "invalid", "/metric", "field.range"},
		{facetsPath, sel("", `,"metric":"ALERTS"`), "virtual_unsupported", "/metric", "query.reserved"},
		{facetsPath, sel("", `,"metric":"a","label":""`), "invalid", "/label", "field.range"},
		{facetsPath, sel("", `,"metric":"a","contains":"b"`), "invalid", "/contains", "field.range"},
		{facetsPath, sel("", `,"metric":"a","label":"b","contains":`+long), "invalid", "/contains", "field.range"},
		{facetsPath, sel("", `,"metric":"a","only":["b"]`), "invalid", "/only", "field.range"},
		{facetsPath, sel("", `,"metric":"a","label":"b","only":["b",""]`), "invalid", "/only/1", "field.range"},
		{facetsPath, sel("", `,"metric":"a","limit":501`), "invalid", "/limit", "field.range"},
		{facetsPath, sel(strings.Repeat(one+",", 50)+one, `,"metric":"a"`), "invalid", "/matchers", "field.range"},
		{facetsPath, sel(`{"label":"a","op":"=~","value":"("}`, `,"metric":"a"`), "invalid", "/matchers/0/value", "query.invalid"},
		{joinsPath, sel("", ""), "invalid", "/metric", "field.required"},
		{joinsPath, sel("", `,"metric":"a","on":["b"]`), "invalid", "/on", "field.range"},
		{joinsPath, sel("", `,"metric":"a","with":{"metric":"b"},"on":["b",""]`), "invalid", "/on/1", "field.range"},
		{joinsPath, sel("", `,"metric":"a","with":{"metric":"b"},"on":[`+strings.Repeat(`"b",`, 50)+`"b"]`), "invalid", "/on", "field.range"},
		{joinsPath, sel("", `,"metric":"a","with":{}`), "invalid", "/with/metric", "field.required"},
		{joinsPath, sel("", `,"metric":"a","with":{"metric":"ALERTS"}`), "virtual_unsupported", "/with/metric", "query.reserved"},
		{joinsPath, sel("", `,"metric":"a","with":{"metric":"b","matchers":[`+one+`,{"label":"a","op":"=~","value":"("}]}`), "invalid", "/with/matchers/1/value", "query.invalid"},
		{joinsPath, sel("", `,"metric":"a","with":{"metric":"b","matchers":[{"label":"__name__","op":"=","value":"ALERTS"}]}`), "virtual_unsupported", "/with/matchers", "query.reserved"},
		{joinsPath, sel("", `,"metric":"a","limit":51`), "invalid", "/limit", "field.range"},
		{previewsPath, sel("", ""), "invalid", "/names", "field.required"},
		{previewsPath, sel("", `,"names":[]`), "invalid", "/names", "field.range"},
		{previewsPath, sel("", `,"names":["a","b","c","d","e","f","g","h","i","j","k","l","m"]`), "invalid", "/names", "field.range"},
		{previewsPath, sel("", `,"names":["a",""]`), "invalid", "/names/1", "field.range"},
		{previewsPath, sel("", `,"names":["ALERTS"]`), "virtual_unsupported", "/names", "query.reserved"},
	} {
		wantError(t, c.path+" "+c.body[:min(len(c.body), 200)], v.ask(context.Background(), c.path, c.body), 400, c.code, c.at, c.key)
	}
	if n := len(v.calls()); n != 0 {
		t.Errorf("%d reads", n)
	}
}
