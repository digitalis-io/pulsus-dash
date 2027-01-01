package gateway

import (
	"cmp"
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusfake/tracegen"
)

func callsBody(query, extra string) string {
	return listBody(query, `,"traces":1000,"split":`+byPlace+extra)
}

// boxName is a box as a test writes it: a value, `key=value` for one that records nothing, or `?`.
func boxName(t *testing.T, b api.TraceCallNode) string {
	t.Helper()
	switch {
	case b.Attribute != nil:
		return strings.TrimPrefix(attributeOf(t, *b.Attribute), "span.") + "=" + b.Value.Value
	case !b.Recorded:
		return "?"
	case b.Value == nil:
		return "none"
	}
	return strings.TrimPrefix(b.Value.Value, "made-up-")
}

// mapOf are the boxes and the calls of a map by their names, `a>b`.
func mapOf(t *testing.T, x api.TraceCallsResponse) (boxes map[string]api.TraceCallNode, calls map[string]api.TraceCall) {
	t.Helper()
	boxes, calls = map[string]api.TraceCallNode{}, map[string]api.TraceCall{}
	for i, b := range x.Nodes {
		if name := boxName(t, b); b.Id != i || boxes[name].Rate != nil {
			t.Errorf("box %d is %d, %s", i, b.Id, name)
		}
		boxes[boxName(t, b)] = b
	}
	for _, c := range x.Calls {
		calls[boxName(t, x.Nodes[c.From])+">"+boxName(t, x.Nodes[c.To])] = c
	}
	return boxes, calls
}

func about(a, b float64) bool { return math.Abs(a-b) <= 1e-5*max(1, math.Abs(b)) }

// madeCalls counts by hand what the made-up requests of a time call: a judge apart from the server's rules, for these places alone.
func madeCalls(from, to int64, is func(region, name string) bool) (calls, failed map[string]int64, requests int) {
	calls, failed = map[string]int64{}, map[string]int64{}
	for sec := from / 1000 / 10 * 10; sec < to/1000; sec += 10 {
		tr, _ := tracegen.ByID(fmt.Sprintf("7ace000000000001%016x", sec))
		var steps []*tracegen.Span
		for sp := range tr.Spans {
			steps = append(steps, sp)
		}
		of := func(attrs []tracegen.Attr, key string) string {
			for _, a := range attrs {
				if a.Key == key {
					return a.Value.(string)
				}
			}
			return ""
		}
		if at := steps[0].Start / 1e6; at < from || at >= to || !is(of(steps[0].Res.Attrs, "cloud.region"), steps[0].Name) {
			continue
		}
		requests++
		place := map[string]string{}
		for _, s := range steps {
			place[s.ID] = strings.TrimPrefix(of(s.Res.Attrs, "service.name"), "made-up-")
		}
		for _, s := range steps {
			here, above := place[s.ID], place[s.Parent]
			name := ""
			if s.Parent != "" && here != above {
				name = above + ">" + here
			}
			for _, key := range []string{"db.system", "server.address", "messaging.system"} { // no step that has one of these is a call to a place
				if v := of(s.Attrs, key); v != "" {
					name = here + ">" + key + "=" + v
				}
			}
			if name != "" {
				calls[name]++
				if s.Status == pulsusdb.StatusFailed {
					failed[name]++
				}
			}
		}
	}
	return calls, failed, requests
}

