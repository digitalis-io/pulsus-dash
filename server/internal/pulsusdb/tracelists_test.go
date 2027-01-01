package pulsusdb

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/tracefacts"
)

func numbersOf(t *testing.T, body string) ([]TraceNumber, Completeness, error) {
	t.Helper()
	u := newUpstream(t, answer(200, body, "X-Pulsus-Query-Id", "q-1"))
	return New(Options{}).TraceNumbers(ctxWithin(t, 10*time.Second), rcFor(testBinding(u.URL)), TraceNumbersQuery{Query: "{ } | count_over_time() by (span.a)", StartNs: 1, EndNs: 2})
}

// unit:trace-groups: labels are read by their keys with their types, in the form of the source's answers of 2026-12-31.
func TestTraceNumbers(t *testing.T) {
	ns, c, err := numbersOf(t, `{"series":[
		{"labels":[{"key":"span.a","value":{"stringValue":"1"}},{"key":"kind","value":{"stringValue":"client"}}],"value":69.0},
		{"labels":[{"key":"span.a","value":{"intValue":"1"}}],"value":3},
		{"labels":[{"key":"span.a","value":{"boolValue":false}},{"key":"p","value":{"doubleValue":0.95}}]},
		{"labels":[{"key":"span.a","value":{"arrayValue":{"values":[]}}}],"value":7},
		{"labels":[],"value":"NaN"}
	],"metrics":{"completedJobs":1,"totalJobs":1}}`)
	if err != nil {
		t.Fatal(err)
	}
	got := []string{}
	for _, n := range ns {
		v, ok := n.Label(named("span.a"))
		got = append(got, fmt.Sprint(v.Type, " ", v.Value, " ", ok, " ", n.Value, " ", n.Has))
	}
	want := []string{"string 1 true 69 true", "int 1 true 3 true", "bool false true 0 false", "  false 0 false"}
	if !slices.Equal(got, want) {
		t.Fatalf("%q\nwant %q", got, want)
	}
	if ns[0].Labels[1].Type != "keyword" || !c.Truncated || !slices.Equal(c.Warnings, []string{noGroup}) || c.QueryID != "q-1" {
		t.Errorf("%+v %+v", ns[0].Labels, c)
	}
	for name, body := range map[string]string{"no object": `[]`, "a word as number": `{"series":[{"labels":[],"value":{}}]}`, "more behind it": `{"series":[]} {}`, "half": `{"series":[`} {
		if _, _, err := numbersOf(t, body); kindOf(err) != KindProtocol {
			t.Errorf("%s: %v", name, err)
		}
	}
	if _, c, err := numbersOf(t, `{"series":[],"metrics":{"completedJobs":1,"totalJobs":3}}`); err != nil || !c.Truncated {
		t.Errorf("a count that stopped: %+v %v", c, err)
	}
	if _, _, err := numbersOf(t, `{"series":[{"labels":[{"key":"a","value":{"stringValue":"`+strings.Repeat("x", maxNumbersBody)+`"}}]}]}`); kindOf(err) != KindTooBroad {
		t.Errorf("a body over the limit: %v", err)
	}
}

func named(key string) func(string) bool { return func(k string) bool { return k == key } }

const stepsID = "a2cff4fd902ec807db3dc1d308a50487"

func stepsOf(t *testing.T, body string, as ...func(string) bool) (out []StepsOf, err error) {
	t.Helper()
	u := newUpstream(t, answer(200, body))
	_, err = New(Options{}).TraceSteps(ctxWithin(t, 10*time.Second), rcFor(testBinding(u.URL)), TraceStepsQuery{Query: "{ }", Traces: 1, Attributes: as, StartNs: 1, EndNs: 2}, func(x *StepsOf) {
		c := *x
		c.Steps = nil
		for _, s := range x.Steps { // what each gets is written over
			s.Values = slices.Clone(s.Values)
			c.Steps = append(c.Steps, s)
		}
		out = append(out, c)
	})
	return out, err
}

func aStep(id, parent, kind, more string) string {
	return `{"attributes":[{"key":"span:parentID","value":{"stringValue":"` + parent + `"}},{"key":"kind","value":{"stringValue":"` + kind + `"}},{"key":"status","value":{"stringValue":"error"}}` + more +
		`],"durationNanos":"11403835","name":"GET /x","spanID":"` + id + `","startTimeUnixNano":"1798754980406000000"}`
}

func aTrace(matched int, steps ...string) string {
	return fmt.Sprintf(`{"durationMs":11,"rootServiceName":"x","rootTraceName":"GET","spanSets":[{"matched":%d,"spans":[%s]}],"startTimeUnixNano":"1798754980406000000","traceID":"%s"}`, matched, strings.Join(steps, ","), stepsID)
}

