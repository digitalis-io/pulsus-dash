package gateway

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
)

// matchedBy adds up how many steps of all traces meet a query, by the search route: another way to the number of a group.
func matchedBy(t *testing.T, h http.Handler, query string, from, to int64) (n int64) {
	t.Helper()
	q, _ := json.Marshal(query)
	var a tracesAnswer
	ofSchema(t, query, "TraceqlRangeResponse", postJSON(h, tracePath, fmt.Sprintf(`{"query":%s,"from":%d,"to":%d,"width_px":60,"limit":1000}`, q, from, to)), &a)
	for _, x := range a.Traces {
		n += int64(x.Matched)
	}
	return n
}

// unit:traces-groups: each number is that of the steps in just this time, now and a day before.
func TestTraceGroups(t *testing.T) {
	fake, h := madeUp(t)
	const from, to = listFrom + 1_234_567, listTo - 7_654
	x := ofList[api.TraceGroupsResponse](t, h, "groups", fmt.Sprintf(`{"query":"{ kind = server }","from":%d,"to":%d,"by":[%s,{"scope":"span","key":"payment.method"}],"usual":true,"points":10}`, from, to, byPlace))
	if n := len(fake.Requests()); n != 5 {
		t.Errorf("%d reads", n)
	}
	if len(x.Rows) != 9 || x.Completeness.Truncated || len(x.Completeness.Infos) != 0 {
		t.Fatalf("%d rows, %+v", len(x.Rows), x.Completeness)
	}
	for i, r := range x.Rows {
		if i > 0 && r.Count > x.Rows[i-1].Count {
			t.Error("not by how many steps there are")
		}
		if r.Values[0] == nil || r.Usual == nil || r.P50Ns == nil || r.P95Ns == nil || r.Line == nil {
			t.Fatalf("row %d: %+v", i, r)
		}
		q := `resource.service.name = "` + r.Values[0].Value + `" && kind = server && span.payment.method`
		if v := r.Values[1]; v == nil {
			q += " = nil"
		} else {
			q += ` = "` + v.Value + `"`
		}
		for _, n := range []struct {
			what   string
			got    int64
			q      string
			before int64
		}{{"steps", r.Count, "{ " + q + " }", 0}, {"failed", r.Failed, "{ " + q + " && status = error }", 0},
			{"steps a day before", r.Usual.Count, "{ " + q + " }", dayMs}, {"failed a day before", r.Usual.Failed, "{ " + q + " && status = error }", dayMs}} {
			if want := matchedBy(t, h, n.q, from-n.before, to-n.before); n.got != want {
				t.Errorf("%s: %d %s, a search finds %d", n.q, n.got, n.what, want)
			}
		}
		for p, ns := range map[float64]int64{.5: *r.P50Ns, .95: *r.P95Ns} {
			if under := matchedBy(t, h, fmt.Sprintf("{ %s && duration <= %dns }", q, ns), from, to); float64(under) < p*float64(r.Count)-1 {
				t.Errorf("%s: %d of %d take %d ns or less", q, under, r.Count, ns)
			}
		}
		var sum float32
		for _, n := range *r.Line {
			sum += n
		}
		if len(*r.Line) < 8 || len(*r.Line) > 10 || int64(sum) > r.Count || float64(sum) < 0.7*float64(r.Count) {
			t.Errorf("the line of %d steps: %v", r.Count, *r.Line)
		}
	}
	plain := ofList[api.TraceGroupsResponse](t, h, "groups", listBody(`{ }`, `,"by":[{"intrinsic":"status"}]`))
	if len(plain.Rows) != 2 || plain.Rows[0].Usual != nil || plain.Rows[0].Line != nil || *plain.Rows[1].Values[0] != (api.TraceValue{Type: "keyword", Value: "error"}) ||
		plain.Rows[1].Failed != plain.Rows[1].Count || plain.Rows[0].Failed != 0 {
		t.Errorf("by the status: %+v", plain.Rows)
	}
	if x := ofList[api.TraceGroupsResponse](t, h, "groups", listBody(`{ name = "nothing" }`, `,"by":[`+byPlace+`],"usual":true,"points":5`)); len(x.Rows) != 0 || x.Completeness.Truncated {
		t.Errorf("nothing found: %+v", x)
	}
}