// unit:calls: who calls whom, how often and with what luck, over the made-up requests; the boxes have the source's own numbers wherever it can count
// them, and else those of the sample. Asked again, less is read.
func TestTraceCalls(t *testing.T) {
	const seconds = float64(listTo-listFrom) / 1000
	for _, c := range []struct {
		name, query, extra string
		is                 func(region, name string) bool
		exact              string // the condition by which a search finds the calls of a box; "": they are the sample's
		reads, again       int
	}{
		{"all", firstSteps, "", func(string, string) bool { return true }, "true", 13, 12},
		{"all steps", `{ } | rate()`, "", func(string, string) bool { return true }, "true", 13, 12},
		{"a filter", firstSteps, `,"filters":[{"name":"cloud.region","value":"eu-west"}]`, func(r, _ string) bool { return r == "eu-west" }, "", 12, 11},
		{"a condition on whole requests", `{ rootName = "POST /checkout" }`, "", func(_, n string) bool { return n == "POST /checkout" }, `rootName = "POST /checkout"`, 12, 11},
		{"one kind of request", `{ nestedSetParent < 0 && name = "POST /checkout" }`, "", func(_, n string) bool { return n == "POST /checkout" }, "", 13, 12},
		{"requests with a step", `{ name = "charge card" }`, "", func(_, n string) bool { return n == "POST /checkout" }, "", 13, 12},
	} {
		fake, h := madeUp(t)
		body := callsBody(c.query, c.extra)
		x := ofList[api.TraceCallsResponse](t, h, "calls", body)
		if n := len(fake.Requests()); n != c.reads {
			t.Errorf("%s: %d reads", c.name, n)
		}
		again := ofList[api.TraceCallsResponse](t, h, "calls", body)
		if n := len(fake.Requests()) - c.reads; n != c.again {
			t.Errorf("%s, again: %d reads", c.name, n)
		}
		a, _ := json.Marshal(x)
		if b, _ := json.Marshal(again); string(a) != string(b) {
			t.Errorf("%s: the same requests gave two maps\n%s\n%s", c.name, a, b)
		}
		calls, failed, requests := madeCalls(listFrom, listTo, c.is)
		if x.Traces != requests || x.Completeness.Truncated || len(x.Completeness.Infos) != map[bool]int{true: 0, false: 1}[c.exact != ""] {
			t.Errorf("%s: %d traces of %d, %+v", c.name, x.Traces, requests, x.Completeness)
		}
		boxes, got := mapOf(t, x)
		if len(got) != len(calls) || len(calls) < 15 {
			t.Errorf("%s: %d kinds of call, want %d", c.name, len(got), len(calls))
		}
		for name, n := range calls {
			g := got[name]
			if g.Count == nil || *g.Count != n || g.Rate == nil || !about(float64(*g.Rate), float64(n)/seconds) || !about(float64(g.Failed), float64(failed[name])/float64(n)) {
				t.Errorf("%s, %s: %+v, want %d, %d failed", c.name, name, g, n, failed[name])
			}
			if waited := float32(1); g.Waited == nil || strings.Contains(name, "messaging") != (*g.Waited == 0) || *g.Waited != 0 && *g.Waited != waited {
				t.Errorf("%s, %s is waited for: %v", c.name, name, g.Waited)
			}
		}
		tiers := map[string]int{"edge": 0, "checkout": 1, "cart": 2, "pricing": 2, "payments": 2, "orders": 2, "inventory": 2, "fraud": 3, "db.system=redis": 3, "server.address=cards.example": 3}
		for name, b := range boxes {
			if want, ok := tiers[name]; b.Tier == nil || ok && *b.Tier != want {
				t.Errorf("%s: %s is at %v", c.name, name, b.Tier)
			}
			if !b.Recorded {
				if b.Sampled == nil || b.Usual != nil || b.P95Ns == nil {
					t.Errorf("%s: %+v", c.name, b)
				}
				continue
			}
			if (b.Sampled != nil) != (c.exact == "") || b.Usual == nil || b.Usual.Count == 0 || b.P95Ns == nil {
				t.Fatalf("%s: %+v", c.name, b)
			}
			if c.exact == "" {
				continue
			}
			q := `resource.service.name = "made-up-` + name + `" && (kind = server || nestedSetParent < 0) && ` + c.exact
			for _, n := range []struct {
				q      string
				got    float64
				before int64
			}{{q, float64(b.Count), 0}, {q + " && status = error", float64(b.Failed) * float64(b.Count), 0}, {q, float64(b.Usual.Count), dayMs},
				{q + " && status = error", float64(b.Usual.Failed) * float64(b.Usual.Count), dayMs}} {
				if want := matchedBy(t, h, "{ "+n.q+" }", listFrom-n.before, listTo-n.before); !about(n.got, float64(want)) {
					t.Errorf("%s: %s: %v, a search finds %d", c.name, n.q, n.got, want)
				}
			}
		}
	}
}

// callStep is a step of a made-up trace: its place, the one above it, and what else it says.
type callStep struct {
	place string
	under int // -1: none, -2: not received
	kind  string
	name  string
	attrs string // of the step: `key=value key=value`
	fail  bool
	took  int64
}

// callSource answers what the calls ask, about traces of these steps. It has weight times as many of each as it answers.
type callSource struct {
	traces  [][]callStep
	weight  int
	rows    string // more of the source's own numbers
	outside string // of the steps that send, for the comparison
	matched int    // steps of each trace, when not all are answered
	usual   bool   // the day before is like today; else nothing was then
	fail    func(q string) bool
}

func (c *callSource) steps(i int, q string) string {
	var out []string
	at := c.at(i)
	for k, s := range c.traces[i] {
		parent, status := "0000000000000000", "unset"
		if s.under >= 0 {
			parent = fmt.Sprintf("%016x", s.under+1)
		} else if s.under == -2 {
			parent = "00000000deadbeef"
		}
		if s.fail {
			status = "error"
		}
		attrs := []string{lbl("span:parentID", "stringValue", parent), lbl("kind", "stringValue", cmp.Or(s.kind, "internal")), lbl("status", "stringValue", status)}
		if s.place != "" {
			attrs = append(attrs, lbl("service.name", "stringValue", s.place))
		}
		for _, a := range strings.Fields(s.attrs) {
			if key, v, _ := strings.Cut(a, "="); strings.Contains(q, "span."+key) {
				attrs = append(attrs, lbl(key, "stringValue", v))
			}
		}
		out = append(out, fmt.Sprintf(`{"spanID":"%x","name":%q,"startTimeUnixNano":"%d","durationNanos":"%d","attributes":[%s]}`, k+1, cmp.Or(s.name, "step"), at*1e6, cmp.Or(s.took, int64(100-k))*1e6, strings.Join(attrs, ",")))
	}
	return strings.Join(out, ",")
}

func (c *callSource) at(i int) int64 {
	return listFrom + (listTo-listFrom)*int64(i)/int64(len(c.traces))
}

