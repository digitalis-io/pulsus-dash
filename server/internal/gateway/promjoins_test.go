package gateway

import (
	"fmt"
	"slices"
	"strconv"
	"strings"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
)

func joinOf(j api.PromJoin) string {
	brings := "?"
	if j.Brings != nil {
		brings = strings.Join(*j.Brings, ",")
	}
	return fmt.Sprintf("%s on(%s) %d/%d %s dropped(%s) differ(%s) brings(%s)", j.Metric, strings.Join(j.On, ","), j.Paired, j.Left, j.Many, strings.Join(j.Dropped, ","),
		strings.Join(j.Differ, ","), brings)
}

func (v *promVisit) joins(matchers, more string) string {
	v.t.Helper()
	return strings.Join(slices.Collect(func(yield func(string) bool) {
		for _, j := range askProm[api.PromJoinsResponse](v, joinsPath, sel(matchers, `,"metric":"a"`+more)).Joins {
			if !yield(joinOf(j)) {
				return
			}
		}
	}), "\n")
}

const withB = `,"with":{"metric":"b_info"}`

// itest:prom-joins (T07-037): a label is never left out to pair more series.
func TestPromJoins(t *testing.T) {
	for n, sixth := range map[string][]string{"one value under that q": {"n1"}, "two": {"n1", "n2"}} {
		t.Run(n, func(t *testing.T) {
			src := &promSource{}
			for i := range 6 {
				src.add("a", "p", strconv.Itoa(i), "q", "1", "j", "scraper-a")
			}
			for i := range 5 {
				src.add("b_info", "p", strconv.Itoa(i), "q", "1", "j", "scraper-b", "n", sixth[i%len(sixth)])
			}
			v := visitProm(t, src, pulsusdb.Options{})
			const want = "b_info on(p,q) 5/6 none dropped() differ(j) brings(j,n)"
			if got := v.joins("", ""); got != want {
				t.Errorf("%s, want %s", got, want)
			}
			if got := v.joins("", withB); got != want {
				t.Errorf("%s, want %s", got, want)
			}
			out := askProm[api.PromJoinsResponse](v, joinsPath, sel("", `,"metric":"a"`)).Joins[0]
			if fmt.Sprint(out.Shared) != "[{5 p 6 5} {1 q 1 1}]" {
				t.Errorf("%+v", out.Shared)
			}
		})
	}
}

// lender is 40 series of a, each with a p and a c of its own, and as many of b_info, which has one single c: that of a's first.
func lender() *promSource {
	src := &promSource{}
	for i := range 40 {
		src.add("a", "p", fmt.Sprint("p", i), "c", fmt.Sprint("c", i))
		src.add("b_info", "p", fmt.Sprint("p", i), "c", "c0", "n", fmt.Sprint("n", i%3))
	}
	return src
}

