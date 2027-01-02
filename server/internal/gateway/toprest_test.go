package gateway

import (
	"slices"
	"strings"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusfake/fakeharness"
)

// sidesIn are the values of the label range, in their order; empty for a series without it.
func sidesIn(b rankedJSON) []string {
	var out []string
	for _, f := range b.Frames {
		out = append(out, f.Labels["range"])
	}
	return out
}

// itest:top-rest (T07-044): what the series left out add up to, and the range of all in place of any.
func TestTopRestRoute(t *testing.T) {
	_, url := fakeharness.Start(t)
	h, _ := queryGateway(t, url, pulsusdb.Options{})
	total := len(pods(rankedOf(t, "all", postJSON(h, rangePath, rankBody("pods_cpu", podsWindow)))))
	rec := postJSON(h, rangePath, rankBody("pods_cpu", podsWindow, `"top":{"k":10,"by":"mean","rest":"sum"}`))
	b := rankedOf(t, "sum", rec)
	if got := pods(b); rec.Code != 200 || len(got) != 11 || got[10] != "" || len(b.Frames[10].Labels) != 0 {
		t.Errorf("sum: %d %v, want ten and one without labels", rec.Code, got)
	}
	if got, want := topOfBody(t, rec.Body.Bytes()), `{"k":10,"by":"mean","series":`+leftPad(total)+`,"rest":"sum"}`; got != want {
		t.Errorf("planned.top %s, want %s", got, want)
	}
	rec = postJSON(h, rangePath, rankBody("pods_cpu", podsWindow, `"top":{"k":1000,"by":"mean","rest":"sum"}`))
	if got := topOfBody(t, rec.Body.Bytes()); got != "" || len(pods(rankedOf(t, "whole", rec))) != total {
		t.Errorf("a whole answer says %s", got)
	}
	// Of a few series as well, and of a top that is ranked.
	for query, n := range map[string]string{"pods_cpu": leftPad(total), "topk(10, pods_cpu)": "10"} {
		rec = postJSON(h, rangePath, rankBody(query, podsWindow, `"rank":"mean"`, `"top":{"k":500,"by":"mean","rest":"range"}`))
		if got := sidesIn(rankedOf(t, "range", rec)); rec.Code != 200 || !slices.Equal(got, []string{"highest", "average", "lowest"}) {
			t.Errorf("range of %s: %d %v", query, rec.Code, got)
		}
		if got, want := topOfBody(t, rec.Body.Bytes()), `{"k":500,"by":"mean","series":`+n+`,"rest":"range"}`; got != want {
			t.Errorf("range of %s: planned.top %s, want %s", query, got, want)
		}
	}
	wantError(t, "rest", postJSON(h, rangePath, rankBody("pods_cpu", podsWindow, `"top":{"k":1,"by":"mean","rest":"all"}`)), 400, "invalid", "/top/rest", "field.range")
	wantError(t, "rest and keep", postJSON(h, rangePath, rankBody("pods_cpu", podsWindow, `"top":{"k":1,"by":"mean","rest":"sum","keep":[]}`)), 400, "invalid", "/top/rest", "field.range")
}

// itest:top-rest: a source that doesn't give all series works their range out itself, and says of how many; what it
// chooses for a top has no sum beside it.
func TestTopRestMany(t *testing.T) {
	url, asked := manySource(t)
	h, _ := queryGateway(t, url, pulsusdb.Options{Limits: pulsusdb.Limits{MaxPoints: 100}})
	for _, c := range []struct {
		name, many string
		reads      int
	}{{"the first time", "", 2}, {"known", `,"many":{"series":10}`, 1}} {
		before := len(asked())
		rec := postJSON(h, rangePath, rankBody("w", cappedSpan, `"top":{"k":500,"by":"mean","rest":"range"`+c.many+`}`))
		if rec.Code != 200 {
			t.Fatalf("%s: %d %.400s", c.name, rec.Code, rec.Body.String())
		}
		if got := topOfBody(t, rec.Body.Bytes()); got != `{"k":500,"by":"mean","series":12,"partial":true,"rest":"range"}` {
			t.Errorf("%s: planned.top %s", c.name, got)
		}
		if got := sidesIn(rankedOf(t, c.name, rec)); !slices.Equal(got, []string{"highest", "average", "lowest"}) {
			t.Errorf("%s: %v", c.name, got)
		}
		q := asked()[before:]
		if len(q) != c.reads || !strings.HasPrefix(q[len(q)-1], "label_replace(max((w\n) <= +Inf)") {
			t.Errorf("%s: asked %q", c.name, q)
		}
	}
	rec := postJSON(h, rangePath, rankBody("w", cappedSpan, `"top":{"k":3,"by":"mean","rest":"sum"}`))
	if got := topOfBody(t, rec.Body.Bytes()); rec.Code != 200 || strings.Contains(got, "rest") || len(pods(rankedOf(t, "sum", rec))) != 3 {
		t.Errorf("%d: %s", rec.Code, got)
	}
}
