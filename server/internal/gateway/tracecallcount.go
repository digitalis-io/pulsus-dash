package gateway

import (
	"cmp"
	"hash/maphash"
	"math"
	"slices"
	"strconv"
	"strings"
	"sync"

	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	traceplan "github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/traces"
	"github.com/digitalis-io/pulsus-dash/server/internal/tracefacts"
)

const (
	callBoxes = 500
	callPairs = 2000
	// What is held while a sample is counted: bytes of values, pairs of who calls whom, and for each attribute that may name what
	// records nothing how many texts of what length.
	callHeld, callPairsHeld       = 1 << 20, 20_000
	callTextsHeld, callTextLength = 200, 256
	// callSameSide is the share of the recorded calls with one text that must go to one place, for the text to be able to name it.
	callSameSide = 0.9
	// callShortText is how many bytes the texts of an attribute with many of them may have on average for it to be read.
	callShortText = 64
)

// callPlace is a value of what splits, by the steps of the sample.
type callPlace struct {
	value           pulsusdb.TraceValue
	took, tookWhole int64 // steps that took a call or began a request, as the source counts them; those of whole traces
	arrived, failed int64 // the same, and also those that differ from the step above
	begins          int64
	ns              []int64 // of those that arrived
}

// callSum is the calls of one kind.
type callSum struct {
	n, failed    int64
	waited, told int64 // known to be waited for, of those of which that is known
	ns           []int64
}

func (c *callSum) add(x tracefacts.Call) {
	c.n++
	if x.Failed {
		c.failed++
	}
	if x.Waited != tracefacts.Unsure {
		c.told++
	}
	if x.Waited == tracefacts.Yes {
		c.waited++
	}
}

func (c *callSum) join(o *callSum) {
	c.n, c.failed, c.waited, c.told, c.ns = c.n+o.n, c.failed+o.failed, c.waited+o.waited, c.told+o.told, append(c.ns, o.ns...)
}

// sendKind is by what calls that are sent are alike: from where, by a step of what name, and with what texts that may name the other side.
type sendKind struct {
	from  int32
	name  uint64 // a hash
	texts [callOutside]int16
}

// takenKind is calls that are alike and went to one place.
type takenKind struct {
	sendKind
	to   int32
	fine bool // the step that sent them didn't fail
}

// What a step has instead of the number of a text: nothing, or one that isn't held, as it is too long, no text, or one too many.
const (
	noText      = -1
	refusedText = -2
)

// outsideText is what is known of an attribute that may name what records nothing.
type outsideText struct {
	known    map[pulsusdb.TraceValue]int16
	texts    []pulsusdb.TraceValue
	sent     map[int16]int64           // calls that nobody recorded taking, by text
	fresh    int64                     // of these, those with a text that the step above doesn't have
	inner    int64                     // the same of steps within a place that send nothing
	placed   map[int16]map[int32]int64 // recorded calls by text and by who took them
	fineSent map[int16]bool            // those of calls that nobody recorded taking and that didn't fail
	fine     int64                     // steps that sent, have one and didn't fail
	taken    int64                     // those that have one and whose call was recorded
}

// callTally counts the calls of a sample of traces, one trace after the other, by reads that run at once.
type callTally struct {
	split traceplan.Attribute
	names []traceplan.Attribute
	fixed bool // the first of names was asked for
	seed  maphash.Seed

	mu                                                  sync.Mutex
	traces, parts, orphans, unnamed, otherSide, dropped int
	seen                                                int      // traces that were answered
	unusable                                            int      // steps
	nobody                                              callLuck // calls of which it isn't known who was called
	unanswered                                          callLuck // calls to a box whose name nobody answered by, and which may be another name of somebody who records
	refused                                             int      // calls that nobody took, with a text of the attribute that was asked for that can't be held
	matched, matchedWhole                               int64
	at                                                  map[pulsusdb.TraceValue]int32
	places                                              []*callPlace
	room                                                int
	pairs                                               map[[2]int32]*callSum
	sent                                                map[sendKind]*callSum // that nobody recorded taking
	taken                                               map[takenKind]int64   // that somebody did
	fine                                                int64                 // steps that sent a call and didn't fail
	// blind: an attribute that may tell who was called couldn't be looked at.
	blind             bool
	texts             []outsideText
	sentAll, innerAll int64
}