// What the numbers can't say is said, and never made up.
func TestTraceGroupsHonest(t *testing.T) {
	ok, bad := lbl("status", "stringValue", "ok"), lbl("status", "stringValue", "error")
	text := func(v string) string { return lbl("span.a", "stringValue", v) }
	many := make([]string, 700)
	for i := range many {
		many[i] = series(i+1, text(strconv.Itoa(i)), ok)
	}
	for _, c := range []struct {
		name, counts, quantiles, before, extra string
		want                                   string // value failed/steps median usual, of the first three rows
		rows, infos, warnings                  int
	}{
		{"types", strings.Join([]string{series(5, text("1"), ok), series(2, text("1"), bad), series(4, lbl("span.a", "intValue", "1"), ok), series(3, ok)}, ","),
			series(0.0015, text("1"), lbl("p", "doubleValue", 0.5)), "", "", "string:1 2/7 1500000 -, int:1 0/4 - -, none 0/3 - -", 3, 0, 0},
		{"the text nil for none", series(5, text("x"), ok) + "," + series(3, text("nil"), ok), "", "", "", "string:x 0/5 - -, none 0/3 - -", 2, 0, 0},
		{"the text nil beside none", series(5, ok) + "," + series(3, text("nil"), ok), "", "", "", "none 0/5 - -, string:nil 0/3 - -", 2, 0, 0},
		{"one is new today", series(5, text("x"), ok) + "," + series(3, text("y"), ok), "", series(1, text("x"), ok), `,"usual":true`, "string:x 0/5 - 1, string:y 0/3 - -", 2, 0, 0},
		{"a day before that can't be read", series(5, text("x"), ok), "", "fail", `,"usual":true`, "string:x 0/5 - -", 1, 0, 1},
		{"more than 500 groups", strings.Join(many, ","), "", "", "", "string:699 0/700 - -, string:698 0/699 - -, string:697 0/698 - -", 500, 0, 1},
	} {
		up := newLogUpstream(t, func(w http.ResponseWriter, r *http.Request) {
			body, quantiles := c.counts, strings.Contains(r.Form.Get("q"), "quantile")
			if start, _ := strconv.ParseInt(r.Form.Get("start"), 10, 64); start < listFrom*1e6 {
				if body = c.before; body == "fail" {
					w.WriteHeader(http.StatusInternalServerError)
					return
				}
			}
			if quantiles {
				body = c.quantiles
			}
			writeJSONBody(w, `{"series":[`+body+`],"metrics":{"completedJobs":1,"totalJobs":1}}`)
		})
		h, _ := queryGateway(t, up.URL, pulsusdb.Options{})
		x := ofList[api.TraceGroupsResponse](t, h, "groups", listBody(`{ }`, `,"by":[{"scope":"span","key":"a"}]`+c.extra))
		if x.Stopped {
			t.Errorf("%s: the counts are said to be a part", c.name)
		}
		var got []string
		for _, r := range x.Rows[:min(3, len(x.Rows))] {
			v, p, u := "none", "-", "-"
			if r.Values[0] != nil {
				v = string(r.Values[0].Type) + ":" + r.Values[0].Value
			}
			if r.P50Ns != nil {
				p = strconv.FormatInt(*r.P50Ns, 10)
			}
			if r.Usual != nil {
				u = strconv.FormatInt(r.Usual.Count, 10)
			}
			got = append(got, fmt.Sprintf("%s %d/%d %s %s", v, r.Failed, r.Count, p, u))
		}
		if s := strings.Join(got, ", "); s != c.want || len(x.Rows) != c.rows || len(x.Completeness.Infos) != c.infos || len(x.Completeness.Warnings) != c.warnings || x.Completeness.Truncated != (c.warnings > 0) {
			t.Errorf("%s: %d rows, %s, %+v", c.name, len(x.Rows), s, x.Completeness)
		}
	}
	// Counts of a part of the steps are told from whole ones with rows left out.
	for _, stops := range []string{"count", "quantile", "neither"} {
		up := newLogUpstream(t, func(w http.ResponseWriter, r *http.Request) {
			done := 2
			if strings.Contains(r.Form.Get("q"), stops) {
				done = 1
			}
			writeJSONBody(w, fmt.Sprintf(`{"series":[],"metrics":{"completedJobs":%d,"totalJobs":2}}`, done))
		})
		h, _ := queryGateway(t, up.URL, pulsusdb.Options{})
		if x := ofList[api.TraceGroupsResponse](t, h, "groups", listBody(`{ }`, `,"by":[{"scope":"span","key":"a"}]`)); x.Stopped != (stops != "neither") {
			t.Errorf("%s stops early: %v", stops, x.Stopped)
		}
	}
	up := newLogUpstream(t, func(w http.ResponseWriter, _ *http.Request) {
		writeJSONBody(w, `{"series":[`+series(5, lbl("other", "stringValue", "x"), ok)+`]}`)
	})
	h, _ := queryGateway(t, up.URL, pulsusdb.Options{})
	wantError(t, "a label that nobody asked for", postJSON(h, listPath("groups", "demo"), listBody(`{ }`, `,"by":[{"scope":"span","key":"a"}]`)), 502, "unavailable", "-", "")
}
