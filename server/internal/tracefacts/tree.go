// Package tracefacts works out what a trace says: the tree of its steps, whether a step was waited for, who held the
// request, and which steps stand for all when there are too many. It is pure, and names no attribute (SRF-085). The
// pages work out the same in their worker; both are held against wire/fixtures/trace-held (T23-040).
package tracefacts

import (
	"cmp"
	"slices"
)

// Step is one step of a trace as it was received.
type Step struct {
	ID, Parent uint64 // 0: none
	Start, End int64  // ns since the epoch; End is 0 while it still runs
	Kind       uint8
	Status     uint8
	Flags      uint8 // NewTree adds to them
}

// The kinds of a step, as OTLP numbers them; 0 is not said.
const (
	Internal uint8 = iota + 1
	Server
	Client
	Producer
	Consumer
)

// What is odd about a step.
const (
	Orphan  uint8 = 1 << iota // its parent wasn't received
	Ring                      // a ring of parents was cut above it
	Twice                     // another step before it has its id
	Clock                     // it begins before its parent
	Running                   // it hasn't ended
)

// Tree is the steps of a trace depth first, siblings by start, end and id, so that the same trace has the same tree in
// whatever order it came. A step is known by its place in it.
type Tree struct {
	Order  []int32 // the step at each place, as numbered by at
	Parent []int32 // the place of the parent, -1 for none
	End    []int32 // the first place after all that is below
	Start  int64   // when the earliest step began, ns since the epoch
	Length int64   // from there to the latest time known
	// MadeUp: there are several beginnings, or only steps that lost their parents. Then all are held together by one
	// that isn't there. Else the step at place 0 is the first, and every other one without a parent is taken as below it.
	MadeUp bool
	at     func(i int) *Step
}

// NewTree orders the n steps that at answers; at least one. It sets their flags.
func NewTree(n int, at func(i int) *Step) *Tree {
	t := &Tree{Order: make([]int32, 0, n), Parent: make([]int32, 0, n), End: make([]int32, n), at: at}
	t.span(n)
	parent := t.parents(n)
	cutRings(parent, at)
	byStart := numbered(n)
	slices.SortFunc(byStart, func(a, b int32) int {
		x, y := at(int(a)), at(int(b))
		return cmp.Or(cmp.Compare(x.Start, y.Start), cmp.Compare(t.endOf(x), t.endOf(y)), cmp.Compare(x.ID, y.ID), cmp.Compare(a, b))
	})
	// The children of i are kids[next[i]:from[i+1]], by start; those without a parent are tops, true beginnings first.
	from := make([]int32, n+1)
	var tops []int32
	for _, i := range byStart {
		if p := parent[i]; p >= 0 {
			from[p+1]++
			if at(int(i)).Start < at(int(p)).Start {
				at(int(i)).Flags |= Clock
			}
		} else if at(int(i)).Flags&(Orphan|Ring) == 0 {
			tops = append(tops, i)
		}
	}
	begins := len(tops)
	for _, i := range byStart {
		if parent[i] < 0 && at(int(i)).Flags&(Orphan|Ring) != 0 {
			tops = append(tops, i)
		}
	}
	t.MadeUp = begins != 1 && len(tops) != 1
	for i := range n {
		from[i+1] += from[i]
	}
	kids, next := make([]int32, from[n]), slices.Clone(from[:n])
	for _, i := range byStart {
		if p := parent[i]; p >= 0 {
			kids[next[p]] = i
			next[p]++
		}
	}
	copy(next, from)
	place := byStart // no longer needed
	put := func(i, under int32) {
		place[i] = int32(len(t.Order)) //nolint:gosec // at most n
		t.Order, t.Parent = append(t.Order, i), append(t.Parent, under)
	}
	for _, top := range tops {
		put(top, -1)
		for i := top; ; {
			if next[i] < from[i+1] {
				k := kids[next[i]]
				next[i]++
				put(k, place[i])
				i = k
				continue
			}
			t.End[place[i]] = int32(len(t.Order)) //nolint:gosec // at most n
			if i == top {
				break
			}
			i = parent[i]
		}
	}
	return t
}

func numbered(n int) []int32 {
	out := make([]int32, n)
	for i := range out {
		out[i] = int32(i) //nolint:gosec // at most n steps
	}
	return out
}

// span finds the time the trace takes.
func (t *Tree) span(n int) {
	first := t.at(0)
	start, latest := first.Start, first.Start
	for i := range n {
		s := t.at(i)
		start, latest = min(start, s.Start), max(latest, s.Start, s.End)
		if s.End == 0 {
			s.Flags |= Running
		}
	}
	t.Start, t.Length = start, latest-start
}

// endOf is when s ended: the latest time known if it still runs, and not before it began.
func (t *Tree) endOf(s *Step) int64 {
	if s.End == 0 {
		return t.Start + t.Length
	}
	return max(s.Start, s.End)
}

// parents finds each step's parent, -1 for none. Of an id that is there twice the first step counts.
func (t *Tree) parents(n int) []int32 {
	at := t.at
	byID := numbered(n)
	slices.SortFunc(byID, func(a, b int32) int {
		return cmp.Or(cmp.Compare(at(int(a)).ID, at(int(b)).ID), cmp.Compare(a, b))
	})
	for k := 1; k < n; k++ {
		if s := at(int(byID[k])); s.ID == at(int(byID[k-1])).ID {
			s.Flags |= Twice
		}
	}
	parent := make([]int32, n)
	for i := range parent {
		s := at(i)
		parent[i] = -1
		if s.Parent == 0 {
			continue
		}
		k, ok := slices.BinarySearchFunc(byID, s.Parent, func(j int32, id uint64) int { return cmp.Compare(at(int(j)).ID, id) })
		if !ok {
			s.Flags |= Orphan
			continue
		}
		parent[i] = byID[k]
	}
	return parent
}

// cutRings takes the parent from one step of each ring: the one that began first.
func cutRings(parent []int32, at func(i int) *Step) {
	const way, sound = 1, 2
	seen := make([]uint8, len(parent))
	for i := range parent {
		k := int32(i) //nolint:gosec // at most n steps
		for k >= 0 && seen[k] == 0 {
			seen[k] = way
			k = parent[k]
		}
		ring := k >= 0 && seen[k] == way
		for j := int32(i); j >= 0 && seen[j] == way; j = parent[j] { //nolint:gosec // as above
			seen[j] = sound
		}
		if ring {
			first := k
			for j := parent[k]; j != k; j = parent[j] {
				a, b := at(int(j)), at(int(first))
				if a.Start < b.Start || a.Start == b.Start && a.ID < b.ID {
					first = j
				}
			}
			parent[first] = -1
			at(int(first)).Flags |= Ring
		}
	}
}

// Step is the step at place i.
func (t *Tree) Step(i int32) *Step { return t.at(int(t.Order[i])) }

// Times are when the step at place i began and ended, ns after Start.
func (t *Tree) Times(i int32) (from, to int64) {
	s := t.Step(i)
	return s.Start - t.Start, t.endOf(s) - t.Start
}

// below calls f with the places of the children of p; -1 is what holds several beginnings together.
func (t *Tree) below(p int32, f func(int32)) {
	k, end := p+1, int32(len(t.Order)) //nolint:gosec // at most n steps
	if p > 0 || p == 0 && t.MadeUp {
		end = t.End[p]
	}
	for ; k < end; k = t.End[k] {
		f(k)
	}
}
