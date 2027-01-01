package gateway

import (
	"fmt"
	"maps"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusfake/listgen"
)

// itest:lists-logs (T07-041), continued: what the first review found.

// with is shopLine with one thing more in a part of it.
func with(change func(i int64, l *bookLine)) func(int64) bookLine {
	return func(i int64) bookLine {
		l := shopLine(i)
		l.labels, l.meta, l.fields = maps.Clone(l.labels), maps.Clone(l.meta), maps.Clone(l.fields)
		change(i, &l)
		return l
	}
}

// A count that the source cut isn't taken for one of all values, whatever goes out of it here.
func TestListsLogCutCounts(t *testing.T) {
	v := visitBook(t, &logBook{line: with(func(i int64, l *bookLine) {
		if l.meta["detected_level"] = fmt.Sprintf("l%04d", i%1300); i%4 == 0 {
			l.meta["detected_level"] = strings.Repeat("long", 75)
		}
	})})
	first := v.values("detected_level", "metadata", `{env=~".+"}`, "")
	if first.Listed != "some" || orNone(first.Reason) != "many" || first.Total.N != 500 || first.Total.Is != "at_least" {
		t.Errorf("%s %+v", listing(first), first.Total)
	}
	for _, x := range v.values("detected_level", "metadata", `{env=~".+"}`, `,"only":["l0001","l0601","l1201","l1297"]`).Items {
		if x.Count == nil || x.Count.N < 2 {
			t.Errorf("%s: %s", x.Value, signOf(x.Count))
		}
	}
}

// The source gives the lines of 500 values at most.
func TestListsLogFiveHundred(t *testing.T) {
	const query = `{app=~".+"}`
	for _, c := range []struct {
		values, numbers int
	}{{499, 499}, {700, 500}} {
		v := visitBook(t, &logBook{everyMs: 100, line: with(func(i int64, l *bookLine) {
			if l.labels["pod"] = fmt.Sprintf("p%04d", i%int64(c.values)); !l.logfmt { // most lines have one value, so that it is no id
				if l.fields["shop"] = "most"; i%10 == 0 {
					l.fields["shop"] = fmt.Sprintf("p%04d", i/10%int64(c.values-1))
				}
			}
		}), more: map[string][]string{"pod": numbered("p", c.values)}})
		for name, source := range map[string]string{"pod": "label", "shop": "line"} {
			numbers, after := 0, ""
			for page := 0; page < 9; page++ {
				l := v.values(name, source, query, after)
				for _, x := range l.Items {
					if x.Count != nil && x.Count.Is == "exact" && x.Count.N > 0 {
						numbers++
					} else if x.Count != nil {
						t.Errorf("%d of %s: %s has %s", c.values, name, x.Value, signOf(x.Count))
					}
				}
				if whole := c.numbers == c.values; whole != (l.Why == nil && l.Listed == "all") && name == "pod" && (l.Listed != "all" || orNone(l.Why) != "many_values") || !whole && name == "shop" && orNone(l.Reason) != "many" {
					t.Errorf("%d of %s: %s", c.values, name, listing(l))
				}
				if l.Next == nil {
					break
				}
				after = `,"after":"` + *l.Next + `"`
			}
			if numbers != c.numbers {
				t.Errorf("%d of %s: %d have numbers", c.values, name, numbers)
			}
			v.b.forget()
			v.values(name, source, query, "")
			v.read("again")
			if l := v.values(name, source, query, `,"find":"P0497"`); len(l.Items) != 1 || l.Listed != "all" || signOf(l.Items[0].Count) < "1" || signOf(l.Items[0].Count) > "99" {
				t.Errorf("one of %d of %s: %s", c.values, name, listing(l))
			}
		}
	}
}