func newCallTally(split traceplan.Attribute, names []traceplan.Attribute, fixed bool) *callTally {
	c := &callTally{split: split, names: names, fixed: fixed, seed: maphash.MakeSeed(), at: map[pulsusdb.TraceValue]int32{}, pairs: map[[2]int32]*callSum{},
		sent: map[sendKind]*callSum{}, taken: map[takenKind]int64{}, texts: make([]outsideText, callOutside)}
	for i := range c.texts {
		c.texts[i] = outsideText{known: map[pulsusdb.TraceValue]int16{}, sent: map[int16]int64{}, fineSent: map[int16]bool{}, placed: map[int16]map[int32]int64{}}
	}
	return c
}

// asked are the attributes to read of each step.
func (c *callTally) asked() []traceplan.Attribute {
	if c.split.Scope == "" {
		return c.names
	}
	return append([]traceplan.Attribute{c.split}, c.names...)
}

// place is the number of a value; -1 when there are too many to hold.
func (c *callTally) place(v pulsusdb.TraceValue) int32 {
	at, ok := c.at[v]
	if !ok {
		if c.room += len(v.Value) + 200; c.room > callHeld {
			return -1
		}
		at = int32(len(c.places)) //nolint:gosec // bounded by the room
		c.at[v] = at
		c.places = append(c.places, &callPlace{value: v})
	}
	return at
}

// text is the number of a step's text for the k-th name, or why it has none. The one that was asked for may also be a number.
func (c *callTally) text(s *pulsusdb.StepOf, k int) int16 {
	v := s.Values[len(s.Values)-len(c.names)+k]
	asked := k == 0 && c.fixed
	if v.Type == "" || v.Type == "string" && v.Value == "" {
		return noText
	}
	x, most := &c.texts[k], callTextsHeld
	if asked {
		most = callBoxes
	}
	at, ok := x.known[v]
	if !ok {
		if v.Type == pulsusdb.ListValue || v.Type != "string" && !asked || len(v.Value) > callTextLength || len(x.texts) == most {
			return refusedText
		}
		at = int16(len(x.texts)) //nolint:gosec // few
		v.Value = strings.Clone(v.Value)
		x.known[v], x.texts = at, append(x.texts, v)
	}
	return at
}

// callTrace is what is counted of a trace: small, since a read holds its traces until its end.
type callTrace struct {
	matched  int // how many steps the query found
	unusable int
	part     bool
	unnamed  bool
	steps    []callStepOf // in the order of the tree
	calls    []tracefacts.Call
}

// callStepOf is a step of it.
type callStepOf struct {
	in, parent          int32 // places: of c.places, of the tree
	name                uint64
	ns                  int64
	texts               [callOutside]int16
	kind, status, flags uint8
	took, begins        bool
	again               bool // it came twice, and this is the later one
}

// take reads off a trace what is counted of it later: only when a read has ended it is known whether its traces are whole.
func (c *callTally) take(x *pulsusdb.StepsOf, matched int) callTrace {
	out := callTrace{matched: matched, unusable: x.Unusable}
	if len(x.Steps) == 0 {
		return out
	}
	tree := tracefacts.NewTree(len(x.Steps), func(i int) *tracefacts.Step { return &x.Steps[i].Step })
	out.part, _ = partOf(x)
	out.steps = make([]callStepOf, len(x.Steps))
	c.mu.Lock()
	for i := range out.steps {
		at := int32(i) //nolint:gosec // at most 100 steps, here and below
		s := &x.Steps[tree.Order[i]]
		v := valueOf(s, c.split, 0)
		if v.Type == pulsusdb.ListValue {
			v, out.unnamed = pulsusdb.TraceValue{}, true
		}
		one := callStepOf{in: c.place(v), parent: tree.Parent[i], name: maphash.String(c.seed, s.Name), ns: s.End - s.Start,
			kind: s.Kind, status: s.Status, flags: s.Flags, took: tree.Took(at), begins: tree.Began(at)}
		for k := range one.texts {
			if one.texts[k] = noText; k < len(c.names) {
				one.texts[k] = c.text(s, k)
			}
		}
		out.steps[i] = one
	}
	c.mu.Unlock()
	calls, again := tree.Calls(func(i int32) int32 { return out.steps[i].in }, c.split.Scope == "resource")
	out.calls = calls
	for i := range out.steps {
		out.steps[i].again = again[i]
	}
	return out
}