func (c *callSource) serve(w http.ResponseWriter, r *http.Request) {
	q := r.Form.Get("q")
	ms := func(key string) int64 { n, _ := strconv.ParseInt(r.Form.Get(key), 10, 64); return n / 1e6 }
	from, to := ms("start"), ms("end")
	today := to > listFrom
	switch {
	case c.fail != nil && c.fail(q):
		w.WriteHeader(http.StatusInternalServerError)
	case strings.Contains(q, "| compare("):
		writeJSONBody(w, `{"series":[`+c.outside+`]}`)
	case strings.Contains(q, "_over_time"):
		if !today && !c.usual {
			writeJSONBody(w, `{"series":[]}`)
			return
		}
		type row struct{ place, status string }
		n := map[row]int{}
		for _, tr := range c.traces {
			for _, s := range tr {
				if s.kind == "server" || s.kind == "consumer" || s.under == -1 {
					n[row{s.place, map[bool]string{true: "error", false: "unset"}[s.fail]}] += c.weight
				}
			}
		}
		var out []string
		for x, n := range n {
			labels := []string{lbl("resource.service.name", "stringValue", x.place)}
			if x.place == "" {
				labels = nil
			}
			if strings.Contains(q, "quantile") {
				if x.status == "unset" {
					out = append(out, series(0.5, append(labels, lbl("p", "doubleValue", 0.95))...))
				}
				continue
			}
			out = append(out, series(n, append(labels, lbl("status", "stringValue", x.status))...))
		}
		if c.rows != "" && !strings.Contains(q, "quantile") {
			out = append(out, c.rows)
		}
		writeJSONBody(w, `{"series":[`+strings.Join(out, ",")+`]}`)
	default:
		ids := idsIn.FindStringSubmatch(q)
		limit, _ := strconv.Atoi(r.Form.Get("limit"))
		var out []string
		for i := range c.traces {
			id := fmt.Sprintf("%032x", i+1)
			if ids != nil && !strings.Contains(ids[1], id) || ids == nil && (c.at(i) < from || c.at(i) >= to || len(out) == limit) {
				continue
			}
			steps, matched := "", 1
			if ids != nil {
				steps, matched = c.steps(i, q), max(c.matched, len(c.traces[i]))
			} else {
				steps = madeStep("01", "", c.at(i), 1)
			}
			out = append(out, fmt.Sprintf(`{"traceID":%q,"startTimeUnixNano":"%d","durationMs":100,"spanSets":[{"matched":%d,"spans":[%s]}]}`, id, c.at(i)*1e6, matched, steps))
		}
		writeJSONBody(w, `{"traces":[`+strings.Join(out, ",")+`]}`)
	}
}

// mapText writes a map as `a 0`, a box with its column, `a 0 +3/4` when 4 more calls may have been to it, of which 3 failed, and `a>b 3/4 0.5`, how many of the calls of the sample failed and how many there are a second.
func mapText(t *testing.T, x api.TraceCallsResponse) string {
	t.Helper()
	var out []string
	for _, b := range x.Nodes {
		tier := "-"
		if b.Tier != nil {
			tier = strconv.Itoa(*b.Tier)
		}
		more := "" // calls that may have been to it
		if b.Untold != nil {
			more = fmt.Sprintf(" +%.0f/%d", float64(b.Untold.Failed)*float64(b.Untold.Count), b.Untold.Count)
		}
		out = append(out, boxName(t, b)+" "+tier+more)
	}
	slices.Sort(out)
	boxes := len(out)
	for _, c := range x.Calls {
		rate := "-"
		if c.Rate != nil {
			rate = strconv.FormatFloat(float64(*c.Rate), 'g', 3, 32)
		}
		out = append(out, fmt.Sprintf("%s>%s %.0f/%d %s", boxName(t, x.Nodes[c.From]), boxName(t, x.Nodes[c.To]), float64(c.Failed)*float64(*c.Count), *c.Count, rate))
	}
	slices.Sort(out[boxes:])
	return strings.Join(out, ", ")
}

func mentions(xs []string, part string) bool {
	return slices.ContainsFunc(xs, func(s string) bool { return strings.Contains(s, part) })
}

// senders is what a comparison says of an attribute that steps which send have, by its texts, and others lack.
func senders(key string, texts ...string) string {
	meta := func(m string) string { return lbl("__meta_type", "stringValue", m) }
	out := []string{series(100, meta("selection_total"), lbl("kind", "stringValue", "nil")), series(300, meta("baseline_total"), lbl("kind", "stringValue", "nil")),
		series(90, meta("selection_total"), lbl("span."+key, "stringValue", "nil"))}
	for _, v := range texts {
		out = append(out, series(9, meta("selection"), lbl("span."+key, "stringValue", v)))
	}
	return strings.Join(out, ",")
}

// onBothSides is the same of one that the steps which are called have as often, with texts of their own.
func onBothSides(key string, texts ...string) string {
	meta := func(m string) string { return lbl("__meta_type", "stringValue", m) }
	var out []string
	for _, side := range []string{"selection_total", "baseline_total"} {
		out = append(out, series(100, meta(side), lbl("kind", "stringValue", "nil")), series(100, meta(side), lbl("span."+key, "stringValue", "nil")))
	}
	for _, v := range texts {
		for _, side := range []string{"selection", "baseline"} {
			out = append(out, series(100/len(texts), meta(side), lbl("span."+key, "stringValue", v)))
		}
	}
	return strings.Join(out, ",")
}

