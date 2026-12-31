package tracefacts

import (
	"cmp"
	"iter"
	"slices"
)

// Choice is the steps that stand for all of a trace.
type Choice struct {
	Sent   []int32   // their places in the tree, in its order; the parent of each is there, too
	Parent []int32   // the place in Sent of each one's parent, -1 for none
	End    []int32   // the first place in Sent after all that is below
	Hidden []int32   // how many below each were left out, each counted once, at the nearest step above it
	Path   []Stretch // when steps were left out: the path of all, by places in Sent
}

// Choose picks at most most steps, at least 2: first those that held longest, up to ofPath of them, with all above them;
// then level by level from the top, the longest first. A step on the path that isn't sent gives its stretches to the next
// one above it that is, and one without a parent to the first step.
func (t *Tree) Choose(most, ofPath int) *Choice {
	n := len(t.Order)
	place := make([]int32, n) // in Sent; before that -1 for a step that was chosen
	if n <= most {
		for i := range place {
			place[i] = -1
		}
		return t.choice(place, n)
	}
	left := most
	choose := func(i int32) {
		if place[i] == 0 {
			place[i] = -1
			left--
		}
	}
	choose(0)
	if k := t.End[0]; t.MadeUp && int(k) < n { // two beginnings show that there are several
		choose(k)
	}
	for _, i := range t.longest(ofPath) {
		need := 0
		for k := i; k >= 0 && place[k] == 0; k = t.Parent[k] {
			need++
		}
		if need > left {
			break
		}
		for k := i; k >= 0 && place[k] == 0; k = t.Parent[k] {
			choose(k)
		}
	}
	for level := range t.levels() {
		level = slices.DeleteFunc(level, func(i int32) bool { return place[i] != 0 })
		if len(level) > left {
			slices.SortFunc(level, func(a, b int32) int {
				aFrom, aTo := t.Times(a)
				bFrom, bTo := t.Times(b)
				return cmp.Or(cmp.Compare(bTo-bFrom, aTo-aFrom), cmp.Compare(a, b))
			})
			level = level[:left]
		}
		for _, i := range level {
			choose(i)
		}
		if left == 0 {
			break
		}
	}
	return t.choice(place, most)
}

// longest are the steps that held anything, the longest first, at most most.
func (t *Tree) longest(most int) []int32 {
	held := make([]int64, len(t.Order))
	t.walk(func(step int32, from, to, _ int64) {
		if step >= 0 {
			held[step] += to - from
		}
	})
	var out []int32
	for i, h := range held {
		if h > 0 {
			out = append(out, int32(i)) //nolint:gosec // at most n steps
		}
	}
	slices.SortFunc(out, func(a, b int32) int { return cmp.Or(cmp.Compare(held[b], held[a]), cmp.Compare(a, b)) })
	return slices.Clone(out[:min(most, len(out))])
}

// levels are the places of the steps by how far they are from the top. In the tree's order none is more than one level below
// the lowest before it.
func (t *Tree) levels() iter.Seq[[]int32] {
	depth := make([]int32, len(t.Order))
	var ends []int32 // of each level in all
	for i, p := range t.Parent {
		switch {
		case p >= 0:
			depth[i] = depth[p] + 1
		case i > 0 && !t.MadeUp: // it is taken as below the first step
			depth[i] = 1
		}
		if int(depth[i]) == len(ends) {
			ends = append(ends, 0)
		}
		ends[depth[i]]++
	}
	next := make([]int32, len(ends))
	for d := range ends[1:] {
		next[d+1] = ends[d]
		ends[d+1] += ends[d]
	}
	all := make([]int32, len(t.Order))
	for i, d := range depth {
		all[next[d]] = int32(i) //nolint:gosec // at most n steps
		next[d]++
	}
	return func(yield func([]int32) bool) {
		from := int32(0)
		for _, end := range ends {
			if !yield(all[from:end]) {
				return
			}
			from = end
		}
	}
}

// choice is the answer for the steps whose place is -1, sent of them.
func (t *Tree) choice(place []int32, sent int) *Choice {
	c := &Choice{Sent: make([]int32, 0, sent), Parent: make([]int32, 0, sent), End: make([]int32, sent), Hidden: make([]int32, sent)}
	// From here on a step that isn't sent has -2 less the place of who stands for it, -1 for nobody.
	standsFor := func(i int32) int32 {
		if p := place[i]; p < 0 {
			return -2 - p
		}
		return place[i]
	}
	for i := range place {
		p := t.Parent[i]
		if place[i] == -1 {
			place[i] = int32(len(c.Sent))     //nolint:gosec // at most n steps
			c.Sent = append(c.Sent, int32(i)) //nolint:gosec // as above
			if p >= 0 {
				p = place[p]
			}
			c.Parent = append(c.Parent, p)
			continue
		}
		by := int32(-1)
		switch {
		case p >= 0:
			by = standsFor(p)
		case !t.MadeUp:
			by = 0
		}
		if place[i] = -2 - by; by >= 0 {
			c.Hidden[by]++
		}
	}
	for i := sent - 1; i >= 0; i-- {
		c.End[i] = max(c.End[i], int32(i)+1) //nolint:gosec // as above
		if p := c.Parent[i]; p >= 0 {
			c.End[p] = max(c.End[p], c.End[i])
		}
	}
	if sent < len(place) {
		c.Path = t.path(func(step int32) int32 {
			if step < 0 {
				return step
			}
			return standsFor(step)
		})
	}
	return c
}
