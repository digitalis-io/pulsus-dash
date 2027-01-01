package gateway

import (
	"context"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
)

// What the map leaves out or can't compare is said.

// Attributes that the rule found in the data never refuse the map: one that no query may name, or so long ones that few traces fit a read.
func TestTraceCallsKeys(t *testing.T) {
	entry := callStep{place: "a", under: -1, kind: "server"}
	trace := []callStep{entry, {place: "a", under: 0, kind: "client", name: "GET", attrs: "to=bank"}}
	for _, c := range []struct {
		name, keys string
		n          int
		say        string
	}{
		{"a name that the server keeps for itself", "x.ALERTS", 1, "1 attribute wasn't looked at: this server keeps a word"},
		{"very long ones", strings.Repeat("k", 1000), 8, "attributes weren't looked at: their names are too long"},
	} {
		names := []string{senders("to", "bank", "post")}
		for i := range c.n {
			names = append(names, senders(c.keys+strings.Repeat("s", i), "x", "y"))
		}
		src := callSource{weight: 1, traces: slices.Repeat([][]callStep{trace}, 300), outside: strings.Join(names, ",")}
		up := newLogUpstream(t, src.serve)
		h, _ := queryGateway(t, up.URL, pulsusdb.Options{})
		x := ofList[api.TraceCallsResponse](t, h, "calls", callsBody(`{ }`, ""))
		if got := mapText(t, x); got != "a 0, to=bank 1, a>to=bank 0/300 0.0833" || !mentions(x.Completeness.Infos, c.say) {
			t.Errorf("%s: %s, %+v", c.name, got, x.Completeness)
		}
		if n := len(up.requests()); n > 12 {
			t.Errorf("%s: %d reads", c.name, n)
		}
	}
}

// Beside boxes that the source counted one of the sample has no day before, and that is said.
func TestTraceCallsSampledBeside(t *testing.T) {
	src := callSource{weight: 1, usual: true, traces: slices.Repeat([][]callStep{{{place: "a", under: -1, kind: "server"}, {place: "b", under: 0}}}, 9)}
	h, _ := queryGateway(t, newLogUpstream(t, src.serve).URL, pulsusdb.Options{})
	x := ofList[api.TraceCallsResponse](t, h, "calls", callsBody(`{ }`, ""))
	for _, b := range x.Nodes {
		if name := boxName(t, b); (b.Sampled != nil) != (name == "b") || (b.Usual == nil) != (name == "b") {
			t.Errorf("%s: %+v", name, b)
		}
	}
	if !mentions(x.Completeness.Infos, "1 value has no step that says that it took a call") {
		t.Errorf("%+v", x.Completeness)
	}
}

// The attribute that was asked for names also by a number; a text that can't be held names nothing, and that is said.
func TestTraceCallsOutsideAsked(t *testing.T) {
	up := newLogUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		src := callSource{weight: 1, traces: [][]callStep{
			{{place: "a", under: -1, kind: "server"}, {place: "a", under: 0, kind: "client", name: "GET", attrs: "port=8080"}},
			{{place: "a", under: -1, kind: "server"}, {place: "a", under: 0, kind: "client", name: "GET", attrs: "port=" + strings.Repeat("x", 300)}}}}
		writeJSONBody(w, strings.ReplaceAll(saidBy(src.serve, r), `{"stringValue":"8080"}`, `{"intValue":"8080"}`))
	})
	h, _ := queryGateway(t, up.URL, pulsusdb.Options{})
	x := ofList[api.TraceCallsResponse](t, h, "calls", callsBody(`{ }`, `,"outside":{"scope":"span","key":"port"}`))
	if got := mapText(t, x); got != "? 1, a 0, port=8080 1, a>? 0/1 0.000278, a>port=8080 0/1 0.000278" || !mentions(x.Completeness.Infos, "1 call has a value of the attribute that was asked for which can't name a box") {
		t.Errorf("%s, %+v", got, x.Completeness)
	}
	for _, b := range x.Nodes {
		if boxName(t, b) == "port=8080" && b.Value.Type != "int" {
			t.Errorf("%+v", b.Value)
		}
	}
}

// Time that hasn't been has no calls: of a time that ends later than now the part until now counts.
func TestTraceCallsUntilNow(t *testing.T) {
	src := callSource{weight: 1, traces: slices.Repeat([][]callStep{{{place: "a", under: -1, kind: "server"}}}, 360)}
	up := newLogUpstream(t, src.serve)
	now := listFrom + (listTo-listFrom)/4
	for _, query := range []string{`{ }`, `{ status != error }`} {
		a := analysisServer(up.URL, pulsusdb.Options{})
		a.q.d.Now = func() time.Time { return time.UnixMilli(now) }
		up.reset()
		x := getJSON[api.TraceCallsResponse](t, a.ask(context.Background(), a.serveCalls, listPath("calls", "demo"), callsBody(query, "")))
		for _, r := range up.requests() {
			if end := r.Form.Get("end"); !byIDs(r.Form.Get("q")) && end > fmt.Sprint(now*1e6) {
				t.Errorf("%s: asked until %s", query, end)
			}
		}
		if x.Traces != 90 || len(x.Nodes) != 1 {
			t.Errorf("%s: %d traces", query, x.Traces)
		}
	}
}