// itest:prom-joins, dropped and kept: all conditions have to hold, each by itself.
func TestPromJoinsDropOnlyAnAddress(t *testing.T) {
	change := func(src *promSource, metric string, i int, label, value string) {
		n := 0
		for _, x := range src.series {
			if x["__name__"] == metric {
				if n == i {
					x[label] = value
				}
				n++
			}
		}
	}
	for _, c := range []struct {
		name   string
		change func(*promSource)
		more   string
		want   string
	}{
		{"the address of the lender", func(*promSource) {}, "", "b_info on(p) 40/40 none dropped(c) differ() brings(c,n)"},
		{"… named", func(*promSource) {}, withB, "b_info on(p) 40/40 none dropped(c) differ() brings(c,n)"},
		{"two values on the lending side", func(s *promSource) { change(s, "b_info", 1, "c", "c1") }, "", "b_info on(c,p) 2/40 none dropped() differ() brings(n)"},
		{"one value, and one series without it", func(s *promSource) { change(s, "b_info", 1, "c", "") }, "", "b_info on(c,p) 1/40 none dropped() differ() brings(n)"},
		{"a tenth of the series has it", func(s *promSource) {
			for i := range 4 {
				change(s, "a", i, "c", "c0")
			}
		}, "", "b_info on(c,p) 4/40 none dropped() differ() brings(n)"},
		{"nothing else that has two values in common stays", func(s *promSource) {
			for _, x := range s.series {
				x["p"] = "same"
			}
		}, withB, "b_info on(c,p) 1/40 right dropped() differ() brings()"},
		{"a pair gets two values of what it lends", func(s *promSource) { s.add("b_info", "p", "p7", "c", "c0", "n", "other") }, "", "b_info on(c,p) 1/40 none dropped() differ() brings(n)"},
		{"many to one gets many to many", func(s *promSource) {
			s.add("b_info", "p", "p7", "c", "c0", "n", "other").add("a", "p", "p7", "c", "more").add("a", "p", "p0", "c", "c0", "z", "1")
		}, withB, "b_info on(c,p) 2/42 left dropped() differ() brings(n)"},
		{"one to one gets many to one", func(s *promSource) { s.add("a", "p", "p7", "c", "more") }, withB, "b_info on(c,p) 1/41 none dropped() differ() brings(n)"},
		{"… which is as it should be for a lender", func(s *promSource) { s.add("a", "p", "p7", "c", "more") }, "", "b_info on(p) 41/41 left dropped(c) differ() brings(c,n)"},
	} {
		t.Run(c.name, func(t *testing.T) {
			src := lender()
			c.change(src)
			if got := visitProm(t, src, pulsusdb.Options{}).joins("", c.more); got != c.want {
				t.Errorf("%s, want\n%s", got, c.want)
			}
		})
	}
}

// itest:prom-joins-few-lenders: a build-info metric of three agents, all of one version, and the containers of a whole estate.
// Only the agents' own have a partner. If the labels that tell containers apart went, all would be given the agents' version.
func TestPromJoinsFewLenders(t *testing.T) {
	for _, n := range []int{40, 688} {
		for name, container := range map[string]func(i int) string{
			"containers of their own names": func(i int) string { return fmt.Sprint("agent", i) },
			"containers of one name":        func(int) string { return "agent" }, // one value on the lending side, and little reach
		} {
			t.Run(fmt.Sprint(n, " ", name), func(t *testing.T) {
				src := &promSource{}
				for i := range n {
					ls := []string{"namespace", fmt.Sprint("ns", i), "pod", fmt.Sprint("pod", i), "container", fmt.Sprint("c", i), "monitor", "m", "replica", "r"}
					if i < 3 {
						ls[5] = container(i)
						src.add("b_info", append(slices.Clone(ls), "version", "v1", "revision", "abc")...)
					}
					src.add("a", ls...)
				}
				v := visitProm(t, src, pulsusdb.Options{})
				want := fmt.Sprintf("b_info on(container,monitor,namespace,pod,replica) 3/%d none dropped() differ() brings(revision,version)", n)
				for _, more := range []string{"", withB} {
					if got := v.joins("", more); got != want {
						t.Errorf("%s: %s, want\n%s", more, got, want)
					}
				}
			})
		}
	}
}

// itest:prom-joins, with: an entry always comes back, whatever is wrong with the pair.
func TestPromJoinsWithAlwaysAnswers(t *testing.T) {
	for _, c := range []struct {
		name, matchers, more, want string
		src                        *promSource
	}{
		{"many to many", "", `,"with":{"metric":"b"}`, "b on(p) 2/2 both dropped() differ() brings()",
			(&promSource{}).add("a", "p", "1", "x", "1").add("a", "p", "1", "x", "2").add("b", "p", "1", "y", "1").add("b", "p", "1", "y", "2")},
		{"no value in common", "", `,"with":{"metric":"b"}`, "b on() 0/1 none dropped() differ(p) brings()", (&promSource{}).add("a", "p", "1").add("b", "p", "2")},
		{"no label in common", "", `,"with":{"metric":"b"}`, "b on() 0/1 none dropped() differ() brings()", (&promSource{}).add("a", "p", "1").add("b", "q", "2")},
		{"there is no such metric", "", `,"with":{"metric":"b"}`, "b on() 0/1 none dropped() differ() brings()", (&promSource{}).add("a", "p", "1")},
		{"nor the one on the left", "", `,"with":{"metric":"b"}`, "b on() 0/0 none dropped() differ() brings()", (&promSource{}).add("b", "p", "1")},
		{"matchers leave nothing", `{"label":"p","op":"=","value":"3"}`, `,"with":{"metric":"b"}`, "b on() 0/0 none dropped() differ() brings()", (&promSource{}).add("a", "p", "1").add("b", "p", "1")},
		{"the metric itself", "", `,"with":{"metric":"a"}`, "a on(p) 1/1 none dropped() differ() brings()", (&promSource{}).add("a", "p", "1")},
	} {
		t.Run(c.name, func(t *testing.T) {
			if got := visitProm(t, c.src, pulsusdb.Options{}).joins(c.matchers, c.more); got != c.want {
				t.Errorf("%s, want\n%s", got, c.want)
			}
		})
	}
}