// What is late rests for those who ask for the same: not for another time or another text.
func TestListsLogPausesApart(t *testing.T) {
	const query = `{env=~".+"}`
	v := visitBook(t, &logBook{fails: func(string, string) int { return 504 }})
	v.back = 10 * 24 * time.Hour
	v.names("labels", "", "")
	v.names("fields", query, "")
	v.values("env", "label", "", "")
	v.values("detected_level", "metadata", query, "")
	v.b.fail(nil)
	v.back = 0
	v.b.forget()
	for what, got := range map[string]string{"labels": string(v.names("labels", "", "").Listed), "level": string(v.values("detected_level", "metadata", query, "").Listed),
		"values": string(v.values("env", "label", "", "").Listed), "fields": shortNames(v.names("fields", query, ""))[:5]} {
		if got != "all" && got != "some:" {
			t.Errorf("now, %s: %s", what, got)
		}
	}
	v.read("now", append([]string{"labels", "numbers", "values", "count"}, andCount...)...)

	// The same hour, asked for again each second, rests.
	v = visitBook(t, &logBook{fails: failing("count", "", 504)})
	for range 90 {
		v.values("detected_level", "metadata", query, "")
		v.now = v.now.Add(time.Second)
	}
	counts := 0
	for _, x := range v.b.asked {
		if strings.HasPrefix(x, "count ") {
			counts++
		}
	}
	if counts != 2 {
		t.Errorf("%d counts in 90 seconds", counts)
	}

	// One text that is late is only that; after a second one the field rests for texts.
	v = visitBook(t, &logBook{fails: failing("count", "(?i)", 504)})
	find := func(text string) string {
		l := v.values("user", "line", query, `,"find":"`+text+`"`)
		if l.Why == nil {
			return ""
		}
		return string(orNone(l.Why))
	}
	v.names("fields", query, "")
	v.b.forget()
	v.want("late", find("u17672256"), "slow")
	v.want("late, again", find("u17672256"), "slow")
	v.read("once", "count")
	v.b.fail(nil)
	v.want("another text", find("u17672270"), "")
	v.b.fail(failing("count", "(?i)", 504))
	v.want("a third", find("u17672271"), "slow")
	v.want("a fourth", find("u17672272"), "slow")
	v.b.forget()
	v.b.fail(nil)
	v.want("the field rests", find("u17672273"), "slow")
	v.read("the field rests")
	v.want("but not for certain values", listing(v.values("user", "line", query, `,"only":["u1767225700"]`)), "all: u1767225700=1")
}

// Nor do two late searches in an old hour close the label for now.
func TestListsLogSearchesApart(t *testing.T) {
	v := visitBook(t, &logBook{more: map[string][]string{"pod": numbered("p", 1001)}, fails: failing("values", "(?i)", 504)})
	v.values("pod", "label", "", "")
	v.back = 10 * 24 * time.Hour
	for _, text := range []string{"p000", "p001", "p002"} {
		v.values("pod", "label", "", `,"find":"`+text+`"`)
	}
	v.b.forget()
	v.values("pod", "label", "", `,"find":"p003"`)
	v.read("the label rests then")
	v.b.fail(nil)
	v.back = 0
	v.want("now", listing(v.values("pod", "label", "", `,"find":"p0001"`)), "all: p0001=0")
}

// A label isn't counted where over 500,000 lines had to be taken apart for it.
func TestListsLogLinesToParse(t *testing.T) {
	v := visitBook(t, &logBook{everyMs: 5})
	v.want("a label", listing(v.values("app", "label", `{env=~".+"} | json | status="502"`, "")), "all: a0=? a1=? a2=? many_lines")
	v.read("a label", "values", "total")
	v.want("certain values", listing(v.values("app", "label", `{env=~".+"} | json | status="502"`, `,"only":["a1"]`)), "some: a1=?! many_lines")
	v.read("certain values")
	v.want("a field", string(orNone(v.values("shop", "line", `{env=~".+"} | json | status="502"`, "").Why)), "many_lines")
	v.read("a field", theSample...)
	v.b.forget()
	v.want("without a parser", listing(v.values("app", "label", `{env=~".+"}`, "")), "all: a0=240000 a1=240000 a2=240000")
	v.read("without a parser", "count")
	few := visitBook(t, &logBook{})
	few.want("few", listing(few.values("app", "label", `{env=~".+"} | json | status="502"`, "")), "all: a0=120 a1=120 a2=120")
	few.read("few", "values", "total", "count")
}

// Every value of the sample can be found, and each that is named comes back.
func TestListsLogAllOfTheSample(t *testing.T) {
	const query = `{env=~".+"}`
	v := visitBook(t, &logBook{everyMs: 5})
	l := v.values("shop", "line", query, `,"only":["s0","s1","s2","s3","s4","s5","s6","s7","s8","s9","s10","s11","s12","s13","s14","nope"]`)
	if len(l.Items) != 16 || orNone(l.Why) != "many_lines" {
		t.Errorf("%d: %s", len(l.Items), listing(l))
	}
	for _, x := range l.Items {
		if (x.Count == nil) != (x.Value == "nope") || x.Checked == (x.Value == "nope") {
			t.Errorf("%s %s", x.Value, signOf(x.Count))
		}
	}
	for i := range 15 {
		if l := v.values("shop", "line", query, fmt.Sprintf(`,"find":"s%d"`, i)); len(l.Items) == 0 {
			t.Errorf("s%d isn't found", i)
		}
	}
	v.b.fail(failing("lines", "test", 504))
	v.want("no sample", listing(v.values("shop", "line", `{env="test"}`, `,"only":["s1"]`)), "some slow: s1=?! slow")
}

