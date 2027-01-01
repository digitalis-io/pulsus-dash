package tracefacts

import (
	"cmp"
	"slices"
)

// When somebody is named for a trace (T23-045).
const (
	namedShare  = 0.25 // of the whole
	unsureShare = 0.5  // of what the one who held longest held
)

// Holder says who held a trace longest, by what who answers for a step on the path: the same steps that the sentence of the
// trace's page names. ok is false when nobody may be named: no one held a quarter of it, or it is in doubt.
func Holder[K comparable](path []Stretch, who func(step int32) K) (longest K, share float64, ok bool) {
	top, share, doubt := holder(path, who)
	if doubt || share < namedShare {
		return longest, 0, false
	}
	return top, share, true
}

// InDoubt: nobody can tell who held the trace, since it can't be told whether other steps were waited for: in over half of the
// longest's time; or between several beginnings, for a quarter of the whole and no less than the longest held. A trace that
// nobody held for a quarter isn't in doubt.
func InDoubt[K comparable](path []Stretch, who func(step int32) K) bool {
	_, _, doubt := holder(path, who)
	return doubt
}

func holder[K comparable](path []Stretch, who func(step int32) K) (longest K, share float64, doubt bool) {
	if len(path) == 0 {
		return longest, 0, false
	}
	type held struct {
		who              K
		step             int32 // of its longest stretch
		ns, most, unsure int64
	}
	at := map[K]int{}
	var all []held
	var between int64 // unsure time that nobody held
	for _, s := range path {
		if s.Step < 0 {
			between += s.Unsure
			continue
		}
		k := who(s.Step)
		i, there := at[k]
		if !there {
			i = len(all)
			at[k] = i
			all = append(all, held{who: k, step: s.Step})
		}
		h, ns := &all[i], s.To-s.From
		h.ns += ns
		h.unsure += s.Unsure
		if ns > h.most {
			h.step, h.most = s.Step, ns
		}
	}
	var top held
	if len(all) > 0 {
		top = slices.MinFunc(all, func(a, b held) int { return cmp.Or(cmp.Compare(b.ns, a.ns), cmp.Compare(a.step, b.step)) })
	}
	whole := float64(path[len(path)-1].To - path[0].From)
	switch {
	case whole <= 0:
		return longest, 0, false
	case between > 0 && float64(between) >= namedShare*whole && between >= top.ns:
		return longest, 0, true
	case len(all) == 0:
		return longest, 0, false
	}
	share = float64(top.ns) / whole
	return top.who, share, share >= namedShare && float64(top.unsure) > unsureShare*float64(top.ns)
}