// With an attribute that was asked for, one of those that the rule found has no room. Then nobody is called by the name of the step alone.
func TestTraceCallsNinth(t *testing.T) {
	entry := callStep{place: "a", under: -1, kind: "server"}
	traces := slices.Repeat([][]callStep{{entry, {place: "a", under: 0, kind: "client", name: "POST"}, {place: "b", under: 1, kind: "server"}}}, 20)
	traces = append(traces, slices.Repeat([][]callStep{{entry, {place: "a", under: 0, kind: "client", name: "POST", fail: true}}}, 5)...)
	var names []string
	for i := range 8 {
		names = append(names, senders(fmt.Sprintf("k%d", i), "x", "y"))
	}
	src := callSource{weight: 1, traces: traces, outside: strings.Join(names, ",")}
	h, _ := queryGateway(t, newLogUpstream(t, src.serve).URL, pulsusdb.Options{})
	for extra, want := range map[string]string{"": "a 0, b 1, a>b 5/25 0.00694", `,"outside":{"scope":"span","key":"z"}`: "? 1, a 0, b 1 +5/5, a>? 5/5 0.00139, a>b 0/20 0.00556"} {
		if got := mapText(t, ofList[api.TraceCallsResponse](t, h, "calls", callsBody(`{ }`, extra))); got != want {
			t.Errorf("%s: %s, want %s", extra, got, want)
		}
	}
}

// What names calls is remembered, also for a time that ends later than now: if it is from a hundred traces, or from all there are in a time that is over.
// From fewer, or when nothing was found, the next request asks again.
func TestTraceCallsRemembered(t *testing.T) {
	trace := []callStep{{place: "a", under: -1, kind: "server"}, {place: "a", under: 0, kind: "client", name: "GET", attrs: "to=bank"}}
	named := senders("to", "bank", "post")
	for _, c := range []struct {
		name    string
		n, most int // traces: there are, and asked for
		outside string
		now     int64
		asked   []int // in which requests it is asked what names calls
	}{
		{"a time that isn't over", 360, 1000, named, listFrom + 1_800_000, []int{0}},
		{"few traces of a time that isn't over", 60, 1000, named, listFrom + 1_800_000, []int{0, 1, 2}},
		{"all there are", 60, 1000, named, listTo + 60_000, []int{0}},
		{"a few of them", 360, 4, named, listTo + 60_000, []int{0, 1, 2}},
		{"a hundred of them", 360, 100, named, listTo + 60_000, []int{0}},
		{"none", 360, 1000, "", listTo + 60_000, []int{0, 1, 2}},
	} {
		src := callSource{weight: 1, traces: slices.Repeat([][]callStep{trace}, c.n), outside: c.outside}
		up := newLogUpstream(t, src.serve)
		a := analysisServer(up.URL, pulsusdb.Options{})
		now := c.now
		a.q.d.Now = func() time.Time { return time.UnixMilli(now) }
		var asked []int
		for again := range 3 {
			up.reset()
			body := strings.Replace(callsBody(`{ }`, ""), `"traces":1000`, fmt.Sprintf(`"traces":%d`, c.most), 1)
			if rec := a.ask(t.Context(), a.serveCalls, listPath("calls", "demo"), body); rec.Code != 200 {
				t.Fatal(rec.Body)
			}
			if slices.ContainsFunc(up.requests(), func(r upReq) bool { return strings.Contains(r.Form.Get("q"), "| compare(") }) {
				asked = append(asked, again)
			}
			now += 1000
		}
		if !slices.Equal(asked, c.asked) {
			t.Errorf("%s: asked by the requests %v, want %v", c.name, asked, c.asked)
		}
	}
}

// A map of one trace leaves nothing behind that makes the next one, of all, worse.
func TestTraceCallsAfterASmallOne(t *testing.T) {
	step := func(to string, fail bool) []callStep {
		return []callStep{{place: "a", under: -1, kind: "server"}, {place: "a", under: 0, kind: "client", name: "POST", attrs: "to=" + to, fail: fail}}
	}
	traces := slices.Concat(slices.Repeat([][]callStep{append(step("b.local", false), callStep{place: "b", under: 1, kind: "server"})}, 30), slices.Repeat([][]callStep{step("bank", false), step("bank", true)}, 10))
	src := callSource{weight: 1, traces: traces, outside: senders("to", "b.local", "bank")}
	h, _ := queryGateway(t, newLogUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		if q := r.Form.Get("q"); strings.Contains(q, "| compare(") && !strings.Contains(q, "|0") { // of a single trace
			writeJSONBody(w, `{"series":[]}`)
			return
		}
		src.serve(w, r)
	}).URL, pulsusdb.Options{})
	ofList[api.TraceCallsResponse](t, h, "calls", strings.Replace(callsBody(`{ }`, ""), `"traces":1000`, `"traces":1`, 1))
	if got, want := mapText(t, ofList[api.TraceCallsResponse](t, h, "calls", callsBody(`{ }`, ""))), "a 0, b 1, to=bank 1, a>b 0/30 0.00833, a>to=bank 10/20 0.00556"; got != want {
		t.Errorf("%s, want %s", got, want)
	}
}
