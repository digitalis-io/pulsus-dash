package tracefacts

import (
	"cmp"
	"slices"
)

// Failed is Step.Status of a step that failed.
const Failed uint8 = 2

// Call is one call between two places, which steps are told apart by (T23-047, ADR-0101). Both sides of it are one call.
type Call struct {
	From   int32 // the step that called: the one above, or the one that sent, when nobody recorded taking it
	Sent   int32 // the step that sent it, which may be further up in the same place; -1: none was recorded
	To     int32 // the step that took the call; -1: none did
	Failed bool  // one of the sides did
	Waited Waited
}

// Calls answers the calls of a trace, those that were taken first. value is where the step at a place of the tree is. ranThere: it is
// where a step ran, not what the step says of a call; then a step that sends from a place of its own has still sent.
//
// A call was taken by a step that is somewhere else than the one above it, or that is the other side of one that sends, which may be in the
// same place. A step that sends and has nothing below it that was taken or sends itself made a call that nobody recorded taking. So
// a client within a client is one call, and three attempts are three. A step that came twice counts once: the later one is among again, by
// its place.
func (t *Tree) Calls(value func(i int32) int32, ranThere bool) (calls []Call, again []bool) {
	n := int32(len(t.Order)) //nolint:gosec // at most as many as steps
	again, shared := t.twins()
	above := t.Parent
	if len(shared) > 0 {
		above = make([]int32, n)
		for i := range n {
			above[i] = t.caller(i, value, shared)
		}
	}
	var out []Call
	reached := make([]bool, n) // the step itself, or one below it in the same place, called somebody who is known
	reach := func(i int32) {   // all that are above i did
		for p := above[i]; p >= 0 && !reached[p]; p = above[p] {
			reached[p] = true
		}
	}
	last := make([]int32, n) // of the calls that a step sent the last one, in out; its own failure is of that one
	taken := make([]bool, n)
	for i := range n {
		last[i] = -1
	}
	for i := range n {
		p := above[i]
		if p < 0 || again[i] || value(i) == value(p) && (!t.sends(p) || !t.receives(i)) {
			continue
		}
		taken[i] = true
		reach(i)
		c := Call{From: p, Sent: p, To: i, Failed: t.Step(i).Status == Failed, Waited: t.waitedBy(p, i)}
		for range n { // steps of one id could make a ring
			if c.Sent < 0 || t.sends(c.Sent) {
				break
			}
			if up := above[c.Sent]; up >= 0 && !t.receives(c.Sent) && value(up) == value(p) {
				c.Sent = up
			} else {
				c.Sent = -1
			}
		}
		if c.Sent >= 0 {
			last[c.Sent] = int32(len(out)) //nolint:gosec // as above
		}
		out = append(out, c)
	}
	for i, k := range last {
		if k >= 0 && t.Step(int32(i)).Status == Failed { //nolint:gosec // as above
			out[k].Failed = true
		}
	}
	for i := range n {
		if t.sends(i) {
			reach(i)
		}
	}
	for i := range n {
		s := t.Step(i)
		if !t.sends(i) || reached[i] || again[i] || taken[i] && !ranThere {
			continue
		}
		c := Call{From: i, Sent: i, To: -1, Failed: s.Status == Failed, Waited: Yes}
		if s.Kind == Producer {
			c.Waited = No
		}
		out = append(out, c)
	}
	return out, again
}

// caller is the place of the step that called the one at place i, or of the one that it is within. Where both sides of a call have one id, the tree has
// all that is below either of them below the one that came first. The side that took the call was called by the one that sent it; and what is below
// belongs to the side in its own place, or else to the one that took the call, since that is who went on.
func (t *Tree) caller(i int32, value func(i int32) int32, shared map[uint64][]int32) int32 {
	if t.receives(i) {
		for _, k := range shared[t.Step(i).ID] {
			if t.sends(k) {
				return k
			}
		}
	}
	p := t.Parent[i]
	if p < 0 {
		return p
	}
	best, most := p, -1
	for _, k := range shared[t.Step(p).ID] {
		if k == i {
			continue
		}
		fits := 0
		if value(k) == value(i) {
			fits += 2
		}
		if t.receives(k) {
			fits++
		}
		if fits > most {
			best, most = k, fits
		}
	}
	return best
}

// Took reports whether the step at place i took a call from elsewhere or began a trace, by what it says itself. It is what a source
// can count of single steps.
func (t *Tree) Took(i int32) bool { return t.receives(i) || t.Began(i) }

// Began reports whether the step at place i says that nobody called it.
func (t *Tree) Began(i int32) bool { s := t.Step(i); return s.Parent == 0 && s.Flags&Orphan == 0 }

func (t *Tree) sends(i int32) bool { k := t.Step(i).Kind; return k == Client || k == Producer }

