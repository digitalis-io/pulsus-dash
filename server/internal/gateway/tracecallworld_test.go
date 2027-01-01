package gateway

import (
	"cmp"
	"fmt"
	"math/rand/v2"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
)

// Small worlds of services made at random, of which it is known who called whom, what failed and what was lost on the way. The map is held against that.
// Services may be down for a time; a call has both sides with an id each or one for both, a step between them, or no side that sends; steps are lost, come
// twice and in any order; and who is called may stand in an address, its own name or another one, in the name of the step, or nowhere. Databases have
// attributes of their own, two that are called may share a host, one may have several addresses, and some attributes say how a call went.

// badWorlds are seeds of worlds that were drawn wrongly once: steps that came twice, requests whose first step was lost, and, by the judge's mistake,
// worlds in which every call failed.
var badWorlds = []uint64{3214, 9769, 13815, 11, 14, 22, 30, 44, 46, 53, 57, 59, 61, 65, 89, 90, 250, 268, 278, 291, 306, 323, 396, 1717, 3334, 6635, 8187, 8464}

type worldForm int

const (
	ownIDs worldForm = iota
	oneID
	innerStep
	noSender
)

type worldStep struct {
	id, parent  uint64
	place, name string
	kind        string
	failed      bool
	from, took  int64             // ms
	attrs       map[string]string // but for the place
	gone        bool              // it was lost on the way
}

// worldCall is a call as it was: its steps are nil where nobody made one.
type worldCall struct {
	from, to              string
	form                  worldForm
	caller                *worldStep // the step of the caller within which it was made
	client, inner, server *worldStep
}

type worldTrace struct {
	at    int64
	steps []*worldStep
	calls []worldCall
}

type world struct {
	traces   []worldTrace
	naming   string // what tells who is called: "address", "alias", "number", "name", "nothing"
	query    string
	is       func(s *worldStep) bool // meets the query
	whole    bool                    // the query leaves out no step
	recorded map[string]bool
	hosts    map[string][]string // the addresses of each
}

// unrecorded are those that are called and have no steps of their own.
var unrecorded = []string{"bank", "post", "store"}

// worldKeys are the attributes of steps that send: an address, a path, what only a database has, a verb; and, last, the two that say how it went.
var worldKeys = []string{"peer", "path", "base", "verb", "code", "why"}

var worldNames = []string{"alpha", "beta", "gamma", "delta", "omega", "kappa"}

