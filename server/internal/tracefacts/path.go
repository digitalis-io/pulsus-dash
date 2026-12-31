package tracefacts

import (
	"cmp"
	"slices"
)

// Waited says whether a step was waited for.
type Waited uint8

// Unsure: the trace can't tell.
const (
	No Waited = iota
	Yes
	Unsure
)

// Waited says whether the step at place i was waited for (T23-040): the first rule that fits decides.
func (t *Tree) Waited(i int32) Waited {
	c := t.Step(i)
	if t.Parent[i] < 0 {
		if i == 0 || t.MadeUp {
			return Yes
		}
		return Unsure // its parent wasn't received, or a ring was cut: who called it isn't known
	}
	p := t.Step(t.Parent[i])
	from, to := t.Times(i)
	pFrom, pTo := t.Times(t.Parent[i])
	inTime := to-pTo < grain(c.Start, p.Start)
	switch {
	case c.Flags&Running != 0 && p.Flags&Running == 0:
		return No
	case p.Kind == Producer && (c.Kind == Server || c.Kind == Consumer):
		return No
	case c.Kind == Consumer && (p.Kind == Server || p.Kind == Client || p.Kind == 0):
		if inTime {
			return Unsure // who sent it wasn't recorded
		}
		return No
	case inTime:
		return Yes
	case c.Kind != Server && c.Kind != 0: // the same process and clock: it went on
		return No
	case to-from > pTo-pFrom: // no clock makes it fit
		return No
	case c.Kind == Server && p.Kind == Client: // the clocks of the two sides differ
		return Yes
	}
	return Unsure
}

// grain is how exact two times are: some sources cut the beginnings to whole ms or µs and keep durations exact.
func grain(a, b int64) int64 {
	for _, g := range []int64{1e6, 1e3} {
		if a%g == 0 && b%g == 0 {
			return g
		}
	}
	return 1
}

// Stretch is a time in which one step held the request, ns after Tree.Start.
type Stretch struct {
	Step     int32 // -1: none did, between several beginnings
	From, To int64
	Unsure   int64 // how much of it steps cover of which nobody can tell whether they were waited for
}

// Path is who held the request, one stretch after the other, without a gap (T23-040).
func (t *Tree) Path() []Stretch { return t.path(func(step int32) int32 { return step }) }

// path is the path as told by those that by answers for the steps that held.
func (t *Tree) path(by func(step int32) int32) []Stretch {
	var out []Stretch
	t.walk(func(step int32, from, to, unsure int64) {
		step = by(step)
		if n := len(out); n > 0 && out[n-1].Step == step {
			out[n-1].From = from
			out[n-1].Unsure += unsure
			return
		}
		out = append(out, Stretch{step, from, to, unsure})
	})
	slices.Reverse(out)
	return out
}

// level is a step on the way down from the first one.
type level struct {
	step        int32
	kids        int32 // where its children that were waited for begin; the next to look at is the last one there is
	doubts      int32 // likewise the times that unsure children cover
	from, until int64 // it holds nothing before from; all after until is given away
}

// stack is the levels in pieces, so that a very deep one isn't copied when it grows.
type stack struct {
	pieces [][]level
	n      int
}

const stackPiece = 1024

func (s *stack) push(l level) {
	if s.n == stackPiece*len(s.pieces) {
		s.pieces = append(s.pieces, make([]level, stackPiece))
	}
	s.pieces[s.n/stackPiece][s.n%stackPiece] = l
	s.n++
}

func (s *stack) top() *level { return &s.pieces[(s.n-1)/stackPiece][(s.n-1)%stackPiece] }

type interval struct{ from, to int64 }

// walk goes back from the end of the first step and calls hold for each stretch, the last one first. A child holds from its
// beginning to its end, that which ended last first; what is left is the step's own. The stacks are its own: a trace may be a
// chain of all its steps.
func (t *Tree) walk(hold func(step int32, from, to, unsure int64)) {
	var levels stack
	var kids []int32
	var doubts []interval // none touching another
	enter := func(step int32, from, until int64) {
		l := level{step: step, kids: int32(len(kids)), doubts: int32(len(doubts)), from: from, until: until} //nolint:gosec // at most as many as steps
		t.below(step, func(k int32) {
			switch t.Waited(k) {
			case Yes:
				kids = append(kids, k)
			case Unsure:
				a, b := t.Times(k)
				doubts = append(doubts, interval{a, b})
			}
		})
		// The one that ended last is the last one; of those that ended together the one that began last.
		slices.SortFunc(kids[l.kids:], func(a, b int32) int {
			aFrom, aTo := t.Times(a)
			bFrom, bTo := t.Times(b)
			return cmp.Or(cmp.Compare(aTo, bTo), cmp.Compare(aFrom, bFrom), cmp.Compare(b, a))
		})
		doubts = append(doubts[:l.doubts], joined(doubts[l.doubts:])...)
		levels.push(l)
	}
	own := func(l *level, from int64) {
		if from >= l.until {
			return
		}
		unsure := int64(0)
		for len(doubts) > int(l.doubts) {
			d := doubts[len(doubts)-1]
			unsure += max(0, min(d.to, l.until)-max(d.from, from))
			if d.from < from {
				break // the rest of it may lie under an earlier stretch
			}
			doubts = doubts[:len(doubts)-1]
		}
		hold(l.step, from, l.until, unsure)
	}
	if t.MadeUp {
		enter(-1, 0, t.Length)
	} else {
		from, to := t.Times(0)
		enter(0, from, to)
	}
	for levels.n > 0 {
		l := levels.top()
		if last := len(kids) - 1; l.until > l.from && last >= int(l.kids) {
			k := kids[last]
			from, to := t.Times(k)
			if to > l.from { // else it ended before this one began, and so did all others
				kids = kids[:last]
				if from < l.until {
					from, to = max(from, l.from), min(to, l.until)
					own(l, to)
					l.until = from
					enter(k, from, to)
				}
				continue
			}
		}
		own(l, l.from)
		kids, doubts = kids[:l.kids], doubts[:l.doubts]
		levels.n--
	}
}

// joined makes one of the intervals that overlap, in place; the earliest comes first.
func joined(of []interval) []interval {
	slices.SortFunc(of, func(a, b interval) int { return cmp.Compare(a.from, b.from) })
	out := of[:0]
	for _, d := range of {
		if n := len(out); n > 0 && d.from <= out[n-1].to {
			out[n-1].to = max(out[n-1].to, d.to)
			continue
		}
		out = append(out, d)
	}
	return out
}
