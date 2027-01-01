package gateway

import (
	"cmp"
	"context"
	"encoding/base64"
	"math"
	"math/bits"
	"net/http"
	"slices"
	"strconv"
	"sync"

	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	traceplan "github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/traces"
)

// What is different about the selected requests (SRF-041, T07-039). The source counts steps, which says little about requests: a
// value on one step of sixty is a sixtieth. So it only names the candidates, and those are counted again over the steps of 200 requests
// of each side. A request has a value if one of its steps has it.

const (
	sampleSide    = 200 // requests of each side
	sampleTimes   = 4   // stretches of time that they are spread over
	compareIDs    = 100 // of one read
	compareKeys   = 12  // attributes counted again
	compareRows   = 12
	compareValues = 10 // of an attribute that the source answers for each side
	// tooLittle is the least difference of two shares that is listed.
	tooLittle = 0.05
	// compareHeld is how many bytes of values are held for one attribute.
	compareHeld = 512 << 10
)

type traceCompareRequest struct {
	traceListCommon
	Selection *struct {
		From  *int64 `json:"from"`
		To    *int64 `json:"to"`
		MinNs *int64 `json:"min_ns"`
		MaxNs *int64 `json:"max_ns"`
	} `json:"selection"`
	Of *string `json:"of"`
}

// selection is a part of the picture: steps that began in [from, to) ms and took more than min and at most max ns.
type selection struct {
	from, to, min, max int64
	requests           bool // the time is that of the whole request
}

func (s selection) field() string {
	if s.requests {
		return "trace:duration"
	}
	return "duration"
}

func (s selection) inside() string {
	return s.field() + " > " + traceplan.Duration(s.min) + " && " + s.field() + " <= " + traceplan.Duration(s.max)
}

func (s selection) outside() string {
	return "(" + s.field() + " <= " + traceplan.Duration(s.min) + " || " + s.field() + " > " + traceplan.Duration(s.max) + ")"
}

func (s selection) key() string {
	return s.field() + " " + strconv.FormatInt(s.from, 10) + " " + strconv.FormatInt(s.to, 10) + " " + strconv.FormatInt(s.min, 10) + " " + strconv.FormatInt(s.max, 10)
}

// serveTraceCompare is POST /api/dash/v1/traces/compare.
func (a *analysisRoutes) serveTraceCompare(w http.ResponseWriter, r *http.Request) {
	var req traceCompareRequest
	var sel selection
	q, ok := a.readTraces(w, r, &req, &req.traceListCommon, func(win listWindow) *reqError {
		x := req.Selection
		if e := firstError(required("selection", x != nil), required("of", req.Of != nil)); e != nil {
			return e
		}
		if e := firstError(required("selection/from", x.From != nil), required("selection/to", x.To != nil), required("selection/min_ns", x.MinNs != nil),
			required("selection/max_ns", x.MaxNs != nil), rangeIf(*req.Of != "requests" && *req.Of != "steps", "/of", "of must be requests or steps")); e != nil {
			return e
		}
		sel = selection{*x.From, *x.To, *x.MinNs, *x.MaxNs, *req.Of == "requests"}
		return firstError(rangeIf(sel.from < win.from, "/selection/from", "the selection must lie within from and to"),
			rangeIf(sel.to > win.to || sel.to <= sel.from, "/selection/to", "the selection must end after it begins, and lie within from and to"),
			rangeIf(sel.min < 0, "/selection/min_ns", "min_ns must be at least 0"), rangeIf(sel.max <= sel.min, "/selection/max_ns", "max_ns must be over min_ns"))
	})
	if !ok {
		return
	}
	if pe := q.steps.Countable(); pe != nil {
		writeReqError(w, tracePlanError(pe))
		return
	}
	v, err := a.runWithin(r.Context(), q.within, key(q.rc, "traces_compare", q.steps.Then("").Query, q.key(), sel.key()),
		func(ctx context.Context) (any, error) { return a.compareTraces(ctx, a.turns(q.rc), q, sel) })
	if err != nil {
		a.failTraces(w, r, err)
		return
	}
	out := v.(api.TraceCompareResponse)
	a.done(r, "traces_compare", q.rc, "selected", out.Sample.Selected, "others", out.Sample.Others, "rows", len(out.Rows))
	answerJSON(w, out)
}