func makeWorld(r *rand.Rand) *world {
	w := &world{recorded: map[string]bool{}, hosts: map[string][]string{}}
	w.naming = []string{"address", "address", "alias", "number", "name", "nothing"}[r.IntN(6)]
	services := worldNames[:2+r.IntN(5)]
	targets := append(slices.Clone(services), unrecorded...)
	paths, verbs := map[string]string{}, map[string]string{}
	somePaths, someVerbs, codes, mostLost := r.IntN(3) == 0, r.IntN(3) == 0, r.IntN(3) == 0, r.IntN(4) == 0
	for i, s := range targets {
		for k := range 1 + r.IntN(4)/2*r.IntN(3) {
			host := map[string]string{"address": fmt.Sprintf("%s.local:%d", s, 80+k), "alias": fmt.Sprintf("h%d.local", 10*i+k), "number": fmt.Sprintf("10.0.%d.%d", k, 7+i)}[w.naming]
			if s == "bank" && w.naming == "address" {
				host = "bank.example:443"
			}
			if host != "" && s != "store" {
				w.hosts[s] = append(w.hosts[s], host)
			}
		}
		if somePaths && r.IntN(2) == 0 {
			paths[s] = "/" + strconv.Itoa(i)
		}
		if someVerbs {
			verbs[s] = []string{"GET", "PUT"}[r.IntN(2)]
		}
	}
	if x := services[1+r.IntN(len(services)-1)]; len(w.hosts) > 0 && r.IntN(3) == 0 { // one host for two, which a path tells apart
		w.hosts[x], w.hosts["bank"] = []string{"hub.example"}, []string{"hub.example"}
		paths[x], paths["bank"] = "/x", "/bank"
	}
	type plan struct {
		to, name string
		share    float64
		form     worldForm
	}
	plans := map[string][]plan{}
	for i, s := range services {
		form := worldForm(r.IntN(4))
		for _, to := range targets[i+1:] {
			if r.Float64() > 0.55 {
				continue
			}
			p := plan{to: to, name: "POST", share: 0.2 + 0.8*r.Float64(), form: form}
			if w.naming == "name" || w.naming != "nothing" && r.IntN(2) == 0 {
				p.name = "ask " + strconv.Itoa(slices.Index(targets, to))
			}
			plans[s] = append(plans[s], p)
		}
	}
	n := 30 + r.IntN(90)
	down := map[string][2]int{} // from which request to which
	for _, s := range targets[1:] {
		if r.IntN(3) == 0 {
			from := r.IntN(n)
			down[s] = [2]int{from, from + 1 + r.IntN(n)}
			if mostLost {
				down[s] = [2]int{1 + r.IntN(n/4), n}
			}
		}
	}
	fails, loses, twice := 0.1*r.Float64(), 0.0, 0.0
	if r.IntN(2) == 0 {
		loses, twice = 0.05*r.Float64(), 0.03*r.Float64()
	}
	for i := range n {
		tr := worldTrace{at: listFrom + (listTo-listFrom)*int64(i)/int64(n)}
		next, budget := uint64(0), 60
		add := func(s worldStep) *worldStep {
			if s.id == 0 {
				next++
				s.id = next
			}
			tr.steps = append(tr.steps, &s)
			return &s
		}
		var serve func(step *worldStep)
		serve = func(step *worldStep) {
			for _, p := range plans[step.place] {
				if r.Float64() > p.share || len(tr.steps) > budget {
					continue
				}
				d, isDown := down[p.to]
				isDown = isDown && i >= d[0] && i < d[1]
				outside := slices.Contains(unrecorded, p.to)
				if p.form == noSender && (outside || isDown) {
					continue // nothing tells of it
				}
				call := worldCall{from: step.place, to: p.to, form: p.form, caller: step}
				bad := r.Float64() < fails
				parent, at, took := step.id, step.from+1, max(2, step.took-2)
				if p.form != noSender {
					c := worldStep{parent: parent, place: step.place, name: p.name, kind: "client", from: at, took: took, failed: isDown || bad && r.IntN(3) > 0}
					c.attrs = map[string]string{"path": paths[p.to], "verb": verbs[p.to]}
					if hosts := w.hosts[p.to]; len(hosts) > 0 {
						c.attrs["peer"] = hosts[r.IntN(len(hosts))]
					}
					if p.to == "store" {
						c.attrs["base"] = "orders"
					}
					if codes {
						c.attrs["code"] = "OK"
					}
					if c.failed {
						c.attrs["why"] = []string{"timeout", "refused"}[r.IntN(2)]
						if codes {
							c.attrs["code"] = []string{"Bad", "Gone"}[r.IntN(2)]
						}
					}
					call.client = add(c)
					if p.form != oneID {
						parent = call.client.id
					}
				}
				if p.form == innerStep {
					call.inner = add(worldStep{parent: parent, place: step.place, name: "connect", kind: "internal", from: at, took: took})
					parent = call.inner.id
				}
				if !outside && !isDown {
					s := worldStep{parent: parent, place: p.to, name: "serve", kind: "server", from: at, took: max(1, took-r.Int64N(3)), failed: bad && r.IntN(3) > 0}
					if p.form == oneID {
						s.id = call.client.id
					}
					call.server = add(s)
					serve(call.server)
				}
				tr.calls = append(tr.calls, call)
			}
		}
		serve(add(worldStep{place: services[0], name: "serve", kind: "server", from: tr.at, took: 20 + r.Int64N(200), failed: r.Float64() < fails}))
		shared := map[*worldStep]bool{} // without the side that took the call nobody can tell whose the steps below are
		for _, c := range tr.calls {
			if c.form == oneID && c.server != nil {
				shared[c.server] = true
			}
		}
		for _, s := range tr.steps {
			s.gone = r.Float64() < loses && !shared[s]
			if !s.gone {
				w.recorded[s.place] = true
			}
		}
		for _, s := range slices.Clone(tr.steps) {
			if r.Float64() < twice {
				again := *s
				tr.steps = append(tr.steps, &again)
			}
		}
		r.Shuffle(len(tr.steps), func(a, b int) { tr.steps[a], tr.steps[b] = tr.steps[b], tr.steps[a] })
		w.traces = append(w.traces, tr)
	}
	all := func(*worldStep) bool { return true }
	first := func(s *worldStep) bool { return s.parent == 0 }
	queries := []struct {
		query string
		is    func(s *worldStep) bool
		whole bool
	}{{`{ }`, all, true}, {firstSteps, all, true}, // also of requests whose first step was lost: the source can't count without them
		{`{ status != error }`, func(s *worldStep) bool { return !s.failed }, false},
		{`{ duration < 60ms }`, func(s *worldStep) bool { return s.took < 60 }, false}, {`{ kind = server }`, func(s *worldStep) bool { return s.kind == "server" }, false},
		{`{ resource.service.name = "alpha" }`, func(s *worldStep) bool { return s.place == "alpha" }, false},
		{`{ nestedSetParent < 0 && status = error }`, func(s *worldStep) bool { return first(s) && s.failed }, false}}
	q := queries[r.IntN(len(queries))]
	w.query, w.is, w.whole = q.query, q.is, q.whole
	return w
}

