package dispatch

import "slices"

// Copy is one placement of an episode (§4.2): a group, the group's receiver reference, and the
// routes of the routed version placing the episode there (nil for a legacy copy).
type Copy struct {
	Group    [32]byte
	Ref      string
	RouteIDs []string
}

// Placed is one of a fingerprint's episodes with its copies: every copy carries the episode's
// content.
type Placed struct {
	Episode
	Copies []Copy
}

// FoldPlaced folds ev into the fingerprint's placed episodes (start order) and returns the new
// list; eps is not changed (§4.2). Fold decides the episodes; an episode Fold opens (a start not
// in eps) is placed by place, at its opening only; every other keeps its copies, so a label change
// or a same-tick restate inside an open episode moves nothing.
func FoldPlaced(eps []Placed, ev Event, place func(Episode) []Copy) []Placed {
	plain := make([]Episode, len(eps))
	copies := make(map[int64][]Copy, len(eps))
	for i, p := range eps {
		plain[i] = p.Episode
		copies[p.Start.UnixNano()] = p.Copies
	}
	after := Fold(plain, ev)
	out := make([]Placed, 0, len(after))
	for _, e := range after {
		cs, ok := copies[e.Start.UnixNano()]
		if !ok {
			cs = place(e)
		}
		out = append(out, Placed{Episode: e, Copies: slices.Clone(cs)})
	}
	return out
}

// leftCopies are the copies of an alert that ended unseen, one for each group.
func leftCopies(eps []Placed) []Copy {
	var out []Copy
	for _, p := range eps {
		for _, c := range p.Copies {
			if p.Unseen == unseenOpen && !slices.ContainsFunc(out, func(x Copy) bool { return x.Group == c.Group }) {
				out = append(out, c)
			}
		}
	}
	return out
}

// Place re-places an open episode at a switch (§4.1 (a)): cur are its copies, to the copies the
// new version routes it to. For each reference of to, the copies of cur in groups of that
// reference are kept (a routed one takes the route ids of to's copy in the same group, else of
// every copy of to with that reference), and when none is, to's copies of that reference are
// added; the copies of cur whose reference to does not route to are dropped (withdrawn).
func Place(cur, to []Copy) (keep, add, drop []Copy) {
	refs := map[string]bool{}
	for _, c := range to {
		refs[c.Ref] = true
	}
	held := map[string]bool{}
	for _, c := range cur {
		if !refs[c.Ref] {
			drop = append(drop, c)
			continue
		}
		held[c.Ref] = true
		if c.RouteIDs != nil {
			c.RouteIDs = idsFor(to, c)
		}
		keep = append(keep, c)
	}
	for _, c := range to {
		if !held[c.Ref] {
			add = append(add, c)
		}
	}
	return keep, add, drop
}

// idsFor is the route ids for a kept copy: those of to's copy in its group, else every route of
// to with its reference.
func idsFor(to []Copy, c Copy) []string {
	for _, t := range to {
		if t.Group == c.Group {
			return slices.Clone(t.RouteIDs)
		}
	}
	var ids []string
	for _, t := range to {
		if t.Ref == c.Ref {
			for _, id := range t.RouteIDs {
				if !slices.Contains(ids, id) {
					ids = append(ids, id)
				}
			}
		}
	}
	return ids
}