// What makes a map wrong if it isn't seen: rings, a service that is down, sides that are missing, attributes that say how and not whom, a sample that
// stands for more, a rare value.
func TestTraceCallsCases(t *testing.T) {
	repeat := func(n int, tr ...[]callStep) (out [][]callStep) {
		for range n {
			out = append(out, tr...)
		}
		return out
	}
	entry := callStep{place: "a", under: -1, kind: "server"}
	to := func(place, name, attrs string) []callStep { // a calls place, which answers
		return []callStep{entry, {place: "a", under: 0, kind: "client", name: name, attrs: attrs}, {place: place, under: 1, kind: "server"}}
	}
	lost := func(name, attrs string, fail bool) []callStep {
		return []callStep{entry, {place: "a", under: 0, kind: "client", name: name, attrs: attrs, fail: fail}}
	}
	inner := func(place, name string) []callStep { // the step that sends has another one between itself and who is called
		return []callStep{entry, {place: "a", under: 0, kind: "client", name: name}, {place: "a", under: 1}, {place: place, under: 2, kind: "server"}}
	}
	cat := func(all ...[][]callStep) [][]callStep { return slices.Concat(all...) }
	far := make([][]callStep, 250) // each to a host of its own
	for i := range far {
		far[i] = lost("POST", fmt.Sprintf("to=h%d", i), true)
	}
	withFail := func(tr []callStep) []callStep { // both sides
		tr[1].fail, tr[2].fail = true, true
		return tr
	}
	noCompare := func(q string) bool { return strings.Contains(q, "compare") }
	for _, c := range []struct {
		name  string
		src   callSource
		extra string
		want  string
		info  string // a part of what is said
		cut   string // a part of what is said to be missing
	}{
		{"a sample that stands for ten times as many", callSource{traces: repeat(36, to("b", "x", "")), weight: 10}, "", "a 0, b 1, a>b 0/36 0.1", "", ""},
		{"a ring", callSource{traces: append(repeat(9, []callStep{entry, {place: "b", under: 0, kind: "server"}}), []callStep{entry, {place: "b", under: 0, kind: "server"}, {place: "a", under: 1, kind: "server"}}), weight: 1}, "",
			"a 0, b 1, a>b 0/10 0.00278, b>a 0/1 0.000278", "", ""},
		{"itself", callSource{traces: repeat(9, to("a", "x", "")), weight: 1}, "", "a 0, a>a 0/9 0.0025", "", ""},
		{"named by what the caller says", callSource{traces: repeat(9, lost("GET", "to=bank", true), lost("GET", "to=post", false)), weight: 1, outside: senders("to", "bank", "post")}, "",
			"a 0, to=bank 1, to=post 1, a>to=bank 9/9 0.0025, a>to=post 0/9 0.0025", "", ""},
		{"nobody says where", callSource{traces: repeat(9, lost("GET", "", false)), weight: 1}, "", "? 1, a 0, a>? 0/9 0.0025", "9 calls have no step of who took them, and it isn't known who was called", ""},
		{"an attribute that says how and not whom", callSource{traces: repeat(9, to("b", "x", "how=GET"), to("c", "y", "how=GET"), lost("z", "how=GET", false), lost("z", "how=PUT", false)),
			weight: 1, outside: senders("how", "GET", "PUT")}, "", "? 1, a 0, b 1, c 1, a>? 0/18 0.005, a>b 0/9 0.0025, a>c 0/9 0.0025", "18 calls have no step", ""},
		{"a service that is down some of the time", callSource{traces: repeat(9, to("b", "call b", ""), lost("call b", "", true)), weight: 1}, "", "a 0, b 1, a>b 9/18 0.005", "9 calls have no step of who took them", ""},
		{"a service that is down, and what fails says why, as when it answered that it failed", callSource{traces: cat(repeat(19, to("b", "POST", "")), [][]callStep{withFail(to("b", "POST", "why=refused"))}, repeat(5, lost("POST", "why=timeout", true), lost("POST", "why=refused", true))), weight: 1, outside: senders("why", "timeout", "refused")}, "",
			"a 0, b 1, a>b 11/30 0.00833", "10 calls have no step of who took them", ""},
		{"what fails has a text that nobody is known to have been reached with", callSource{traces: cat(repeat(20, to("b", "POST", "")), repeat(10, lost("POST", "why=timeout", true))), weight: 1, outside: senders("why", "timeout")}, "",
			"? 1, a 0, b 1 +10/10, a>? 10/10 0.00278, a>b 0/20 0.00556", "it isn't known who was called", ""},
		{"a database is down, asked by the same name", callSource{traces: cat(repeat(20, to("b", "POST", "")), repeat(15, lost("POST", "base=orders", true))), weight: 1, outside: senders("base", "orders")}, "",
			"? 1, a 0, b 1 +15/15, a>? 15/15 0.00417, a>b 0/20 0.00556", "it isn't known who was called", ""},
		{"down, with an inner step between who sends and who is called", callSource{traces: cat(repeat(20, inner("b", "POST")), repeat(10, lost("POST", "", true))), weight: 1}, "",
			"a 0, b 1, a>b 10/30 0.00833", "10 calls have no step of who took them", ""},
		{"down for most of the time, by its address", callSource{traces: cat(repeat(5, to("b", "POST", "to=b.local:80")), repeat(30, lost("POST", "to=b.local:80", true))), weight: 1, outside: senders("to", "b.local:80")}, "",
			"a 0, b 1, a>b 30/35 0.00972", "30 calls have no step of who took them", ""},
		{"down for most of the time, by an address that isn't its name", callSource{traces: cat(repeat(10, to("b", "POST", "to=x1")), repeat(20, lost("POST", "to=x1", true))), weight: 1, outside: senders("to", "x1", "x2")}, "",
			"? 1, a 0, b 1 +20/20, a>? 20/20 0.00556, a>b 0/10 0.00278", "it isn't known who was called", ""},
		{"the same where the address tells two apart, and a text that says how it went", callSource{traces: cat(repeat(20, to("b", "POST", "to=x1 how=OK"), to("c", "POST", "to=x2 how=OK")), repeat(10, lost("POST", "to=x1 how=503", true))), weight: 1, outside: senders("to", "x1", "x2") + "," + senders("how", "OK", "503")}, "",
			"a 0, b 1, c 1, a>b 10/30 0.00833, a>c 0/20 0.00556", "10 calls have no step of who took them", ""},
		{"a text that says how it went, and nothing else", callSource{traces: cat(repeat(20, to("b", "POST", "how=OK")), repeat(10, lost("POST", "how=503", true))), weight: 1, outside: senders("how", "OK", "503")}, "",
			"? 1, a 0, b 1 +10/10, a>? 10/10 0.00278, a>b 0/20 0.00556", "it isn't known who was called", ""},
		{"one host for two, which a path tells apart", callSource{traces: cat(repeat(10, to("b", "POST", "to=x1"), to("c", "POST", "to=hub path=/c")), repeat(5, lost("POST", "to=hub path=/d", true))), weight: 1, outside: senders("to", "x1", "hub") + "," + senders("path", "/c", "/d")}, "",
			"? 1, a 0, b 1 +5/5, c 1 +5/5, a>? 5/5 0.00139, a>b 0/10 0.00278, a>c 0/10 0.00278", "it isn't known who was called", ""},
		{"a verb that tells places apart elsewhere tells nothing here", callSource{traces: cat(repeat(10, []callStep{entry, {place: "g", under: 0, kind: "server"}, {place: "g", under: 1, kind: "client", name: "call", attrs: "verb=PUT"}, {place: "b", under: 2, kind: "server"}, {place: "g", under: 1, kind: "client", name: "call", attrs: "verb=GET"}, {place: "c", under: 4, kind: "server"}}), repeat(15, lost("pay", "verb=GET", true))), weight: 1, outside: senders("verb", "GET", "PUT")}, "",
			"? 1, a 0, b 2, c 2 +15/15, g 1, a>? 15/15 0.00417, a>g 0/10 0.00278, g>b 0/10 0.00278, g>c 0/10 0.00278", "it isn't known who was called", ""},
		{"another name than those by which it answered", callSource{traces: cat(repeat(5, to("b", "GET", "to=x1"), to("c", "GET", "to=x2")), repeat(30, lost("PUT", "to=x1", true))), weight: 1, outside: senders("to", "x1", "x2")}, "",
			"? 1, a 0, b 1 +30/30, c 1, a>? 30/30 0.00833, a>b 0/5 0.00139, a>c 0/5 0.00139", "it isn't known who was called", ""},
		{"another one is down, more often asked than the one that is well", callSource{traces: cat(repeat(10, to("b", "POST", "")), repeat(30, lost("POST", "", true))), weight: 1}, "",
			"? 1, a 0, b 1 +30/30, a>? 30/30 0.00833, a>b 0/10 0.00278", "it isn't known who was called", ""},
		{"another one is down, and what names it couldn't be read", callSource{traces: cat(repeat(20, to("b", "POST", "to=b")), repeat(10, lost("POST", "to=bank", true))), weight: 1, fail: noCompare}, "",
			"? 1, a 0, b 1 +10/10, a>? 10/10 0.00278, a>b 0/20 0.00556", "it isn't known who was called", ""},
		{"another one is down, and the steps that are called have the name too", callSource{traces: cat(repeat(10, to("b", "POST", "to=b"), to("c", "POST", "to=c")), repeat(10, lost("POST", "to=bank", true))), weight: 1, outside: onBothSides("to", "b", "bank")}, "",
			"a 0, b 1, c 1, to=bank 1, a>b 0/10 0.00278, a>c 0/10 0.00278, a>to=bank 10/10 0.00278", "", ""},
		{"others are down, more than there are names held", callSource{traces: cat(repeat(300, to("b", "POST", "to=b")), far), weight: 1, outside: senders("to", "b", "h1")}, "",
			"? 1, a 0, b 1 +250/250, a>? 250/250 0.0694, a>b 0/300 0.0833", "it isn't known who was called", ""},
		{"another one is down that alone has a name", callSource{traces: cat(repeat(20, to("b", "POST", "")), repeat(10, lost("POST", "to=bank", true)), repeat(10, lost("POST", "to=post", false))), weight: 1, outside: senders("to", "bank", "post")}, "",
			"a 0, b 1, to=bank 1, to=post 1, a>b 0/20 0.00556, a>to=bank 10/10 0.00278, a>to=post 0/10 0.00278", "", ""},
		{"an address that never answered may be a new one of those who were asked by that name", callSource{traces: cat(repeat(10, to("b", "POST", "to=x1"), to("b", "POST", "to=x2"), to("c", "POST", "to=y1")), repeat(10, lost("POST", "to=x3", true))), weight: 1, outside: senders("to", "x1", "x2", "x3", "y1")}, "",
			"a 0, b 1 +10/10, c 1 +10/10, to=x3 1, a>b 0/20 0.00556, a>c 0/10 0.00278, a>to=x3 10/10 0.00278", "10 calls went only to where nobody ever answered, so those may have been to others; some may have been to b, c", ""},
		{"one that answered and records nothing is somebody else", callSource{traces: cat(repeat(10, to("b", "POST", "to=x1"), to("c", "POST", "to=y1"), lost("POST", "to=x3", false)), repeat(5, lost("POST", "to=x3", true))), weight: 1, outside: senders("to", "x1", "x3", "y1")}, "",
			"a 0, b 1, c 1, to=x3 1, a>b 0/10 0.00278, a>c 0/10 0.00278, a>to=x3 5/15 0.00417", "", ""},
		{"no box by a text when another one led to somebody", callSource{traces: cat(repeat(20, to("b", "POST", "to=x1 v=1"), to("c", "POST", "to=y1 v=2")), repeat(10, lost("POST", "to=x1 v=3", true))), weight: 1, outside: senders("to", "x1", "y1") + "," + senders("v", "1", "2", "3")}, "",
			"? 1, a 0, b 1 +10/10, c 1 +10/10, a>? 10/10 0.00278, a>b 0/20 0.00556, a>c 0/20 0.00556", "it isn't known who was called", ""},
		{"a name that was never answered, and a text that says how it went", callSource{traces: cat(repeat(10, to("b", "GET", "how=200"), to("b", "GET", "how=204"), lost("ask", "how=200", false)), repeat(10, lost("PUT", "how=503", true))), weight: 1, outside: senders("how", "200", "204", "503")}, "",
			"? 1, a 0, b 1 +0/10, a>? 10/20 0.00556, a>b 0/20 0.00556", "it isn't known who was called", ""},
		{"calls of one name to two places", callSource{traces: repeat(9, to("b", "GET", ""), to("c", "GET", ""), lost("GET", "", true)), weight: 1}, "", "? 1, a 0, b 1 +9/9, c 1 +9/9, a>? 9/9 0.0025, a>b 0/9 0.0025, a>c 0/9 0.0025", "9 of them failed; some may have been to b, c", ""},
		{"the name that was asked for goes first", callSource{traces: repeat(9, lost("GET", "to=bank path=/pay", false), lost("GET", "to=post", false)), weight: 1, outside: senders("to", "bank", "post")},
			`,"outside":{"scope":"span","key":"path"}`, "a 0, path=/pay 1, to=post 1, a>path=/pay 0/9 0.0025, a>to=post 0/9 0.0025", "", ""},
		{"steps without the attribute", callSource{traces: repeat(9, []callStep{entry, {under: 0, kind: "server"}}), weight: 1}, "", "a 0, none 1, a>none 0/9 0.0025", "", ""},
		{"a caller that wasn't received", callSource{traces: repeat(9, []callStep{entry, {place: "b", under: -2, kind: "server"}}), weight: 1}, "", "a 0, b 0", "9 calls were taken from steps that weren't received", ""},
		{"a value that no request of the sample had", callSource{traces: repeat(9, []callStep{entry}), weight: 1, rows: series(700, lbl("resource.service.name", "stringValue", "rare"), lbl("status", "stringValue", "error"))}, "", "a 0, rare -", "", ""},
		{"only a part of the steps", callSource{traces: repeat(9, to("b", "x", ""), lost("y", "", false)), weight: 1, matched: 150}, "", "a 0, b 1, a>b 0/9 0.0025", "18 traces have over 100 steps", ""},
		{"the source can't count", callSource{traces: repeat(9, to("b", "x", "")), weight: 1, fail: func(q string) bool { return strings.Contains(q, "_over_time") }}, "", "a 0, b 1, a>b 0/9 -", "", "couldn't count the calls"},
		{"what sends can't be compared", callSource{traces: repeat(9, lost("GET", "to=bank", false)), weight: 1, fail: func(q string) bool { return strings.Contains(q, "compare") }}, "", "? 1, a 0, a>? 0/9 0.0025", "what names those", ""},
	} {
		up := newLogUpstream(t, c.src.serve)
		h, _ := queryGateway(t, up.URL, pulsusdb.Options{})
		x := ofList[api.TraceCallsResponse](t, h, "calls", callsBody(`{ }`, c.extra))
		if got := mapText(t, x); got != c.want {
			t.Errorf("%s:\n%s, want\n%s", c.name, got, c.want)
		}
		if c.info != "" && !mentions(x.Completeness.Infos, c.info) || c.info == "" && len(x.Completeness.Infos) > 0 || x.Completeness.Truncated != (c.cut != "") || c.cut != "" && !mentions(x.Completeness.Warnings, c.cut) {
			t.Errorf("%s: %+v", c.name, x.Completeness)
		}
		for _, b := range x.Nodes {
			if b.Usual != nil {
				t.Errorf("%s: there is no day before, and %+v is usual", c.name, *b.Usual)
			}
			if name := boxName(t, b); name == "rare" && (b.Count != 700 || b.Failed != 1 || b.Sampled != nil) {
				t.Errorf("%s: %+v", c.name, b)
			}
		}
	}
}