// there are the steps that the source has: one that came twice is answered twice and counted once.
func (tr *worldTrace) there(once bool) (out []*worldStep) {
	type side struct {
		id   uint64
		kind string
	}
	seen := map[side]bool{}
	for _, s := range tr.steps {
		if s.gone || once && seen[side{s.id, s.kind}] {
			continue
		}
		seen[side{s.id, s.kind}] = true
		out = append(out, s)
	}
	return out
}

func (w *world) found(tr *worldTrace) (n int) {
	for _, s := range tr.there(true) {
		if w.is(s) {
			n++
		}
	}
	return n
}

func (w *world) serve(rw http.ResponseWriter, r *http.Request) {
	q := r.Form.Get("q")
	from, _ := strconv.ParseInt(r.Form.Get("start"), 10, 64)
	to, _ := strconv.ParseInt(r.Form.Get("end"), 10, 64)
	id := func(i int) string { return fmt.Sprintf("%032x", i+1) }
	ids := idsIn.FindStringSubmatch(q)
	str := func(key, v string) string { return lbl(key, "stringValue", v) }
	status := func(s *worldStep) string { return map[bool]string{true: "error", false: "unset"}[s.failed] }
	var out []string
	switch {
	case strings.Contains(q, "| compare("):
		n := map[string][2]int{}
		count := func(key string, side int) {
			x := n[key]
			x[side]++
			n[key] = x
		}
		for i := range w.traces {
			if !strings.Contains(ids[1], id(i)) {
				continue
			}
			for _, s := range w.traces[i].there(false) {
				side := 1
				if s.kind == "client" {
					side = 0
				}
				for _, key := range worldKeys {
					count(key+"=", side)
					count(key+"="+cmp.Or(s.attrs[key], "nil"), side)
				}
			}
		}
		for key, x := range n {
			name, v, _ := strings.Cut(key, "=")
			for side, meta := range []string{"selection", "baseline"} {
				if v == "" {
					out = append(out, series(x[side], str("__meta_type", meta+"_total"), str("span."+name, "nil")))
					if name == "why" {
						out = append(out, series(x[side], str("__meta_type", meta+"_total"), str("kind", "nil")))
					}
				} else if x[side] > 0 {
					out = append(out, series(x[side], str("__meta_type", meta), str("span."+name, v)))
				}
			}
		}
		writeJSONBody(rw, `{"series":[`+strings.Join(out, ",")+`]}`)
	case strings.Contains(q, "_over_time"):
		took := strings.Contains(q, "kind = consumer")
		n := map[[2]string]int{}
		for i := range w.traces {
			for _, s := range w.traces[i].there(true) {
				if s.from*1e6 >= from && s.from*1e6 < to && (w.is(s) || w.whole && took) && (!took || s.kind == "server" || s.parent == 0) {
					n[[2]string{s.place, status(s)}]++
				}
			}
		}
		for k, n := range n {
			switch {
			case strings.Contains(q, "quantile"):
				out = append(out, series(0.01, str("resource.service.name", k[0]), lbl("p", "doubleValue", 0.95)))
			case strings.Contains(q, " by ("):
				out = append(out, series(n, str("resource.service.name", k[0]), str("status", k[1])))
			default:
				out = append(out, series(n))
			}
		}
		writeJSONBody(rw, `{"series":[`+strings.Join(out, ",")+`]}`)
	default:
		limit, _ := strconv.Atoi(r.Form.Get("limit"))
		for i := len(w.traces) - 1; i >= 0; i-- {
			tr := &w.traces[i]
			steps := tr.there(false)
			matched := w.found(tr)
			if ids != nil && !strings.Contains(ids[1], id(i)) || ids == nil && (matched == 0 || len(out) == limit || tr.at*1e6 < from || tr.at*1e6 >= to) || len(steps) == 0 {
				continue
			}
			first, last := steps[0].from, int64(0)
			text := make([]string, len(steps))
			for k, s := range steps {
				first, last = min(first, s.from), max(last, s.from+s.took)
				more := []string{str("span:parentID", fmt.Sprintf("%016x", s.parent)), str("kind", s.kind), str("status", status(s))}
				if s.place != "" && strings.Contains(q, ".service.name") {
					more = append(more, str("service.name", s.place))
				}
				for _, key := range worldKeys {
					if v := s.attrs[key]; v != "" && strings.Contains(q, "."+key) {
						more = append(more, str(key, v))
					}
				}
				text[k] = fmt.Sprintf(`{"spanID":"%x","name":%q,"startTimeUnixNano":"%d","durationNanos":"%d","attributes":[%s]}`, s.id, s.name, s.from*1e6, s.took*1e6, strings.Join(more, ","))
			}
			if ids != nil {
				matched = len(steps)
			} else {
				text = text[:1]
			}
			out = append(out, fmt.Sprintf(`{"traceID":%q,"startTimeUnixNano":"%d","durationMs":%d,"spanSets":[{"matched":%d,"spans":[%s]}]}`, id(i), first*1e6, last-first, matched, strings.Join(text, ",")))
		}
		writeJSONBody(rw, `{"traces":[`+strings.Join(out, ",")+`]}`)
	}
}