// unit:trace-steps: a search by ids gives what the path is worked out from, each trace as soon as it is there.
func TestTraceSteps(t *testing.T) {
	none := "0000000000000000"
	as := []func(string) bool{named("a"), named("kind"), func(string) bool { return false }}
	got, err := stepsOf(t, `{"traces":[`+aTrace(3,
		aStep("cb32a6310e0d2bcd", none, "server", `,{"key":"a","value":{"intValue":"200"}},{"key":"kind","value":{"stringValue":"own"}}`),
		aStep("01", "cb32a6310e0d2bcd", "client", `,{"key":"a","value":{"stringValue":"nil"}}`),
		aStep("02", "", "odd", `,{"key":"a","value":{"arrayValue":{"values":[]}}}`))+`,`+aTrace(1, aStep("03", none, "internal", ""))+`],"metrics":{}}`, as...)
	if err != nil || len(got) != 2 {
		t.Fatalf("%+v %v", got, err)
	}
	tr := got[0]
	if tr.ID != stepsID || tr.StartNs != 1798754980406000000 || tr.DurationMs != 11 || tr.Matched != 3 || len(tr.Steps) != 3 {
		t.Fatalf("%+v", tr)
	}
	a, b, c := tr.Steps[0], tr.Steps[1], tr.Steps[2]
	if a.ID != 0xcb32a6310e0d2bcd || a.Parent != 0 || a.Kind != 2 || a.Status != StatusFailed || a.Name != "GET /x" || a.Start != 1798754980406000000 || a.End != a.Start+11403835 {
		t.Errorf("%+v", a)
	}
	if b.Parent != a.ID || b.Kind != 3 || c.Parent != 0 || c.Kind != 0 {
		t.Errorf("%+v %+v", b, c)
	}
	for i, want := range [][]TraceValue{{{"int", "200"}, {"string", "own"}, {}}, {{"string", "nil"}, {}, {}}, {{ListValue, ""}, {}, {}}} {
		if !slices.Equal(tr.Steps[i].Values, want) {
			t.Errorf("step %d: %+v, want %+v", i, tr.Steps[i].Values, want)
		}
	}
	if v := got[1].Steps[0].Values; !slices.Equal(v, make([]TraceValue, 3)) {
		t.Errorf("a step has the values of the trace before: %+v", v)
	}
	many := make([]string, 101)
	for i := range many {
		many[i] = aStep(fmt.Sprintf("%x", i+1), none, "server", "")
	}
	for name, body := range map[string]string{
		"an attribute that wasn't asked for": aTrace(1, aStep("01", none, "server", `,{"key":"b","value":{"stringValue":"x"}}`)),
		"no kind":                            aTrace(1, `{"attributes":[{"key":"span:parentID","value":{"stringValue":"01"}}],"spanID":"02","startTimeUnixNano":"5"}`),
		"more steps than asked for":          aTrace(101, many...),
		"no trace id":                        `{"spanSets":[]}`,
	} {
		if _, err := stepsOf(t, `{"traces":[`+body+`]}`, as[0]); kindOf(err) != KindProtocol {
			t.Errorf("%s: %v", name, err)
		}
	}
}

// A step without an id, without a beginning, or whose end is beyond all time is left out and counted; those beside it are as they were.
func TestTraceStepsUnusable(t *testing.T) {
	const none, began = "0000000000000000", `"startTimeUnixNano":"1798754980406000000"`
	value := func(v string) string { return `,{"key":"a","value":{"stringValue":"` + v + `"}}` }
	start := func(with string) string {
		return strings.Replace(aStep("05", none, "server", value("x")), began, with, 1)
	}
	got, err := stepsOf(t, `{"traces":[`+aTrace(7, aStep("01", none, "server", value("one")), aStep(none, "01", "server", value("x")), aStep("", "01", "server", value("x")), start(`"startTimeUnixNano":"0"`),
		start(`"kept":1`), start(`"startTimeUnixNano":"9223372036854775807"`), aStep("02", "01", "client", ""))+`,`+aTrace(1, aStep(none, none, "server", ""))+`,`+aTrace(1, aStep("03", none, "server", ""))+`]}`, named("a"))
	if err != nil || len(got) != 3 {
		t.Fatalf("%d traces, %v", len(got), err)
	}
	x := got[0]
	if x.Unusable != 5 || len(x.Steps) != 2 || x.Steps[0].ID != 1 || x.Steps[0].Values[0].Value != "one" || x.Steps[1].ID != 2 || x.Steps[1].Values[0] != (TraceValue{}) {
		t.Errorf("%+v", x)
	}
	if got[1].Unusable != 1 || len(got[1].Steps) != 0 || got[2].Unusable != 0 || len(got[2].Steps) != 1 {
		t.Errorf("the next ones: %+v", got[1:])
	}
	many := make([]string, 101)
	for i := range many {
		many[i] = aStep(none, none, "server", "")
	}
	if _, err := stepsOf(t, `{"traces":[`+aTrace(101, many...)+`]}`, named("a")); kindOf(err) != KindProtocol {
		t.Errorf("more than were asked for: %v", err)
	}
}