func (a *analysisRoutes) compareTraces(ctx context.Context, t *turns, q tracesAsked, sel selection) (api.TraceCompareResponse, error) {
	out := api.TraceCompareResponse{Rows: []api.TraceCompareRow{}, Sample: api.TraceCompareSample{AtMs: []int64{}, DurationNs: []int64{}}}
	stage := func(values int) string {
		return "| compare({ " + sel.inside() + " }, " + strconv.Itoa(values) + ", " + strconv.FormatInt(sel.from*1e6, 10) + ", " + strconv.FormatInt(sel.to*1e6, 10) + ")"
	}
	// The candidates are of all steps, though the query may be about the first ones alone; how many are selected is of the query.
	every, wider := q.steps, false
	if sel.requests {
		every, wider = q.steps.AllSteps()
	}
	var values, totals []pulsusdb.TraceNumber
	var comps [2]pulsusdb.Completeness
	reads := []func(context.Context) error{func(ctx context.Context) (err error) {
		values, comps[0], err = a.numbers(ctx, q, every.Then(stage(compareValues)), q.from, q.to)
		return err
	}}
	if wider {
		reads = append(reads, func(ctx context.Context) (err error) {
			totals, comps[1], err = a.numbers(ctx, q, q.steps.Then(stage(1)), q.from, q.to)
			return err
		})
	}
	if err := a.all(ctx, t, reads...); err != nil {
		return out, err
	}
	if !wider {
		totals = values
	}
	s := newLeftOut(comps[:]...)
	n := totalsOf(totals)
	out.Selected, out.Others = n[0], n[1]
	if n[0] == 0 || n[1] == 0 {
		s.info("there is nothing to compare: no step on one of the sides")
		out.Completeness = toAPI(s.c)
		return out, nil
	}
	if every.Narrow() {
		s.info("only what stands on steps that meet the query's other conditions was looked for; other steps of these requests may have more that is different")
	}
	picked := pickCandidates(values, n)
	sample, err := a.sampleRequests(ctx, t, q, sel, s)
	if err != nil {
		return out, err
	}
	c, err := a.countRequests(ctx, t, q, sample, picked.keys, s)
	if err != nil {
		return out, err
	}
	out.Sample.Selected, out.Sample.Others = c.sides[0], c.sides[1]
	for _, x := range c.sample {
		out.Sample.AtMs, out.Sample.DurationNs = append(out.Sample.AtMs, x.atMs), append(out.Sample.DurationNs, x.durationNs)
	}
	var differ int
	out.Rows, out.Same, differ = c.rows()
	out.Same += picked.same
	if left := differ - len(out.Rows); left > 0 {
		s.info(counted(left, "more value differs, by less than those listed or always together with one of them", "more values differ, by less than those listed or always together with one of them"))
	}
	if picked.left > 0 {
		s.info(counted(picked.left, "more attribute may differ and wasn't counted", "more attributes may differ and weren't counted"))
	}
	s.reserved(picked.reserved)
	out.Completeness = toAPI(s.c)
	return out, nil
}

// The sides of a comparison.
const (
	selected = 0
	others   = 1
)

// sideOf reads the label that says what a number is about: a side, or all steps of it that have the attribute.
func sideOf(n *pulsusdb.TraceNumber) (side int, total, ok bool) {
	for _, l := range n.Labels {
		if l.Key == "__meta_type" {
			switch l.Value {
			case "selection":
				return selected, false, true
			case "baseline":
				return others, false, true
			case "selection_total":
				return selected, true, true
			case "baseline_total":
				return others, true, true
			}
		}
	}
	return 0, false, false
}

// totalsOf is how many steps each side has: as many as have a kind, which every step has.
func totalsOf(ns []pulsusdb.TraceNumber) (out [2]int64) {
	for i := range ns {
		if side, total, ok := sideOf(&ns[i]); ok && total {
			if _, is := ns[i].Label(traceplan.Attribute{Key: "kind"}.Named); is {
				out[side] = int64(math.Round(ns[i].Value))
			}
		}
	}
	return out
}

// candidates are the attributes to count again, those whose values seem to differ most first.
type candidates struct {
	keys []traceplan.Attribute
	same int // values of the others that differ too little
	left int // attributes that differ and weren't taken
	// reserved is how many attributes no query may name.
	reserved int
}