// add counts the traces of a read that has ended. stopped: the source stopped it early, so each of them may be a part.
func (c *callTally) add(traces []callTrace, stopped bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for i := range traces {
		c.one(&traces[i], stopped)
	}
}

func (c *callTally) one(x *callTrace, stopped bool) {
	c.seen++
	if c.unusable += x.unusable; len(x.steps) == 0 {
		return
	}
	whole := !x.part && !stopped
	c.traces++
	c.matched += int64(x.matched)
	if whole {
		c.matchedWhole += int64(x.matched)
	} else if x.part {
		c.parts++
	}
	if x.unnamed {
		c.unnamed++
	}
	arrived := make([]bool, len(x.steps))
	for _, call := range x.calls {
		if call.To >= 0 {
			arrived[call.To] = true
			c.took(call, x.steps)
		} else if whole { // else the step that took it may be one that wasn't answered
			c.lost(call, x.steps)
		}
	}
	for i := range x.steps {
		s := &x.steps[i]
		if s.again {
			continue
		}
		if p := s.parent; p >= 0 && s.in == x.steps[p].in && !arrived[i] && s.kind != tracefacts.Client && s.kind != tracefacts.Producer {
			c.innerAll++
			for k, v := range s.texts {
				if v >= 0 && v != x.steps[p].texts[k] {
					c.texts[k].inner++
				}
			}
		}
		if whole && s.flags&tracefacts.Orphan != 0 && (s.kind == tracefacts.Server || s.kind == tracefacts.Consumer) {
			c.orphans++
		}
		if s.in < 0 {
			c.dropped++
			continue
		}
		place := c.places[s.in]
		if s.took {
			place.took++
			if whole {
				place.tookWhole++
			}
		}
		if s.begins {
			place.begins++
		}
		if s.took || arrived[i] {
			place.arrived++
			if s.status == tracefacts.Failed {
				place.failed++
			}
			place.ns = append(place.ns, s.ns)
		}
	}
}

// took counts a call that somebody recorded taking.
func (c *callTally) took(call tracefacts.Call, steps []callStepOf) {
	s := &steps[call.From]
	from, to := s.in, steps[call.To].in
	if from < 0 || to < 0 {
		return
	}
	pair := c.pairs[[2]int32{from, to}]
	if pair == nil {
		if len(c.pairs) == callPairsHeld {
			c.dropped++
			return
		}
		pair = &callSum{}
		c.pairs[[2]int32{from, to}] = pair
	}
	pair.add(call)
	if call.Sent < 0 {
		return
	}
	s = &steps[call.Sent]
	c.hasSent(s, true)
	c.taken[takenKind{sendKind{from: from, name: s.name, texts: s.texts}, to, s.status != tracefacts.Failed}]++
	for i, v := range s.texts {
		if v >= 0 {
			if c.texts[i].placed[v] == nil {
				c.texts[i].placed[v] = map[int32]int64{}
			}
			c.texts[i].placed[v][to]++
		}
	}
}

// hasSent looks at which names a step that sent a call has, and whether it failed.
func (c *callTally) hasSent(s *callStepOf, taken bool) {
	fine := s.status != tracefacts.Failed
	if fine {
		c.fine++
	}
	for i, v := range s.texts {
		x := &c.texts[i]
		if v == noText {
			continue
		}
		if fine {
			x.fine++
		}
		if taken {
			x.taken++
		} else if fine {
			x.fineSent[v] = true
		}
	}
}

// lost counts a call that nobody recorded taking.
func (c *callTally) lost(call tracefacts.Call, steps []callStepOf) {
	s := &steps[call.From]
	if s.in < 0 {
		return
	}
	c.hasSent(s, false)
	if c.fixed && s.texts[0] == refusedText {
		c.refused++
	}
	k := sendKind{from: s.in, name: s.name, texts: s.texts}
	sum := c.sent[k]
	if sum == nil {
		sum = &callSum{}
		c.sent[k] = sum
	}
	sum.add(call)
	sum.ns = append(sum.ns, s.ns)
	c.sentAll++
	for i, v := range k.texts {
		if v >= 0 {
			c.texts[i].sent[v]++
			if s.parent < 0 || steps[s.parent].texts[i] != v {
				c.texts[i].fresh++
			}
		}
	}
}