// luck is how many calls there were and how many of them failed.
type luck struct{ n, failed int64 }

func (l *luck) add(failed bool) {
	if l.n++; failed {
		l.failed++
	}
}

// worldTruth is what can be known of the requests of the query by the steps that came.
type worldTruth struct {
	requests int
	boxes    map[string]*luck            // the steps that took a call or began a request
	taken    map[[2]string]*luck         // calls that were recorded by who took them
	lost     map[[2]string]*luck         // and those that weren't
	sent     map[[3]string]int64         // taken ones with a step that sent them, by its name
	names    map[[2]string]string        // of the steps that sent, by from where to whom
	alike    map[string]map[string]int64 // by all that a step says of whom it calls, how many calls were taken, by whom
	unknown  map[string]map[string]int64 // and lost
	answered map[string]bool             // the addresses at which somebody was reached
	fine     bool                        // a step that sent a call didn't fail; else nothing tells an address from what went wrong
}

func counted2[K comparable](m map[K]*luck, k K, failed bool) {
	if m[k] == nil {
		m[k] = &luck{}
	}
	m[k].add(failed)
}

func (w *world) truth() worldTruth {
	x := worldTruth{boxes: map[string]*luck{}, taken: map[[2]string]*luck{}, lost: map[[2]string]*luck{}, sent: map[[3]string]int64{}, names: map[[2]string]string{},
		alike: map[string]map[string]int64{}, unknown: map[string]map[string]int64{}, answered: map[string]bool{}}
	says := func(m map[string]map[string]int64, c worldCall) {
		k := c.from + " " + c.client.name
		for _, key := range worldKeys[:4] {
			k += " " + c.client.attrs[key]
		}
		if m[k] == nil {
			m[k] = map[string]int64{}
		}
		m[k][c.to]++
	}
	came := func(s *worldStep) bool { return s != nil && !s.gone }
	for i := range w.traces {
		tr := &w.traces[i]
		if w.found(tr) == 0 {
			continue
		}
		x.requests++
		for _, s := range tr.there(true) {
			if s.kind == "server" {
				counted2(x.boxes, s.place, s.failed)
			}
		}
		for _, c := range tr.calls {
			k := [2]string{c.from, c.to}
			x.fine = x.fine || came(c.client) && !c.client.failed
			above := c.client // of the step that took it
			switch c.form {
			case innerStep:
				above = c.inner
			case noSender, oneID:
				if above == nil || above.gone {
					above = c.caller
				}
			}
			switch {
			case came(c.server) && came(above):
				counted2(x.taken, k, c.server.failed || came(c.client) && c.client.failed)
				if came(c.client) {
					x.sent[[3]string{c.from, c.client.name, c.to}]++
					x.names[k] = c.client.name
					x.answered[c.client.attrs["peer"]] = true
					says(x.alike, c)
				}
			case came(c.client):
				counted2(x.lost, k, c.client.failed)
				x.names[k] = c.client.name
				says(x.unknown, c)
			}
		}
	}
	return x
}

