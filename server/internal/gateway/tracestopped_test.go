package gateway

import (
	"encoding/json"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
)

// A source that does fewer jobs for a read than it planned has found a part. Neither the map of calls nor the slices of who held requests may look whole
// then, and nothing of it is kept.

func startsToday(r *http.Request) bool {
	ns, _ := strconv.ParseInt(r.Form.Get("start"), 10, 64)
	return ns >= (listFrom-dayMs/2)*1e6
}

func isSearch(r *http.Request) bool {
	return strings.HasSuffix(r.URL.Path, "/search") && !byIDs(r.Form.Get("q"))
}

func isSteps(r *http.Request) bool { return asks("| select(")(r) && byIDs(r.Form.Get("q")) }

func TestTraceCallsStopped(t *testing.T) {
	some := `{ nestedSetParent < 0 && name = "POST /checkout" }`
	numbers := asks("_over_time")
	for _, c := range []struct {
		name, query          string
		meant                func(r *http.Request) bool
		sampled, rate, usual bool // of the boxes: of the sample, with a rate, with a day before
	}{
		{"a search", firstSteps, func(r *http.Request) bool { return isSearch(r) && startsToday(r) }, false, true, true},
		{"steps", firstSteps, func(r *http.Request) bool { return isSteps(r) && startsToday(r) }, false, true, true},
		{"what names", firstSteps, asks("| compare("), false, true, true},
		{"the count", firstSteps, func(r *http.Request) bool { return asks("count_over_time")(r) && startsToday(r) }, true, false, true},
		{"the percentiles", firstSteps, func(r *http.Request) bool { return asks("quantile")(r) && startsToday(r) }, true, false, true},
		{"the day before", firstSteps, func(r *http.Request) bool { return numbers(r) && !startsToday(r) }, false, true, false},
		{"how many there are", some, numbers, true, false, true},
		{"the day before, as a sample", some, func(r *http.Request) bool { return isSearch(r) && !startsToday(r) }, true, true, false},
		{"the steps of the day before", some, func(r *http.Request) bool { return isSteps(r) && !startsToday(r) }, true, true, false},
	} {
		var ill atomic.Bool
		ill.Store(true)
		up := altered(t, func(r *http.Request) bool { return ill.Load() && c.meant(r) }, func(body map[string]any) {
			stop(body)
			if all, ok := body["series"].([]any); ok { // a tenth of each count
				for _, x := range all {
					s := x.(map[string]any)
					if n, ok := s["value"].(json.Number); ok {
						v, _ := n.Float64()
						s["value"] = v / 10
					}
				}
			}
		})
		h, _ := queryGateway(t, up.URL, pulsusdb.Options{})
		x := ofList[api.TraceCallsResponse](t, h, "calls", callsBody(c.query, ""))
		if !x.Completeness.Truncated || !mentions(x.Completeness.Warnings, "stopped early") && !mentions(x.Completeness.Warnings, "or to its end") {
			t.Errorf("%s: shown as complete: %+v", c.name, x.Completeness)
		}
		for _, b := range x.Nodes {
			if !b.Recorded {
				continue
			}
			if (b.Sampled != nil) != c.sampled || (b.Rate != nil) != c.rate || (b.Usual != nil) != c.usual {
				t.Errorf("%s: %s: sampled: %t, a rate: %t, a day before: %t", c.name, boxName(t, b), b.Sampled != nil, b.Rate != nil, b.Usual != nil)
			}
		}
		// Well again, it is as if nothing had been.
		ill.Store(false)
		x = ofList[api.TraceCallsResponse](t, h, "calls", callsBody(c.query, ""))
		fresh, _ := queryGateway(t, up.URL, pulsusdb.Options{})
		a, _ := json.Marshal(x)
		if b, _ := json.Marshal(ofList[api.TraceCallsResponse](t, fresh, "calls", callsBody(c.query, ""))); string(a) != string(b) {
			t.Errorf("%s: something of it was kept\n%s\n%s", c.name, a, b)
		}
	}
}

// Of a trace whose steps may be a part nothing is said of calls that nobody took: whoever took them may be what is missing.
func TestTraceCallsStoppedSteps(t *testing.T) {
	src := callSource{weight: 1, traces: [][]callStep{{{place: "a", under: -1, kind: "server"}, {place: "a", under: 0, kind: "client", fail: true}}}}
	up := newLogUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		if !isSteps(r) {
			src.serve(w, r)
			return
		}
		writeJSONBody(w, `{"metrics":{"completedJobs":1,"totalJobs":2},`+strings.TrimPrefix(saidBy(src.serve, r), "{"))
	})
	h, _ := queryGateway(t, up.URL, pulsusdb.Options{})
	if x := ofList[api.TraceCallsResponse](t, h, "calls", callsBody(`{ }`, "")); mapText(t, x) != "a 0" || !x.Completeness.Truncated {
		t.Errorf("%s, %+v", mapText(t, x), x.Completeness)
	}
}

func TestTraceHeldRangeStopped(t *testing.T) {
	for name, meant := range map[string]func(r *http.Request) bool{"searches": isSearch, "steps": isSteps} {
		var ill atomic.Bool
		ill.Store(true)
		up := altered(t, func(r *http.Request) bool { return ill.Load() && meant(r) }, func(body map[string]any) {
			stop(body)
			if found, _ := body["traces"].([]any); len(found) > 2 {
				body["traces"] = found[:2]
			}
		})
		_, _, ask := clocked(t, up, listTo+3_600_000)
		body := slicedBody(firstSteps, listFrom, listTo, 12, "")
		x := ask(body)
		if !x.Completeness.Truncated || !mentions(x.Completeness.Warnings, "stopped early") {
			t.Errorf("%s: shown as complete: %+v", name, x.Completeness)
		}
		if name == "steps" && slices.ContainsFunc(x.Slices, func(s api.TraceHeldSlice) bool { return s.Traces > 0 && (s.About == nil || *s.About != s.Traces) }) {
			t.Errorf("traces that may be parts aren't marked: %+v", x.Slices)
		}
		ill.Store(false)
		up.reset()
		x = ask(body)
		if at, _ := searches(up); len(at) != 12 || x.Completeness.Truncated {
			t.Errorf("%s: %d of 12 slices were read again, %+v", name, len(at), x.Completeness)
		}
		for _, s := range x.Slices {
			if s.Traces != 20 {
				t.Errorf("%s: a slice of %d traces", name, s.Traces)
			}
		}
		up.reset()
		if ask(body); len(up.requests()) != 0 {
			t.Errorf("%s: what was read whole isn't kept: %d reads", name, len(up.requests()))
		}
	}
}

// A trace that the search found and whose steps aren't there any more: the slice is no whole one.
func TestTraceHeldRangeUnfound(t *testing.T) {
	var ill atomic.Bool
	ill.Store(true)
	up := altered(t, func(r *http.Request) bool { return ill.Load() && isSteps(r) }, func(body map[string]any) { body["traces"] = []any{} })
	_, _, ask := clocked(t, up, listTo+3_600_000)
	body := slicedBody(firstSteps, listFrom, listTo, 12, "")
	if x := ask(body); !mentions(x.Completeness.Infos, "weren't found again") {
		t.Errorf("%+v", x.Completeness)
	}
	ill.Store(false)
	if x := ask(body); x.Slices[0].Traces != 20 {
		t.Errorf("an empty slice is kept: %+v", x.Slices[0])
	}
}