// naming are the places in names of the attributes that name what records nothing, in the order in which they are tried: as T23-041 chooses what
// splits, a text is to be new at a call to elsewhere and not within a place. An attribute whose texts go to several places that did record is none: it
// says how somebody was called, not who. One with a single text comes after all others, since it tells nothing apart.
func (c *callTally) naming() []int {
	type choice struct {
		at, texts, long int
		score           float64
	}
	var out []choice
	for i := range c.names {
		x := &c.texts[i]
		one := choice{at: i, texts: len(x.sent), score: shareOf(x.fresh, c.sentAll) - shareOf(x.inner, c.innerAll)}
		for v := range x.sent {
			one.long += len(x.texts[v].Value)
		}
		if i == 0 && c.fixed {
			one.score = math.Inf(1)
		} else if one.texts == 0 || one.texts > tracefacts.MaxSplitValues || one.score <= 0 || !x.oneSided() || c.ofReasons(i) {
			continue
		}
		out = append(out, one)
	}
	slices.SortFunc(out, func(x, y choice) int {
		alone := func(c choice) int {
			if c.texts == 1 && !math.IsInf(c.score, 1) {
				return 1
			}
			return 0
		}
		return cmp.Or(cmp.Compare(alone(x), alone(y)), cmp.Compare(y.score, x.score), cmp.Compare(x.texts, y.texts), cmp.Compare(x.long, y.long),
			cmp.Compare(c.names[x.at].Text(), c.names[y.at].Text()))
	})
	places := make([]int, len(out))
	for i, x := range out {
		places[i] = x.at
	}
	return places
}

// oneSided: of the recorded calls with one text nearly all go to one place.
func (x *outsideText) oneSided() bool {
	var most, all int64
	for _, to := range x.placed {
		var top int64
		for _, n := range to {
			all += n
			top = max(top, n)
		}
		most += top
	}
	return float64(most) >= callSameSide*float64(all)
}

func shareOf(n, of int64) float64 {
	if of <= 0 {
		return 0
	}
	return float64(n) / float64(of)
}

// p95 is what 95 of 100 took at most; nil of none.
func p95(ns []int64) *int64 {
	if len(ns) == 0 {
		return nil
	}
	slices.Sort(ns)
	return &ns[(len(ns)*95+99)/100-1]
}

// callNumbers is what the source counted.
type callNumbers struct {
	by          []traceplan.Attribute // what splits
	seconds     float64
	exact       bool // now, and before if there was a day before, are of all calls
	now, before groupsRead
	counted     bool       // else found is known
	found       int64      // how many steps the query finds in all
	usual       *callTally // the sample of a day before
}

// callBox is a box of the map.
type callBox struct {
	value         pulsusdb.TraceValue
	name          *traceplan.Attribute // of one that records nothing
	recorded      bool
	sampled       bool
	seen          bool // in the sample
	begins        int64
	count, failed int64
	p95           *int64
	rate          *float64 // calls a second
	usual         *api.TraceCallUsual
	untold        callLuck // calls that may have been to it
}

// callLuck is how many calls there were and how many of them failed.
type callLuck struct{ n, failed int64 }

func (b *callBox) compare(o *callBox) int {
	rate := func(b *callBox) float64 {
		if b.rate == nil {
			return -1
		}
		return *b.rate
	}
	name := func(b *callBox) string {
		if b.name == nil {
			return ""
		}
		return b.name.Text()
	}
	return cmp.Or(cmp.Compare(rate(o), rate(b)), cmp.Compare(o.count, b.count), cmp.Compare(name(b), name(o)), cmp.Compare(b.value.Type, o.value.Type),
		cmp.Compare(b.value.Value, o.value.Value), -compareBool(b.recorded, o.recorded))
}

func compareBool(a, b bool) int {
	switch {
	case a == b:
		return 0
	case a:
		return 1
	}
	return -1
}