// An id that is none makes a step that can't be used, and a parent that is none one that wasn't received, as on the page of one trace.
func TestTraceStepsNoIDs(t *testing.T) {
	got, err := stepsOf(t, `{"traces":[`+aTrace(3, aStep("01", "0000000000000000", "server", ""), aStep("xyz", "01", "server", ""), aStep("02", "AAECAwQFBgc=", "server", ""))+`,`+aTrace(1, aStep("03", "01", "client", ""))+`]}`)
	if err != nil || len(got) != 2 {
		t.Fatalf("%d traces, %v", len(got), err)
	}
	if x := got[0]; x.Unusable != 1 || len(x.Steps) != 2 || x.Steps[0].Flags != 0 || x.Steps[1].ID != 2 || x.Steps[1].Parent != 0 || x.Steps[1].Flags != tracefacts.Orphan {
		t.Errorf("%+v", x)
	}
	if x := got[1].Steps[0]; x.Flags != 0 || x.Parent != 1 {
		t.Errorf("the next one: %+v", x)
	}
}

// A search by ids that stopped early says so, wherever in the answer that stands.
func TestTraceStepsStopped(t *testing.T) {
	for _, c := range []struct {
		body    string
		stopped bool
	}{{`{"traces":[],"metrics":{"completedJobs":1,"totalJobs":3}}`, true}, {`{"metrics":{"completedJobs":1,"totalJobs":3},"traces":[]}`, true},
		{`{"traces":[],"metrics":{"completedJobs":3,"totalJobs":3}}`, false}, {`{"traces":[]}`, false}} {
		u := newUpstream(t, answer(200, c.body))
		comp, err := New(Options{}).TraceSteps(ctxWithin(t, 10*time.Second), rcFor(testBinding(u.URL)), TraceStepsQuery{Query: "{ }", Traces: 1, StartNs: 1, EndNs: 2}, func(*StepsOf) {})
		if err != nil || comp.Stopped != c.stopped || comp.Truncated != c.stopped || (len(comp.Warnings) == 1) != c.stopped {
			t.Errorf("%s: %+v %v", c.body, comp, err)
		}
	}
}

// Whoever has gone ends the read, and its place is free.
func TestTraceListsCancel(t *testing.T) {
	began := make(chan struct{}, 1)
	u := newUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"traces":[`)
		_ = http.NewResponseController(w).Flush()
		began <- struct{}{}
		<-r.Context().Done()
	})
	c := New(Options{TenantConcurrency: 1})
	for range 2 {
		ctx, cancel := context.WithCancel(ctxWithin(t, 10*time.Second))
		go func() { <-began; cancel() }()
		if _, err := c.TraceSteps(ctx, rcFor(testBinding(u.URL)), TraceStepsQuery{Query: "{ }", Traces: 1, StartNs: 1, EndNs: 2}, func(*StepsOf) {}); kindOf(err) == KindBusy || err == nil {
			t.Errorf("%v", err)
		}
		cancel()
	}
}

// A value of a trace that was read whole is the one that a search answers.
func TestWholeValue(t *testing.T) {
	for _, c := range []struct {
		typ  byte
		text string
		want TraceValue
	}{{'s', "a", TraceValue{"string", "a"}}, {'i', "5", TraceValue{"int", "5"}}, {'d', "0.5", TraceValue{"float", "0.5"}}, {'b', "true", TraceValue{"bool", "true"}},
		{'x', "[1]", TraceValue{Type: ListValue}}, {'s', strings.Repeat("x", 4096), TraceValue{"string", strings.Repeat("x", 4096)}}, {'s', strings.Repeat("x", 4096) + "…", TraceValue{Type: ListValue}}} {
		if got := WholeValue(c.typ, []byte(c.text)); got != c.want {
			t.Errorf("%c %.20s: %.40v", c.typ, c.text, got)
		}
	}
	if KindWord(2) != "server" || KindWord(9) != "unspecified" || StatusWord(2) != "error" {
		t.Error("the words of kinds and states")
	}
}
