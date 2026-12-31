package tracefacts

import (
	"cmp"
	"slices"
	"unicode/utf16"
)

// The rule that chooses what tells steps apart (T23-041), over the steps of any number of traces. The worker of the page has the
// same one for one trace; both are held against wire/fixtures/trace-splits.

const (
	// MaxSplitValues is how many values an attribute may have that splits a trace: as many as there are lanes.
	MaxSplitValues = 24
	// SplitCoverage is the share of the steps that must have it.
	SplitCoverage = 0.9
)

// Splits counts how the values of attributes change along the calls of traces. An attribute is known by its place.
type Splits struct {
	most   int // values of an attribute
	steps  int
	calls  [2]int // inner ones, remote ones
	each   []splitCount
	values []int32 // of each step of the trace that is added, attribute after attribute
}

type splitCount struct {
	known   map[string]int32
	long    int // of all values together, in UTF-16 units as the page counts
	steps   int
	changes [2]int
	out     bool // it has too many values
}

// NewSplits counts for n attributes, and gives up one that has more than most values.
func NewSplits(n, most int) *Splits {
	s := &Splits{most: most, each: make([]splitCount, n)}
	for i := range s.each {
		s.each[i].known = map[string]int32{}
	}
	return s
}

// Add counts a trace. text answers the text that a step has for attribute k, false when it has none or it isn't text.
func (s *Splits) Add(t *Tree, text func(k int, i int32) (string, bool)) {
	n := len(t.Order)
	s.values = slices.Grow(s.values[:0], n)[:n]
	s.steps += n
	for i := range n {
		if t.Parent[i] >= 0 {
			s.calls[t.remote(int32(i))]++ //nolint:gosec // at most n steps
		}
	}
	for k := range s.each {
		c := &s.each[k]
		for i := range n {
			s.values[i] = -1
			if c.out {
				continue
			}
			v, ok := text(k, int32(i)) //nolint:gosec // as above
			if !ok {
				continue
			}
			c.steps++
			at, known := c.known[v]
			if !known {
				if len(c.known) == s.most {
					c.out, c.known = true, nil
					continue
				}
				at = int32(len(c.known)) //nolint:gosec // few
				c.known[v] = at
				c.long += len(utf16.Encode([]rune(v)))
			}
			s.values[i] = at
		}
		if c.out {
			continue
		}
		for i, p := range t.Parent {
			if p >= 0 && s.values[i] >= 0 && s.values[p] >= 0 && s.values[i] != s.values[p] {
				c.changes[t.remote(int32(i))]++ //nolint:gosec // as above
			}
		}
	}
}

// remote is 1 when the step at place i, which has a parent, is the other side of a call: the parent sends and it receives.
func (t *Tree) remote(i int32) int {
	c, p := t.Step(i).Kind, t.Step(t.Parent[i]).Kind
	if (p == Client || p == Producer) && (c == Server || c == Consumer) {
		return 1
	}
	return 0
}

// Split is an attribute that can tell the steps apart.
type Split struct {
	At       int // the place of the attribute
	Values   int
	Coverage float64
	Score    float64
	long     int
}

// Steps is how many steps were counted.
func (s *Splits) Steps() int { return s.steps }

// Best are the attributes that can split, the best first; name answers how one is written, by which the last ties are broken.
// One whose score isn't above 0 tells no more than the names of the steps do.
func (s *Splits) Best(name func(k int) string) []Split {
	var out []Split
	for k := range s.each {
		if x := s.Of(k); x.Values >= 2 && x.Values <= MaxSplitValues && x.Coverage >= SplitCoverage {
			out = append(out, x)
		}
	}
	slices.SortFunc(out, func(a, b Split) int { return a.Compare(b, name(a.At), name(b.At)) })
	return out
}

// Compare is below 0 when a, written as nameA, splits better than b: a higher score, fewer values, shorter ones, or its name.
func (a Split) Compare(b Split, nameA, nameB string) int {
	return cmp.Or(cmp.Compare(b.Score, a.Score), cmp.Compare(a.Values, b.Values), cmp.Compare(a.long, b.long),
		slices.Compare(utf16.Encode([]rune(nameA)), utf16.Encode([]rune(nameB))))
}

// Of is what was counted for attribute k; without values when it had too many.
func (s *Splits) Of(k int) Split {
	c := &s.each[k]
	return Split{At: k, Values: len(c.known), Coverage: share(c.steps, s.steps), long: c.long,
		Score: share(c.changes[1], s.calls[1]) - share(c.changes[0], s.calls[0])}
}

// share of no calls is 0.
func share(n, of int) float64 {
	if of == 0 {
		return 0
	}
	return float64(n) / float64(of)
}