func usualOf(count, failed int64, p95 *int64) *api.TraceCallUsual {
	return &api.TraceCallUsual{Count: count, Failed: float32(shareOf(failed, count)), P95Ns: p95}
}

// callLink is the calls between two boxes.
type callLink struct {
	from, to *callBox
	callSum
	part int64       // of n, those that whole traces alone tell
	each [2]*float64 // calls a second that one of the sample stands for; one of whole traces alone
	rate *float64
}

// answer puts the boxes and the calls together. All reads are over.
func (c *callTally) answer(n *callNumbers, out *api.TraceCallsResponse, s *leftOut) error {
	boxes, scale, err := c.boxes(n, s)
	if err != nil {
		return err
	}
	if n.exact {
		beside := 0
		for _, b := range boxes {
			if b.sampled && b.count > 0 {
				beside++
			}
		}
		if beside > 0 {
			s.info(counted(beside, "value has no step that says that it took a call, so its numbers are the sample's, without a day before", "values have no step that says that they took a call, so their numbers are the sample's, without a day before"))
		}
	}
	links := c.links(boxes[:len(c.places)], &boxes, out, scale)
	c.say(s, boxes[:len(c.places)])

	used := map[*callBox]bool{}
	for _, l := range links {
		used[l.from], used[l.to] = true, true
	}
	boxes = slices.DeleteFunc(boxes, func(b *callBox) bool { return b.count == 0 && !used[b] })
	slices.SortFunc(boxes, (*callBox).compare)
	if len(boxes) > callBoxes {
		s.missing("only the " + strconv.Itoa(callBoxes) + " values with the most calls are here, of " + strconv.Itoa(len(boxes)))
		boxes = boxes[:callBoxes]
	}
	place := make(map[*callBox]int32, len(boxes))
	begins := make([]int64, len(boxes))
	for i, b := range boxes {
		place[b], begins[i] = int32(i), b.begins //nolint:gosec // at most 500
	}
	links = slices.DeleteFunc(links, func(l *callLink) bool {
		_, from := place[l.from]
		_, to := place[l.to]
		return !from || !to
	})
	slices.SortFunc(links, func(x, y *callLink) int {
		return cmp.Or(cmp.Compare(y.n, x.n), cmp.Compare(place[x.from], place[y.from]), cmp.Compare(place[x.to], place[y.to]))
	})
	if len(links) > callPairs {
		s.missing("only the " + strconv.Itoa(callPairs) + " most frequent calls are here, of " + strconv.Itoa(len(links)))
		links = links[:callPairs]
	}
	ways := make([]tracefacts.Link, len(links))
	for i, l := range links {
		ways[i] = tracefacts.Link{From: place[l.from], To: place[l.to], Calls: l.n}
	}
	tiers := tracefacts.Tiers(len(boxes), ways, begins)

	out.Traces, out.Nodes, out.Calls = c.traces, make([]api.TraceCallNode, len(boxes)), make([]api.TraceCall, len(links))
	for i, b := range boxes {
		x := api.TraceCallNode{Id: i, Value: toAPIValue(b.value), Count: b.count, Rate: toFloat32(b.rate), Failed: float32(shareOf(b.failed, b.count)), P95Ns: b.p95,
			Usual: b.usual, Recorded: b.recorded}
		if b.seen {
			tier := int(tiers[i])
			x.Tier = &tier
		}
		if b.name != nil {
			at := toAPIAttribute(*b.name)
			x.Attribute = &at
		}
		if b.sampled {
			x.Sampled = &b.sampled
		}
		if b.untold.n > 0 {
			x.Untold = &api.TraceCallUntold{Count: b.untold.n, Failed: float32(shareOf(b.untold.failed, b.untold.n))}
		}
		out.Nodes[i] = x
	}
	for i, l := range links {
		x := api.TraceCall{From: int(ways[i].From), To: int(ways[i].To), Count: &l.n, Rate: toFloat32(l.rate), Failed: float32(shareOf(l.failed, l.n))}
		if l.told > 0 {
			waited := float32(shareOf(l.waited, l.told))
			x.Waited = &waited
		}
		out.Calls[i] = x
	}
	return nil
}

func toFloat32(v *float64) *float32 {
	if v == nil {
		return nil
	}
	x := float32(*v)
	return &x
}