// Of over 200 fields each can be found and opened.
func TestListsLogManyFields(t *testing.T) {
	const query = `{env=~".+"}`
	v := visitBook(t, &logBook{everyMs: 9000, line: with(func(_ int64, l *bookLine) {
		l.logfmt, l.fields = false, map[string]string{}
		for i := range 190 {
			l.fields[fmt.Sprintf("f%03d", i)] = "x"
		}
		for i := range 110 {
			l.meta[fmt.Sprintf("m%03d", i)] = "x"
		}
	})})
	v.want("found", shortNames(v.names("fields", query, `,"find":"m109"`)), "all: m109=1")
	v.want("opened", listing(v.values("m109", "metadata", query, "")), "all: x=400")
	if l := v.names("fields", query, ""); l.Total.N != 301 || l.Listed != "all" {
		t.Errorf("%s %d", l.Listed, l.Total.N)
	}
	if rec := v.ask(v.a.serveFields, fieldsPath, fieldsBody(query, `,"shared":true`)); strings.Count(rec.Body.String(), `"distinct"`) != 200 || !strings.Contains(rec.Body.String(), `"more_fields":true`) {
		t.Error("the page gets other fields than before")
	}
}

// What was counted of lines goes when its minutes are over, with the lists that were made from it.
func TestListsLogNothingOfLinesStays(t *testing.T) {
	v := visitBook(t, &logBook{line: with(func(i int64, l *bookLine) { l.fields["shop"] = fmt.Sprintf("secret%03d", i%300) })})
	const query = `{env=~".+"}`
	l := v.names("fields", query, `,"limit":2`)
	v.want("the next page", shortNames(v.names("fields", query, `,"limit":2,"after":"`+*l.Next+`"`)), "some: status=>=2 shop=>=250+")
	v.values("shop", "line", query, "")
	v.now = v.now.Add(6 * time.Minute)
	v.names("fields", `{env="test"}`, `,"limit":2`)
	v.values("detected_level", "metadata", `{env="test"}`, `,"limit":1`)
	for _, k := range []*keptReads{&v.a.prom.kept, &v.a.prom.lists.built, &v.a.counted} {
		for _, x := range k.m {
			if text := fmt.Sprintf("%+v", x.v); strings.Contains(text, "secret") && (k != &v.a.counted || x.at.Before(v.now)) {
				t.Errorf("still there: %.200s", text)
			}
			if l, ok := x.v.(*rowList); ok && l.of != nil {
				t.Error("a list of fields holds its sample")
			}
		}
	}
}

func TestListsLogUnchecked(t *testing.T) {
	v := visitBook(t, &logBook{more: map[string][]string{"app": {strings.Repeat("long", 75)}}})
	v.a.q.d.BoardLogQueries = boardQueries(core.BoardQuery{Text: `{app="never"}`, Uses: 1})
	if l := v.values("app", "label", "", ""); listing(l) != "some: a0=1200 a1=1200 a2=1200" || l.Total.N != 3 {
		t.Errorf("%s %+v", listing(l), l.Total)
	}
	many := visitBook(t, &logBook{line: with(func(i int64, l *bookLine) { l.meta["kind"] = fmt.Sprintf("k%d", i%600) })})
	if l := many.values("kind", "metadata", `{env=~".+"}`, `,"find":"k9"`); l.Listed != "some" || l.Total.N != int64(len(l.Items)) {
		t.Errorf("%s %+v", listing(l), l.Total)
	}
}

// A label whose own condition counts has no number of values there, until it is pressed.
func TestListsLogOwnCondition(t *testing.T) {
	v := visitBook(t, &logBook{})
	v.want("chosen", shortNames(v.names("labels", `{app="a1"}`, "")), "all: app=? env=2")
	v.values("app", "label", `{app="a1"}`, "")
	v.want("pressed", shortNames(v.names("labels", `{app="a1"}`, "")), "all: app=3 env=2")
}