// Reads that fail leave a smaller sample or nothing to compare with, and that is said; when all fail there is no answer.
func TestTraceCallsPart(t *testing.T) {
	var fail atomic.Int64
	var which atomic.Value
	which.Store("")
	up := proxied(t, func(w http.ResponseWriter, r *http.Request, next http.Handler) {
		q := r.Form.Get("q")
		start, _ := strconv.ParseInt(r.Form.Get("start"), 10, 64)
		kind := "search"
		switch {
		case strings.Contains(q, "| compare("):
			kind = "outside"
		case byIDs(q):
			kind = "steps"
		case strings.Contains(q, "_over_time"):
			kind = "numbers"
		}
		if start < (listFrom-dayMs/2)*1e6 {
			kind = "before"
		}
		if kind == which.Load() && fail.Add(-1) >= 0 {
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		next.ServeHTTP(w, r)
	})
	h, _ := queryGateway(t, up.URL, pulsusdb.Options{})
	some := `{ nestedSetParent < 0 && name = "POST /checkout" }`
	for _, c := range []struct {
		name, query, kind string
		n                 int64
		traces            func(n int) bool
		usual             bool
		say               string
	}{
		{"a part of the time", firstSteps, "search", 1, func(n int) bool { return n == 270 }, true, "part of the time"},
		{"a part of the steps", firstSteps, "steps", 1, func(n int) bool { return n == 260 || n == 300 }, true, "read of the steps failed"},
		{"the day before", firstSteps, "before", 1, func(n int) bool { return n == 360 }, false, "the day before"},
		{"the day before, as a sample", some, "before", 1, func(n int) bool { return n == 220 }, false, "the day before"},
	} {
		which.Store(c.kind)
		fail.Store(c.n)
		x := ofList[api.TraceCallsResponse](t, h, "calls", callsBody(c.query, ""))
		usual := slices.ContainsFunc(x.Nodes, func(b api.TraceCallNode) bool { return b.Usual != nil })
		if !c.traces(x.Traces) || usual != c.usual || !x.Completeness.Truncated || !mentions(x.Completeness.Warnings, c.say) {
			t.Errorf("%s: %d traces, usual: %t, %+v", c.name, x.Traces, usual, x.Completeness)
		}
	}
	for _, kind := range []string{"search", "steps"} {
		which.Store(kind)
		fail.Store(100)
		wantError(t, "all fail: "+kind, postJSON(h, listPath("calls", "demo"), callsBody(firstSteps, "")), 502, "unavailable", "-", "")
	}
	which.Store("")
	if x := ofList[api.TraceCallsResponse](t, h, "calls", callsBody(`{ name = "nothing" }`, "")); len(x.Nodes) != 0 || len(x.Calls) != 0 || x.Completeness.Truncated {
		t.Errorf("nothing found: %+v", x)
	}
	if x := ofList[api.TraceCallsResponse](t, h, "calls", strings.Replace(callsBody(firstSteps, ""), `"traces":1000`, `"traces":3`, 1)); x.Traces != 3 {
		t.Errorf("%d traces of 3", x.Traces)
	}
}

// 1,000 traces of 100 steps, each with a value of its own, or with a name of its own for what it calls: what is held stays small, at most 500 boxes
// come back, and it is said.
func TestTraceCallsMemory(t *testing.T) {
	if testing.Short() || raceOn {
		t.Skip("it measures")
	}
	for _, ownPlaces := range []bool{true, false} {
		var sent, n atomic.Int64
		long := strings.Repeat("v", 1000)
		meter := newLiveMeter(25)
		up := newLogUpstream(t, func(w http.ResponseWriter, r *http.Request) {
			q := r.Form.Get("q")
			if strings.Contains(q, "| compare(") {
				writeJSONBody(w, `{"series":[`+senders("to", "x", "y")+`]}`)
				return
			}
			if strings.Contains(q, "_over_time") {
				w.WriteHeader(http.StatusUnprocessableEntity)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			ids, steps := make([]string, 250), 1
			for i := range ids {
				ids[i] = fmt.Sprintf("%032x", n.Add(1))
			}
			if x := idsIn.FindStringSubmatch(q); x != nil {
				ids, steps = strings.Split(x[1], "|"), 100
			}
			_, _ = w.Write([]byte(`{"traces":[`))
			for i, id := range ids {
				_, _ = fmt.Fprintf(w, `%s{"traceID":%q,"startTimeUnixNano":"1767268800000000000","durationMs":5,"spanSets":[{"matched":%d,"spans":[`, strings.Repeat(",", min(1, i)), id, steps) //nolint:gosec // made-up numbers of a test
				for s := range steps {
					if s == steps/2 {
						meter.look()
					}
					own, place := strconv.FormatInt(n.Add(1), 10), "a"
					if ownPlaces {
						place = own + long
					}
					attrs := []string{lbl("to", "stringValue", own)}
					if strings.Contains(q, "service.name") {
						attrs = append(attrs, lbl("service.name", "stringValue", place))
					}
					step := madeStep(fmt.Sprintf("%x", s+1), strconv.Itoa(min(1, s)), listFrom, 5, attrs...) // all are below the first one
					step = strings.NewReplacer(`"internal"`, `"client"`, `"name":"step"`, `"name":"`+own+long+`"`).Replace(step)
					b, _ := fmt.Fprint(w, strings.Repeat(",", min(1, s))+step)
					sent.Add(int64(b))
				}
				_, _ = w.Write([]byte(`]}]}`))
			}
			_, _ = w.Write([]byte(`]}`))
		})
		h, _ := queryGateway(t, up.URL, pulsusdb.Options{})
		x := ofList[api.TraceCallsResponse](t, h, "calls", callsBody(`{ }`, ""))
		held := meter.held(t)
		t.Logf("%d MB answered by the source, at most %.1f MB live", sent.Load()>>20, float64(held)/(1<<20))
		if sent.Load() < 100<<20 || held > 40<<20 || x.Traces != 1000 {
			t.Errorf("%d bytes answered, %d live, %d traces", sent.Load(), held, x.Traces)
		}
		if ownPlaces && (len(x.Nodes) != 500 || !mentions(x.Completeness.Warnings, "very many values") || !mentions(x.Completeness.Warnings, "only the 500 values")) || !ownPlaces && len(x.Nodes) != 2 {
			t.Errorf("places of their own: %t: %d boxes, %+v", ownPlaces, len(x.Nodes), x.Completeness)
		}
	}
}

// The page asks for a first map of 100 traces, then for the whole one: that doesn't look for what names the calls again, which the source's clock
// doesn't change either; and neither answer stands for the other.
func TestTraceCallsFirst(t *testing.T) {
	fake, h := madeUp(t)
	ask := func(traces string, later int64) (api.TraceCallsResponse, int) {
		before := len(fake.Requests())
		x := ofList[api.TraceCallsResponse](t, h, "calls",
			fmt.Sprintf(`{"query":%q,"from":%d,"to":%d,"split":%s,"traces":%s}`, firstSteps, listFrom+later, listTo+later, byPlace, traces))
		n := 0
		for _, r := range fake.Requests()[before:] {
			if strings.Contains(r.Form.Get("q"), "compare(") {
				n++
			}
		}
		return x, n
	}
	edge := (listTo/splitsAge.Milliseconds()+1)*splitsAge.Milliseconds() - listTo
	first, n := ask("100", edge-1000)
	if first.Traces != 100 || n != 1 {
		t.Errorf("the first: %d traces, %d comparisons", first.Traces, n)
	}
	all, n := ask("1000", edge+1000)
	if all.Traces <= 100 || n != 0 {
		t.Errorf("the whole one: %d traces, %d comparisons", all.Traces, n)
	}
	a, _ := mapOf(t, first)
	b, _ := mapOf(t, all)
	for name, x := range a {
		if y := b[name]; x.Recorded && (x.Count == 0 || y.Count == 0) {
			t.Errorf("%s: %d calls, then %d", name, x.Count, y.Count)
		}
	}
}

// Three people who open the map at once get one run.
func TestTraceCallsShared(t *testing.T) {
	hold := make(chan struct{})
	up := proxied(t, func(w http.ResponseWriter, r *http.Request, next http.Handler) {
		<-hold
		next.ServeHTTP(w, r)
	})
	h, _ := queryGateway(t, up.URL, pulsusdb.Options{})
	var wg sync.WaitGroup
	for range 3 {
		wg.Go(func() {
			if rec := postJSON(h, listPath("calls", "demo"), callsBody(firstSteps, "")); rec.Code != 200 {
				t.Errorf("%d %s", rec.Code, rec.Body)
			}
		})
	}
	time.Sleep(100 * time.Millisecond)
	close(hold)
	wg.Wait()
	if n := len(up.requests()); n != 13 {
		t.Errorf("%d reads", n)
	}
}

// Conditions that not every step of the requests meets make the source's count one of some calls. What breaks them may begin late, as an incident does, or
// be in one place alone; so its numbers are taken only where a query can't leave out a step of its requests, and all others say that they are the sample's.
func TestTraceCallsConditions(t *testing.T) {
	_, h := madeUp(t)
	all := ofList[api.TraceCallsResponse](t, h, "calls", callsBody(firstSteps, ""))
	want, _ := mapOf(t, all)
	for _, c := range []struct {
		query, extra string
		exact, same  bool // the source's numbers; all requests have such a step
	}{
		{`{ status != error }`, "", false, true},
		{`{ duration < 2s }`, "", false, true},
		{`{ resource.service.name = "made-up-edge" }`, "", false, true},
		{`{ kind = server || nestedSetParent < 0 }`, "", false, true},
		{firstSteps, `,"filters":[{"name":"cloud.region","value":"eu-west"}]`, false, false},
		{`{ trace:duration > 1ms }`, "", true, true},
		{`{ nestedSetParent < 0 && (rootName =~ ".*" || traceDuration < 1h) }`, "", true, true},
		{`{ rootName = "POST /checkout" }`, "", true, false},
		{`{ rootName =~ ".*" && .cloud.region != "x" }`, "", false, true},
	} {
		x := ofList[api.TraceCallsResponse](t, h, "calls", callsBody(c.query, c.extra))
		if x.Traces == 0 || (x.Traces == all.Traces) != c.same || mentions(x.Completeness.Infos, "from the sample") == c.exact {
			t.Errorf("%s: %d traces of %d, %+v", c.query, x.Traces, all.Traces, x.Completeness)
		}
		for _, b := range x.Nodes {
			name := boxName(t, b)
			if b.Recorded && (b.Sampled == nil) != c.exact {
				t.Errorf("%s: %s is the sample's: %t", c.query, name, b.Sampled != nil)
			}
			if w := want[name]; c.same && b.Recorded &&
				(b.Count != w.Count || b.Failed != w.Failed || math.Abs(float64(*b.P95Ns)/float64(*w.P95Ns)-1) > 0.05 || !about(float64(*b.Rate), float64(*w.Rate))) {
				t.Errorf("%s: %s: %d calls, %.2f failed, p95 %d, %v a second; of all requests %d, %.2f, %d, %v", c.query, name, b.Count, b.Failed, *b.P95Ns, *b.Rate, w.Count, w.Failed, *w.P95Ns, *w.Rate)
			}
		}
	}
}