// boxes are first those of the sample, in the order of c.places, then those that the source alone knows. scale is how many calls a second one call
// of the sample stands for; of whole traces alone it is another number. nil: that can't be told.
func (c *callTally) boxes(n *callNumbers, s *leftOut) (boxes []*callBox, scale func(whole bool) *float64, err error) {
	names := namesOf(n.by, n.now.counts, n.before.counts)
	now, before := map[groupKey]*groupNumbers{}, map[groupKey]*groupNumbers{}
	if n.exact {
		if now, err = names.groups(n.now); err == nil {
			before, err = names.groups(n.before)
		}
		if err != nil {
			return nil, nil, err
		}
		if names.unsure() {
			s.info(nilsTaken)
		}
	}
	var all int64 // calls of the source
	for _, x := range now {
		all += x.count
	}
	of := [2]int64{c.matched, c.matchedWhole} // steps of the sample that stand for them
	if n.exact {
		of = [2]int64{}
		for _, p := range c.places {
			of[0], of[1] = of[0]+p.took, of[1]+p.tookWhole
		}
	} else {
		all = n.found
	}
	scale = func(whole bool) *float64 {
		k := of[0]
		if whole {
			k = of[1]
		}
		if !n.exact && !n.counted || k <= 0 {
			return nil
		}
		v := float64(all) / float64(k) / n.seconds
		return &v
	}
	for _, p := range c.places {
		b := &callBox{value: p.value, recorded: true, seen: true, begins: p.begins}
		k := groupKey{p.value}
		if x := now[k]; x != nil {
			b.exact(x, before[k], n.seconds)
			delete(now, k)
		} else {
			b.sampled, b.count, b.failed, b.p95, b.rate = true, p.arrived, p.failed, p95(p.ns), times(scale(false), p.arrived)
			if n.usual != nil {
				if at, ok := n.usual.at[p.value]; ok && n.usual.places[at].arrived > 0 {
					u := n.usual.places[at]
					b.usual = usualOf(u.arrived, u.failed, p95(u.ns))
				}
			}
		}
		boxes = append(boxes, b)
	}
	for k, x := range now {
		b := &callBox{value: k[0], recorded: true}
		b.exact(x, before[k], n.seconds)
		boxes = append(boxes, b)
	}
	return boxes, scale, nil
}

func (b *callBox) exact(now, before *groupNumbers, seconds float64) {
	rate := float64(now.count) / seconds
	b.count, b.failed, b.p95, b.rate = now.count, now.failed, now.p95, &rate
	if before != nil {
		b.usual = usualOf(before.count, before.failed, before.p95)
	}
}

func times(scale *float64, n int64) *float64 {
	if scale == nil {
		return nil
	}
	v := *scale * float64(n)
	return &v
}