// pickCandidates guesses for each value how many requests of each side have it, from how many steps do, and takes the attributes of
// those that differ most. Of several that seem to be always there together, such as a host and its address, one goes first.
func pickCandidates(ns []pulsusdb.TraceNumber, all [2]int64) candidates {
	type value struct {
		at traceplan.Attribute
		v  pulsusdb.TraceValue
	}
	count := map[value]*[2]float64{}
	reserved := map[traceplan.Attribute]bool{}
	for i := range ns {
		side, total, ok := sideOf(&ns[i])
		if !ok || total {
			continue
		}
		for _, l := range ns[i].Labels {
			at, is := traceplan.ParseLabel(l.Key)
			if !is || at.Scope == "event" || at.Scope == "scope" || at.Scope != "" && l.TraceValue == saidNone {
				continue
			}
			if !askable(at) {
				reserved[at] = true
				continue
			}
			k := value{at, l.TraceValue}
			if count[k] == nil {
				count[k] = &[2]float64{}
			}
			count[k][side] = ns[i].Value
		}
	}
	type candidate struct {
		at    traceplan.Attribute
		by    float64 // the greatest difference of its values
		sides [2]float64
		small int
	}
	each := map[traceplan.Attribute]*candidate{}
	for k, c := range count {
		share := [2]float64{min(1, c[0]/float64(all[0])), min(1, c[1]/float64(all[1]))}
		x := each[k.at]
		if x == nil {
			x = &candidate{at: k.at}
			each[k.at] = x
		}
		d := math.Abs(share[0] - share[1])
		if d < tooLittle && max(share[0], share[1]) >= tooLittle {
			x.small++
		}
		if d > x.by || d == x.by && (c[0] > x.sides[0] || c[0] == x.sides[0] && c[1] > x.sides[1]) {
			x.by, x.sides = d, *c
		}
	}
	list := make([]*candidate, 0, len(each))
	for _, x := range each {
		list = append(list, x)
	}
	slices.SortFunc(list, func(x, y *candidate) int {
		return cmp.Or(cmp.Compare(y.by, x.by), cmp.Compare(len(x.at.Text()), len(y.at.Text())), cmp.Compare(x.at.Text(), y.at.Text()))
	})
	out := candidates{reserved: len(reserved)}
	taken := map[string]bool{} // keys: the source answers attributes without their scopes
	seen := map[[2]float64]bool{}
	take := func(twins bool) {
		for _, x := range list {
			if len(out.keys) == compareKeys {
				return
			}
			if x.by == 0 || taken[x.at.Key] || seen[x.sides] != twins || slices.Contains(out.keys, x.at) {
				continue
			}
			out.keys, taken[x.at.Key], seen[x.sides] = append(out.keys, x.at), true, true
		}
	}
	take(false)
	take(true)
	for _, x := range list {
		if !slices.Contains(out.keys, x.at) {
			out.same += x.small
			if x.by >= tooLittle {
				out.left++
			}
		}
	}
	return out
}

// sampledRequest is a request of the sample, by the step of it that the query found: where it stands in the picture.
type sampledRequest struct {
	id         string
	side       int
	atMs       int64
	durationNs int64
}