func TestTraceCallsWorlds(t *testing.T) {
	n := 1500
	if testing.Short() || raceOn {
		n = 150
	}
	seeds := slices.Clone(badWorlds)
	for i := range n {
		seeds = append(seeds, uint64(i)) //nolint:gosec // few
	}
	var bad int
	lost, told := map[string]int{}, map[string]int{}
	for _, seed := range seeds {
		r := rand.New(rand.NewPCG(seed, 47)) //nolint:gosec // the same each time
		w := makeWorld(r)
		most := 1000
		if r.IntN(3) == 0 {
			most = 4 + r.IntN(30)
		}
		a := analysisServer(newWorldSource(t, w), pulsusdb.Options{})
		x := getJSON[api.TraceCallsResponse](t, a.ask(t.Context(), a.serveCalls, listPath("calls", "demo"), strings.Replace(callsBody(w.query, ""), `"traces":1000`, `"traces":`+strconv.Itoa(most), 1)))
		what, l, k := w.judge(t, x, most)
		lost[w.naming], told[w.naming] = lost[w.naming]+l, told[w.naming]+k
		if what != "" {
			if bad++; bad <= 10 {
				t.Errorf("world %d, %s, %q, %d traces at most: %s\n%s", seed, w.naming, w.query, most, what, mapText(t, x))
			}
		}
	}
	t.Logf("%d worlds, %d wrong; calls that nobody took, of names that were answered: %v, of these drawn to who was called: %v", len(seeds), bad, lost, told)
	if told["address"]*10 < lost["address"]*8 {
		t.Errorf("only %d of %d calls that nobody took, with the name of who was called, are drawn to it", told["address"], lost["address"])
	}
}

func newWorldSource(t *testing.T, w *world) string { return newLogUpstream(t, w.serve).URL }