// With one place a slow sample takes longer than a request may: that is an answer, too, and the source isn't asked anew by each.
func TestListsLogOnePlace(t *testing.T) {
	v := visitBook(t, &logBook{places: 4, fails: func(string, string) int { time.Sleep(400 * time.Millisecond); return 0 }})
	v.a.within = 500 * time.Millisecond
	for range 3 {
		if l := v.names("fields", `{env=~".+"}`, ""); l.Listed != "some" || orNone(l.Reason) != api.ListReasonSlow || l.RetryAt == nil {
			t.Errorf("%+v", l)
		}
	}
	eventually(t, "the run is over", func() bool {
		return v.a.flights.waitingFor() == 0 && v.a.flights.over(v.sampleKey(`{env=~".+"}`)) == nil
	})
	v.b.forget()
	v.names("fields", `{env=~".+"}`, "")
	v.now = v.now.Add(50 * time.Second) // another minute of the grid
	v.names("fields", `{env=~".+"}`, "")
	v.read("it rests")
}

// sampleKey is that of the run of a sample of the last hour.
func (v *bookVisit) sampleKey(query string) string {
	for k := range v.a.flights.m {
		if strings.HasPrefix(k, "fields") && strings.Contains(k, query) {
			return k
		}
	}
	return ""
}

// A list that is asked for first takes nothing from the page that shows the same sample: it only stops waiting for it.
func TestListsLogThePageHasItsSample(t *testing.T) {
	const query = `{env=~".+"}`
	page := func(v *bookVisit) int {
		t.Helper()
		return getJSON[api.LogqlFieldsResponse](t, v.ask(v.a.serveFields, fieldsPath, fieldsBody(query, `,"shared":true`))).Sample.Lines
	}
	visit := func() *bookVisit {
		v := visitBook(t, &logBook{places: 4, fails: func(string, string) int { time.Sleep(430 * time.Millisecond); return 0 }})
		v.a.within = time.Second
		return v
	}
	alone := page(visit())
	v := visit()
	if l := v.names("fields", query, ""); orNone(l.Reason) != api.ListReasonSlow {
		t.Errorf("the list: %s", shortNames(l))
	}
	if got := page(v); got != alone {
		t.Errorf("%d lines for the page, not %d", got, alone)
	}
	v.b.forget()
	if l := v.names("fields", query, ""); l.Sample == nil || l.Sample.Lines != alone {
		t.Errorf("then the list has it, too: %+v", l)
	}
	v.read("nobody reads again")
}

// One text that is always late is asked for less and less often, though the time moves on.
func TestListsLogOneLateSearch(t *testing.T) {
	v := visitBook(t, &logBook{more: map[string][]string{"pod": numbered("p", 1001)}, fails: failing("values", "(?i)", 504)})
	v.values("pod", "label", "", "")
	v.b.forget()
	for range 720 {
		v.values("pod", "label", "", `,"find":"p00"`)
		v.now = v.now.Add(5 * time.Second)
	}
	searches := 0
	for _, x := range v.b.asked {
		if strings.HasPrefix(x, "values ") && strings.Contains(x, "(?i)") {
			searches++
		}
	}
	if searches != 6 { // at 0, 1, 3, 7, 15 and 31 minutes
		t.Errorf("%d searches in an hour", searches)
	}
}

// itest:lists-pages (T07-041): a page ends at its bytes, too, and the next one goes on, in lists with no more entries than a page may have.
func TestListsPagesOfLongValues(t *testing.T) {
	var long []string
	for i := range 200 {
		long = append(long, fmt.Sprintf("%03d", i)+strings.Repeat("<", 250))
	}
	walk := func(what string, ask func(more string) api.ListValuesResponse) {
		t.Helper()
		seen, after := map[string]bool{}, ""
		pages := 0
		for ; pages < 5; pages++ {
			l := ask(`,"limit":200` + after)
			for _, x := range l.Items {
				seen[x.Value] = true
			}
			if l.Changed != nil {
				t.Errorf("%s: another list", what)
			}
			if l.Next == nil {
				break
			}
			after = `,"after":"` + url.QueryEscape(*l.Next) + `"`
		}
		if len(seen) != 200 || pages != 1 {
			t.Errorf("%s: %d values on %d pages", what, len(seen), pages+1)
		}
	}
	logs := visitBook(t, &logBook{more: map[string][]string{"path": long}})
	walk("logs", func(more string) api.ListValuesResponse { return logs.values("path", "label", "", more) })
	world := listgen.New(listgen.Spec{Metrics: 20, Series: 4000, Labels: []listgen.Label{{Name: "path", Values: 200, Text: func(b []byte, i int) []byte { return append(b, long[i]...) }}}})
	metrics := visitLists(t, world, listgen.Options{})
	walk("metrics", func(more string) api.ListValuesResponse { return metrics.values("path", more) })
}