// links are the calls between boxes. A call that nobody recorded taking goes to who was called (whose), whose side must be late, lost or
// down; else to a box for the text that names it, or to one for all of which nobody says where they went. Those boxes are added to all.
func (c *callTally) links(places []*callBox, all *[]*callBox, out *api.TraceCallsResponse, scale func(whole bool) *float64) []*callLink {
	at := map[[2]*callBox]*callLink{}
	var links []*callLink
	add := func(from int32, to *callBox, sum *callSum, whole bool) {
		k := [2]*callBox{places[from], to}
		l := at[k]
		if l == nil {
			l = &callLink{from: k[0], to: to}
			at[k] = l
			links = append(links, l)
			// Its share of the calls that its caller took, times how often that is called; or as often as the sample stands for.
			l.each = [2]*float64{scale(false), scale(true)}
			if p, b := c.places[from], places[from]; !b.sampled && b.rate != nil {
				for i, took := range []int64{p.took, p.tookWhole} {
					if took > 0 {
						v := *b.rate / float64(took)
						l.each[i] = &v
					}
				}
			}
		}
		l.join(sum)
		if whole {
			l.part += sum.n
		}
	}
	for k, sum := range c.pairs {
		add(k[0], places[k[1]], sum, false)
	}
	naming := c.naming()
	order := make([]api.TraceAttribute, len(naming))
	for i, k := range naming {
		order[i] = toAPIAttribute(c.names[k])
	}
	out.Outside = &order
	type outsideKey struct {
		name int
		text int16
	}
	outside := map[outsideKey]*callBox{}
	called, may := c.whose()
	like := c.likes()
	for k, sum := range c.sent {
		if to, ok := called[k]; ok {
			c.otherSide += int(sum.n)
			add(k.from, places[to], &callSum{n: sum.n, failed: sum.failed, waited: sum.waited, told: sum.told}, true)
			continue
		}
		key := outsideKey{-1, -1}
		for _, i := range naming {
			if c.mayName(i, k, like[lostName{k.from, k.name}]) {
				key = outsideKey{i, k.texts[i]}
				break
			}
		}
		mayBe, luck := may[k], &c.nobody
		if key.name >= 0 {
			mayBe, luck = c.mayBeToo(key.name, key.text, mayBe, like[lostName{k.from, k.name}]), &c.unanswered
		}
		if key.name < 0 || len(mayBe) > 0 {
			luck.n, luck.failed = luck.n+sum.n, luck.failed+sum.failed
		}
		for _, to := range mayBe {
			places[to].untold.n, places[to].untold.failed = places[to].untold.n+sum.n, places[to].untold.failed+sum.failed
		}
		b := outside[key]
		if b == nil {
			b = &callBox{sampled: true, seen: true}
			if key.name >= 0 {
				b.name, b.value = &c.names[key.name], c.texts[key.name].texts[key.text]
			}
			outside[key] = b
			*all = append(*all, b)
		}
		add(k.from, b, sum, true)
	}
	// Always in one order, so that the same traces give the same numbers to the last digit.
	slices.SortFunc(links, func(x, y *callLink) int {
		return cmp.Or(cmp.Compare(x.from.value.Type, y.from.value.Type), cmp.Compare(x.from.value.Value, y.from.value.Value))
	})
	rates := map[*callBox]float64{}
	ns := map[*callBox][]int64{}
	for _, l := range links {
		if (l.n == l.part || l.each[0] != nil) && (l.part == 0 || l.each[1] != nil) {
			var v float64
			for i, n := range []int64{l.n - l.part, l.part} {
				if n > 0 {
					v += *l.each[i] * float64(n)
				}
			}
			l.rate = &v
		}
		if l.to.recorded {
			continue
		}
		l.to.count, l.to.failed = l.to.count+l.n, l.to.failed+l.failed
		ns[l.to] = append(ns[l.to], l.ns...)
		if l.rate != nil {
			rates[l.to] += *l.rate
		}
	}
	for _, b := range outside {
		b.p95 = p95(ns[b])
		if v, ok := rates[b]; ok {
			b.rate = &v
		}
	}
	return links
}

// mayHaveBeen writes the places to which calls of nobody may have been, those with the most of them first.
func mayHaveBeen(places []*callBox) string {
	places = slices.DeleteFunc(slices.Clone(places), func(b *callBox) bool { return b.untold.n == 0 })
	slices.SortFunc(places, func(x, y *callBox) int { return cmp.Or(cmp.Compare(y.untold.n, x.untold.n), x.compare(y)) })
	var names []string
	for _, b := range places[:min(len(places), 3)] {
		name := b.value.Value
		if b.value.Type == "" {
			name = "steps without the attribute"
		}
		if cut := strings.ToValidUTF8(name[:min(len(name), 60)], ""); cut != name {
			name = cut + "…"
		}
		names = append(names, name)
	}
	if n := len(places) - len(names); n > 0 {
		names = append(names, counted(n, "other", "others"))
	}
	return strings.Join(names, ", ")
}