// judge holds a map against what is known. lost is how many calls nobody took whose address or name says who was called, told how many of them
// are drawn to that one.
func (w *world) judge(t *testing.T, x api.TraceCallsResponse, most int) (wrong string, lost, told int) {
	t.Helper()
	var says []string
	say := func(format string, args ...any) { says = append(says, fmt.Sprintf(format, args...)) }
	know := w.truth()
	all := x.Traces == know.requests
	if most >= 1000 && !all {
		say("%d of %d requests", x.Traces, know.requests)
	}
	boxes, calls := map[string]api.TraceCallNode{}, map[[2]string]luck{}
	for _, b := range x.Nodes {
		boxes[boxName(t, b)] = b
	}
	for _, c := range x.Calls {
		calls[[2]string{boxName(t, x.Nodes[c.From]), boxName(t, x.Nodes[c.To])}] = luck{*c.Count, int64(float64(c.Failed)*float64(*c.Count) + 0.5)}
	}

	// The numbers of the boxes.
	const seconds = float64(listTo-listFrom) / 1000
	for name, b := range boxes {
		if !b.Recorded {
			continue
		}
		is := luck{b.Count, int64(float64(b.Failed)*float64(b.Count) + 0.5)}
		want := luck{}
		if k := know.boxes[name]; k != nil {
			want = *k
		}
		if b.Sampled == nil && !w.whole {
			say("%s has the source's numbers", name)
		}
		if (b.Sampled == nil || all) && (is != want || b.Rate == nil || !about(float64(*b.Rate)*seconds, float64(want.n))) {
			say("%s took %v, not %v", name, is, want)
		}
		if b.Sampled != nil && !w.whole && !mentions(x.Completeness.Infos, "from the sample") {
			say("the sample isn't named")
		}
	}
	if all {
		for name := range know.boxes {
			if _, ok := boxes[name]; !ok {
				say("%s isn't there", name)
			}
		}
	}
	// Nobody gets another's calls, but for those of which nothing tells them apart, and then no more than it took itself.
	spare, mixed := map[[2]string]int64{}, map[[2]string]bool{}
	for k, lost := range know.unknown {
		from, _, _ := strings.Cut(k, " ")
		for to, took := range know.alike[k] {
			others := int64(0)
			for x, n := range lost {
				if x != to {
					others += n
				}
			}
			spare[[2]string{from, to}] += min(others, took)
			for x := range lost {
				mixed[[2]string{from, x}] = mixed[[2]string{from, x}] || x != to
			}
		}
	}
	for k, c := range calls {
		if sum, more := know.sum(k), spare[k]; know.boxes[k[1]] != nil && (c.n > sum.n+more || c.failed > sum.failed+more) {
			say("%s>%s: %v, more than the %v that there were", k[0], k[1], c, sum)
		}
	}
	if !all {
		return strings.Join(says, "; "), 0, 0
	}

	// Who called whom.
	from := map[string]luck{}
	add := func(name string, l luck) { from[name] = luck{from[name].n + l.n, from[name].failed + l.failed} }
	for k, c := range calls {
		add(k[0], c)
	}
	for _, m := range []map[[2]string]*luck{know.taken, know.lost} {
		for k, c := range m {
			add(k[0], luck{-c.n, -c.failed})
		}
	}
	for name, l := range from {
		if l != (luck{}) {
			say("%s called %+d times too often, %+d failed", name, l.n, l.failed)
		}
	}
	for k, c := range know.taken {
		if is := calls[k]; is.n < c.n || is.failed < c.failed {
			say("%s>%s: %v, less than the %v that were taken", k[0], k[1], is, *c)
		}
	}
	for k, c := range know.lost {
		if know.boxes[k[1]] == nil || know.sent[[3]string{k[0], know.names[k], k[1]}] == 0 {
			continue
		}
		// Calls to somebody who was reached from there by that name: they are drawn to it, or its box says that they may be its.
		lost += int(c.n)
		missing := c.n
		if t := know.taken[k]; t != nil {
			missing -= calls[k].n - t.n
		} else {
			missing -= calls[k].n
		}
		told += int(c.n - max(0, missing))
		for _, host := range w.hosts[k[1]] {
			if x, ok := calls[[2]string{k[0], "peer=" + host}]; ok {
				missing -= x.n
				if know.answered[host] {
					say("%s has a second box for its address", k[1])
				}
			}
		}
		if u := boxes[k[1]].Untold; missing > 0 && spare[k] == 0 && !mixed[k] && (u == nil || u.Count < missing || !mentions(x.Completeness.Infos, "it isn't known who was called")) {
			say("%s>%s: %d of %d that nobody took are missing, and its box doesn't say so", k[0], k[1], missing, c.n)
		}
	}
	slices.Sort(says)
	return strings.Join(says, "; "), lost, told
}

// sum is all calls from one to another, taken or not.
func (x *worldTruth) sum(k [2]string) (sum luck) {
	for _, m := range []map[[2]string]*luck{x.taken, x.lost} {
		if c := m[k]; c != nil {
			sum.n, sum.failed = sum.n+c.n, sum.failed+c.failed
		}
	}
	return sum
}