func (t *Tree) receives(i int32) bool { k := t.Step(i).Kind; return k == Server || k == Consumer }

// twins finds steps with one id. again tells by place which came twice: one of the same kind was there before. shared are the
// places of those that have an id in common where one took a call and another sent it, as some libraries have it: that is one call, too.
func (t *Tree) twins() (again []bool, shared map[uint64][]int32) {
	again = make([]bool, len(t.Order))
	twice := map[uint64][]int32{}
	for i := range t.Order {
		if s := t.at(i); s.Flags&Twice != 0 {
			twice[s.ID] = nil
		}
	}
	for i := range int32(len(t.Order)) { //nolint:gosec // at most as many as steps
		s := t.Step(i)
		same, ok := twice[s.ID]
		if !ok {
			continue
		}
		if slices.ContainsFunc(same, func(k int32) bool { return t.Step(k).Kind == s.Kind }) {
			again[i] = true
		} else {
			twice[s.ID] = append(same, i)
		}
	}
	for id, same := range twice {
		if !slices.ContainsFunc(same, t.receives) || !slices.ContainsFunc(same, t.sends) {
			delete(twice, id)
		}
	}
	return again, twice
}

// Link is all calls from one place to another.
type Link struct {
	From, To int32
	Calls    int64
}

// Tiers answers for each of n places the most links on a way to it from one that nobody calls. As long as there is a ring, its rarest link
// is left out; of equal ones that to the place where more requests begin. A place that calls itself is no ring.
func Tiers(n int, links []Link, begins []int64) []int32 {
	left := make([]Link, 0, len(links))
	for _, l := range links {
		if l.From != l.To {
			left = append(left, l)
		}
	}
	rarer := func(a, b Link) bool {
		return cmp.Or(cmp.Compare(a.Calls, b.Calls), cmp.Compare(begins[b.To], begins[a.To]), cmp.Compare(a.To, b.To), cmp.Compare(a.From, b.From)) < 0
	}
	for {
		of, tiers, whole := ringsOf(n, left)
		if whole {
			return tiers
		}
		rarest := map[int32]int{} // of each ring, or of several that hang together
		for i, l := range left {
			if of[l.From] == of[l.To] {
				if k, ok := rarest[of[l.From]]; !ok || rarer(l, left[k]) {
					rarest[of[l.From]] = i
				}
			}
		}
		kept := left[:0]
		for i, l := range left {
			if k, ok := rarest[of[l.From]]; ok && k == i && of[l.From] == of[l.To] {
				continue
			}
			kept = append(kept, l)
		}
		left = kept
	}
}

// ringsOf tells which places reach each other, by a number for each such set. whole: none do, and tiers are the longest ways.
func ringsOf(n int, links []Link) (of, tiers []int32, whole bool) {
	from := make([]int32, n+1)
	for _, l := range links {
		from[l.From+1]++
	}
	for i := range n {
		from[i+1] += from[i]
	}
	to, next := make([]int32, len(links)), append([]int32(nil), from...)
	for _, l := range links {
		to[next[l.From]] = l.To
		next[l.From]++
	}
	// Tarjan's way, with a stack of its own. Sets are numbered from the last ones called on.
	copy(next, from)
	of = make([]int32, n)
	seen, low := make([]int32, n), make([]int32, n)
	var way, open []int32
	clock, sets := int32(0), int32(0)
	for top := range int32(n) { //nolint:gosec // few
		if seen[top] != 0 {
			continue
		}
		way = append(way, top)
		for len(way) > 0 {
			i := way[len(way)-1]
			if seen[i] == 0 {
				clock++
				seen[i], low[i], of[i] = clock, clock, -1
				open = append(open, i)
			}
			if next[i] < from[i+1] {
				k := to[next[i]]
				next[i]++
				if seen[k] == 0 {
					way = append(way, k)
				} else if of[k] < 0 {
					low[i] = min(low[i], seen[k])
				}
				continue
			}
			way = way[:len(way)-1]
			if len(way) > 0 {
				p := way[len(way)-1]
				low[p] = min(low[p], low[i])
			}
			if low[i] == seen[i] {
				for {
					k := open[len(open)-1]
					open = open[:len(open)-1]
					of[k] = sets
					if k == i {
						break
					}
				}
				sets++
			}
		}
	}
	if int(sets) < n {
		return of, nil, false
	}
	// Each place is a set of its own, and whom it calls has a lower number.
	byNumber := make([]int32, n)
	for i, k := range of {
		byNumber[k] = int32(i) //nolint:gosec // few
	}
	tiers = make([]int32, n)
	for k := n - 1; k >= 0; k-- {
		i := byNumber[k]
		for _, x := range to[from[i]:from[i+1]] {
			tiers[x] = max(tiers[x], tiers[i]+1)
		}
	}
	return of, tiers, true
}