// say says what the sample doesn't tell.
func (c *callTally) say(s *leftOut, places []*callBox) {
	if c.parts > 0 {
		s.info(counted(c.parts, "trace has over 100 steps or reaches far beyond the time, so a part of it was looked at", "traces have over 100 steps or reach far beyond the time, so a part of each was looked at") + "; calls of the others aren't here")
	}
	if c.orphans > 0 {
		s.info(counted(c.orphans, "call was taken from a step that wasn't received, so who made it isn't known", "calls were taken from steps that weren't received, so who made them isn't known"))
	}
	if c.otherSide > 0 {
		s.info(counted(c.otherSide, "call has no step of who took it, and is counted for where others like it go", "calls have no step of who took them, and are counted for where others like them go"))
	}
	if c.nobody.n > 0 {
		text := counted(int(c.nobody.n), "call has no step of who took it, and it isn't known who was called", "calls have no step of who took them, and it isn't known who was called")
		if c.nobody.failed > 0 {
			text += "; " + strconv.FormatInt(c.nobody.failed, 10) + " of them failed"
		}
		if may := mayHaveBeen(places); may != "" && c.unanswered.n == 0 {
			text += "; some may have been to " + may
		}
		s.info(text)
	}
	if c.unanswered.n > 0 {
		s.info(counted(int(c.unanswered.n), "call went only to where nobody ever answered, so it may have been to another one", "calls went only to where nobody ever answered, so those may have been to others") +
			"; some may have been to " + mayHaveBeen(places))
	}
	if c.refused > 0 {
		s.info(counted(c.refused, "call has a value of the attribute that was asked for which can't name a box: it is too long, a list, or one of too many", "calls have values of the attribute that was asked for which can't name a box: they are too long, lists, or too many"))
	}
	if c.unnamed > 0 {
		s.info(counted(c.unnamed, "trace has a step whose value is a list or too long, shown as a step without one", "traces have steps whose value is a list or too long, shown as steps without one"))
	}
	s.unusable(c.unusable)
	if c.dropped > 0 {
		s.missing("the attribute has very many values, of which not all were counted")
	}
}

// pickOutside takes the attributes that seem to say what a step calls: steps that send have them as text and others don't, and not each its own. After them come
// those that may still tell who was called.
func pickOutside(ns []pulsusdb.TraceNumber) []traceplan.Attribute {
	type seen struct {
		total, none [2]float64 // of steps that send, and of others
		values      int
		listed      float64
		long        int // bytes of those listed
	}
	all := totalsOf(ns)
	each := map[traceplan.Attribute]*seen{}
	for i := range ns {
		side, total, ok := sideOf(&ns[i])
		if !ok {
			continue
		}
		for _, l := range ns[i].Labels {
			at, is := traceplan.ParseLabel(l.Key)
			if !is || at.Scope != "span" {
				continue
			}
			x := each[at]
			if x == nil {
				x = &seen{}
				each[at] = x
			}
			switch {
			case total:
				x.total[side] = ns[i].Value
			case l.TraceValue == saidNone:
				x.none[side] = ns[i].Value
			case side == selected && l.Type == "string":
				x.values++
				x.listed += ns[i].Value
				x.long += len(l.Value)
			}
		}
	}
	type choice struct {
		at     traceplan.Attribute
		values int
		score  float64
		have   [2]float64
		rest   bool // it may tell who was called, but doesn't tell steps that send from others
	}
	var list []choice
	for at, x := range each {
		c := choice{at: at, values: x.values, have: [2]float64{x.total[0] - x.none[0], x.total[1] - x.none[1]}}
		c.score = c.have[0]/max(1, float64(all[0])) - c.have[1]/max(1, float64(all[1]))
		if x.values == 0 {
			continue
		}
		// With 24 values of the same weight the ten listed would have ten parts of 24. One with more can't name boxes, but if its texts are
		// short, as addresses are, they tell who was called and who wasn't.
		many := x.values >= compareValues && x.listed < 0.4*c.have[0]
		// One of which each call has its own, such as a number of a request, tells nothing and would only make calls differ.
		if c.rest = c.score <= 0 || many; c.rest && (2*c.have[0] < float64(all[0]) || many && (x.long > callShortText*x.values || x.listed < float64(2*x.values))) {
			continue
		}
		list = append(list, c)
	}
	slices.SortFunc(list, func(x, y choice) int {
		return cmp.Or(compareBool(x.rest, y.rest), cmp.Compare(y.score, x.score), -compareBool(x.values > 1, y.values > 1), cmp.Compare(len(x.at.Key), len(y.at.Key)), cmp.Compare(x.at.Key, y.at.Key))
	})
	var out []traceplan.Attribute
	alike := map[[2]float64]bool{}
	for _, again := range []bool{false, true} {
		for _, c := range list {
			if len(out) < callOutside && alike[c.have] == again && !slices.Contains(out, c.at) {
				alike[c.have] = true
				out = append(out, c.at)
			}
		}
	}
	return out
}