// sampleRequests finds requests of each side, the most recent of each of a few stretches of time, and notes in s what isn't known.
func (a *analysisRoutes) sampleRequests(ctx context.Context, t *turns, q tracesAsked, sel selection, s *leftOut) ([]sampledRequest, error) {
	type part struct {
		from, to int64
		side     int
		more     string
	}
	var parts []part
	cut := func(from, to int64, n int64, side int, more string) {
		for i := range n {
			if f, e := from+(to-from)*i/n, from+(to-from)*(i+1)/n; f < e {
				parts = append(parts, part{f, e, side, more})
			}
		}
	}
	cut(sel.from, sel.to, sampleTimes, selected, sel.inside())
	// The others are all requests of other times, and those of the same time that took less or more. Each time has a share of the
	// stretches, at least one.
	before, after := sel.from-q.from, q.to-sel.to
	switch rest := int64(sampleTimes - 1); {
	case before <= 0 && after <= 0:
		cut(sel.from, sel.to, sampleTimes, others, sel.outside())
	case before <= 0 || after <= 0:
		cut(q.from, sel.from, rest, others, "")
		cut(sel.from, sel.to, 1, others, sel.outside())
		cut(sel.to, q.to, rest, others, "")
	default:
		n := min(rest-1, max(1, (before*rest+(before+after)/2)/(before+after)))
		cut(q.from, sel.from, n, others, "")
		cut(sel.from, sel.to, 1, others, sel.outside())
		cut(sel.to, q.to, rest-n, others, "")
	}
	found := make([]*pulsusdb.TraceSearchResult, len(parts))
	reads := make([]func(context.Context) error, len(parts))
	for i, p := range parts {
		reads[i] = func(ctx context.Context) (err error) {
			asked := q.steps.Then("")
			if p.more != "" {
				asked = q.steps.With(p.more, "")
			}
			found[i], err = a.search(ctx, q, asked, p.from, p.to, sampleSide/sampleTimes)
			return err
		}
	}
	if err := a.all(ctx, t, reads...); err != nil {
		return nil, err
	}
	var out []sampledRequest
	seen := map[string]bool{} // the selected ones come first, so a request that has steps on both sides is one of them
	for i, r := range found {
		s.merge(r.Completeness)
		for _, x := range r.Traces {
			if !seen[x.TraceID] {
				seen[x.TraceID] = true
				out = append(out, sampledRequest{x.TraceID, parts[i].side, x.FoundNs / 1e6, x.FoundFor})
			}
		}
	}
	return out, nil
}

// requestCount is which requests have which values.
type requestCount struct {
	keys   []traceplan.Attribute
	sample []sampledRequest // those that were read, the selected ones first
	sides  [2]int
	each   []map[pulsusdb.TraceValue]*requestSet // by attribute
}

type requestSet [(2*sampleSide + 7) / 8]byte

func (s *requestSet) add(i int) { s[i/8] |= 1 << (i % 8) }

func (s *requestSet) has(i int) bool { return s[i/8]&(1<<(i%8)) != 0 }

func (s *requestSet) len() (n int) {
	for _, b := range s {
		n += bits.OnesCount8(b)
	}
	return n
}

// countRequests reads all steps of the sample and notes in s what it doesn't know. A request that isn't answered isn't in the sample.
func (a *analysisRoutes) countRequests(ctx context.Context, t *turns, q tracesAsked, sample []sampledRequest, keys []traceplan.Attribute, s *leftOut) (*requestCount, error) {
	c := &requestCount{keys: keys, each: make([]map[pulsusdb.TraceValue]*requestSet, len(keys))}
	for k := range c.each {
		c.each[k] = map[pulsusdb.TraceValue]*requestSet{}
	}
	at := map[string]int{}
	ids := make([]string, len(sample))
	for i, x := range sample {
		ids[i], at[x.id] = x.id, i
	}
	some := traceplan.IDsPerRead(keys, compareIDs)
	if some == 0 { // the keys are very long
		return nil, errTooLongAsked
	}
	chunks := slices.Collect(slices.Chunk(ids, some))
	if len(keys) == 0 { // nothing differs, so nothing is to be counted
		chunks = nil
	}
	var mu sync.Mutex
	answered := make([]bool, len(sample))
	for i := range answered {
		answered[i] = len(chunks) == 0
	}
	room := make([]int, len(keys))
	parts, bad, crowded := 0, 0, false
	comps := make([]pulsusdb.Completeness, len(chunks))
	failed, err := a.some(ctx, t, len(chunks), func(ctx context.Context, i int) (err error) {
		comps[i], err = a.stepsOf(ctx, q.rc, q.listWindow, chunks[i], keys, func(x *pulsusdb.StepsOf) {
			n, asked := at[x.ID]
			if !asked {
				return
			}
			mu.Lock()
			defer mu.Unlock()
			if bad += x.Unusable; len(x.Steps) == 0 {
				return
			}
			answered[n] = true
			if x.Matched > len(x.Steps)+x.Unusable {
				parts++
			}
			for i := range x.Steps {
				for k, key := range keys {
					v := valueOf(&x.Steps[i], key, k)
					if v.Type == "" || v.Type == pulsusdb.ListValue {
						continue
					}
					set := c.each[k][v]
					if set == nil {
						// Every request may have values of its own. One that isn't held from its first request on is never listed.
						if room[k] += len(v.Value) + 120; room[k] > compareHeld {
							crowded = true
							continue
						}
						set = &requestSet{}
						c.each[k][v] = set
					}
					set.add(n)
				}
			}
		})
		return err
	})
	if err != nil {
		return nil, err
	}
	missed, why := counting(failed)
	if missed == len(chunks) && missed > 0 {
		return nil, why
	}
	s.merge(comps...)
	if missed > 0 {
		s.missing(counted(missed, "read of the requests failed or took too long, so the sample is smaller", "reads of the requests failed or took too long, so the sample is smaller"))
	}
	if parts > 0 {
		s.info(counted(parts, "request has over 100 steps, of which 100 were looked at", "requests have over 100 steps each, of which 100 were looked at"))
	}
	s.unusable(bad)
	if crowded {
		s.info("an attribute has very many values, of which not all were counted")
	}
	c.only(sample, answered)
	return c, nil
}