// itest:prom-joins, not offered: what doesn't pair, and what would give a pair two values. The lenders are one read, and kept.
func TestPromJoinsOffers(t *testing.T) {
	src := &promSource{}
	for i := range 6 {
		p := strconv.Itoa(i)
		src.add("a", "p", p, "x", "1").add("all_info", "p", p, "n", p)
		if i < 4 {
			src.add("some_info", "p", p, "n", p)
		}
		src.add("twice_info", "p", p, "n", "1").add("twice_info", "p", p, "n", "2").add("nothing_new_info", "p", p).add("not_one", "p", p, "n", p).add("other", "p", p)
	}
	// Of one agent, whose own labels nobody shares; what is left only says who gathered the series.
	for _, x := range src.series {
		if n := x["__name__"]; n == "a" || n == "all_info" {
			x["job"], x["monitor"] = n, "m"
		}
	}
	src.add("agent_info", "job", "agent", "monitor", "m", "pod", "agent-1").add("agent_info", "job", "agent", "monitor", "m", "pod", "agent-1", "library", "x")
	src.add("elsewhere_info", "p", "far", "n", "1").add("unrelated_info", "z", "1")
	src.counts = map[string]int{"large_info": 1001}
	v := visitProm(t, src, pulsusdb.Options{})
	const want = "all_info on(monitor,p) 6/6 none dropped() differ(job) brings(job,n)\nsome_info on(p) 4/6 none dropped() differ() brings(n)"
	if got := v.joins("", ""); got != want {
		t.Errorf("%s, want\n%s", got, want)
	}
	reads := 0
	for _, r := range v.u.requests() {
		if ms := r.Form["match[]"]; r.Path == seriesCall && len(ms) > 1 {
			reads++
			if slices.Contains(ms, `{__name__="large_info"}`) || slices.Contains(ms, `{__name__="not_one"}`) || len(ms) != 7 {
				t.Errorf("%v", ms)
			}
		}
	}
	if n := len(v.calls()); reads != 1 || n != 3 {
		t.Errorf("%d reads of lenders, %v", reads, v.calls())
	}
	v.u.reset()
	if got := askProm[api.PromJoinsResponse](v, joinsPath, sel("", `,"metric":"other","limit":1`)); len(got.Joins) != 1 || !got.Completeness.Truncated {
		t.Errorf("%+v", got)
	}
	if n := v.calls(); len(n) != 1 {
		t.Errorf("another metric: %v", n)
	}
	v.later(infoAge - 1e9)
	v.u.reset()
	v.joins("", "")
	if n := len(v.calls()); n != 1 { // the table of a is older than five minutes
		t.Errorf("%v", v.calls())
	}
	// Matchers narrow the left side, filters both.
	if got := v.joins(`{"label":"p","op":"=~","value":"4|5"}`, ""); got != "all_info on(monitor,p) 2/2 none dropped() differ(job) brings(job,n)" {
		t.Error(got)
	}
	if got := v.joins("", `,"filters":[{"name":"p","value":"1"}]`); got != "all_info on(monitor,p) 1/1 none dropped() differ(job) brings(job,n)\nsome_info on(p) 1/1 none dropped() differ() brings(n)" {
		t.Error(got)
	}
}