// only takes the requests out that weren't answered: whether they have a value isn't known.
func (c *requestCount) only(sample []sampledRequest, answered []bool) {
	place := make([]int, len(sample))
	for i, x := range sample {
		if place[i] = -1; answered[i] {
			place[i] = len(c.sample)
			c.sample = append(c.sample, x)
			c.sides[x.side]++
		}
	}
	if len(c.sample) == len(sample) {
		return
	}
	for _, values := range c.each {
		for v, set := range values {
			var moved requestSet
			for i, to := range place {
				if to >= 0 && set.has(i) {
					moved.add(to)
				}
			}
			*values[v] = moved
		}
	}
}

// rows lists the values whose shares differ most. same is how many differ too little though at least one in twenty of a side has them,
// and differ how many differ enough.
func (c *requestCount) rows() (rows []api.TraceCompareRow, same, differ int) {
	rows = []api.TraceCompareRow{}
	if c.sides[0] == 0 || c.sides[1] == 0 {
		return rows, 0, 0
	}
	type row struct {
		at     traceplan.Attribute
		v      pulsusdb.TraceValue
		set    *requestSet
		shares [2]float64
	}
	var all []row
	for k, values := range c.each {
		for v, set := range values {
			n := 0
			for i := range c.sides[selected] {
				if set.has(i) {
					n++
				}
			}
			x := row{c.keys[k], v, set, [2]float64{float64(n) / float64(c.sides[0]), float64(set.len()-n) / float64(c.sides[1])}}
			switch {
			case math.Abs(x.shares[0]-x.shares[1]) >= tooLittle:
				all = append(all, x)
			case max(x.shares[0], x.shares[1]) >= tooLittle:
				same++
			}
		}
	}
	order := func(x, y row) int {
		return cmp.Or(cmp.Compare(math.Abs(y.shares[0]-y.shares[1]), math.Abs(x.shares[0]-x.shares[1])), cmp.Compare(y.shares[0], x.shares[0]),
			cmp.Compare(x.at.Text(), y.at.Text()), cmp.Compare(x.v.Type, y.v.Type), cmp.Compare(x.v.Value, y.v.Value))
	}
	slices.SortFunc(all, order)
	// Values that the same requests have say one thing: the first of each such set comes before the second of any.
	var first, twins []row
	sets := map[requestSet]bool{}
	for _, x := range all {
		if sets[*x.set] {
			twins = append(twins, x)
			continue
		}
		sets[*x.set] = true
		first = append(first, x)
	}
	list := append(first, twins...)
	list = list[:min(len(list), compareRows)]
	slices.SortFunc(list, order)
	bytes := (len(c.sample) + 7) / 8
	for i, x := range list {
		together := []int{}
		for j, y := range list {
			if i != j && *x.set == *y.set {
				together = append(together, j)
			}
		}
		rows = append(rows, api.TraceCompareRow{Attribute: toAPIAttribute(x.at), Value: *toAPIValue(x.v), Selected: float32(x.shares[0]), Others: float32(x.shares[1]),
			With: together, Has: base64.StdEncoding.EncodeToString(x.set[:bytes])})
	}
	return rows, same, len(all)
}