// itest:prom-joins-on: the labels of the text are taken as they are.
func TestPromJoinsOn(t *testing.T) {
	src := (&promSource{}).add("a", "p", "1", "q", "1").add("a", "p", "1", "q", "2").add("a", "p", "2", "q", "1").
		add("b_info", "p", "1", "q", "1", "n", "1").add("b_info", "p", "3", "q", "1", "n", "2")
	v := visitProm(t, src, pulsusdb.Options{})
	for on, want := range map[string]string{
		``:                   "b_info on(p,q) 1/3 none dropped() differ() brings(n)",
		`,"on":["p"]`:        "b_info on(p) 2/3 left dropped() differ() brings(n,q)",
		`,"on":["q","p"]`:    "b_info on(q,p) 1/3 none dropped() differ() brings(n)",
		`,"on":["p","p"]`:    "b_info on(p,p) 2/3 left dropped() differ() brings(n,q)",
		`,"on":["q"]`:        "b_info on(q) 2/3 both dropped() differ() brings()",
		`,"on":[]`:           "b_info on() 3/3 both dropped() differ() brings(q)",
		`,"on":["n"]`:        "b_info on(n) 0/3 none dropped() differ() brings()", // a has none, b always
		`,"on":["none"]`:     "b_info on(none) 3/3 both dropped() differ() brings(q)",
		`,"on":["none","p"]`: "b_info on(none,p) 2/3 left dropped() differ() brings(n,q)",
	} {
		if got := v.joins("", withB+on); got != want {
			t.Errorf("%s: %s, want\n%s", on, got, want)
		}
	}
}

// Given labels are never dropped, though the server would.
func TestPromJoinsOnDropsNothing(t *testing.T) {
	if got := visitProm(t, lender(), pulsusdb.Options{}).joins("", withB+`,"on":["c","p"]`); got != "b_info on(c,p) 1/40 none dropped() differ() brings(n)" {
		t.Error(got)
	}
}

// itest:prom-joins-brings: only labels with one value for every pair, under the matchers; not known of a part of the series.
func TestPromJoinsBrings(t *testing.T) {
	src := (&promSource{}).add("a", "p", "1").add("a", "p", "2").
		add("b_info", "p", "1", "r", "1", "n", "1", "m", "1", "k", "1").add("b_info", "p", "1", "r", "2", "n", "1", "m", "2").
		add("b_info", "p", "2", "r", "1", "n", "2", "m", "1", "k", "1").add("b_info", "p", "3", "r", "1", "n", "1").add("b_info", "p", "3", "r", "2", "n", "2")
	v := visitProm(t, src, pulsusdb.Options{})
	for _, c := range []struct{ matchers, more, want string }{
		{"", withB, "b_info on(p) 2/2 right dropped() differ() brings(n)"},
		{`{"label":"p","op":"=","value":"2"}`, withB, "b_info on(p) 1/1 none dropped() differ() brings(k,m,n,r)"},
		{"", `,"with":{"metric":"b_info","matchers":[{"label":"r","op":"=","value":"1"}]}`, "b_info on(p) 2/2 none dropped() differ() brings(k,m,n,r)"},
	} {
		if got := v.joins(c.matchers, c.more); got != c.want {
			t.Errorf("%s, want\n%s", got, c.want)
		}
	}
	for i := range pulsusdb.MaxLabelSeries {
		src.add("a", "p", "x"+strconv.Itoa(i))
	}
	v = visitProm(t, src, pulsusdb.Options{})
	out := askProm[api.PromJoinsResponse](v, joinsPath, sel("", `,"metric":"a"`+withB))
	if len(out.Joins) != 1 || out.Joins[0].Brings != nil || out.Joins[0].Paired != 2 || !out.Completeness.Truncated {
		t.Errorf("%+v", out)
	}
	// Then nothing is dropped either: what isn't known could be ambiguous.
	src = lender()
	for i := range pulsusdb.MaxLabelSeries {
		src.add("a", "p", "x"+strconv.Itoa(i), "c", "x")
	}
	out = askProm[api.PromJoinsResponse](visitProm(t, src, pulsusdb.Options{}), joinsPath, sel("", `,"metric":"a"`+withB))
	if j := out.Joins[0]; len(j.Dropped) != 0 || strings.Join(j.On, ",") != "c,p" {
		t.Errorf("%+v", j)
	}
}
