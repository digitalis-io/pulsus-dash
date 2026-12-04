package dispatch

// Copy is one placement of an episode (§4.2): a group, the group's receiver reference, and the
// routes of the routed version placing the episode there (nil for a legacy copy).
type Copy struct {
	Group    [32]byte
	Ref      string
	RouteIDs []string
}

// Placed is one of a fingerprint's episodes with its copies.
type Placed struct {
	Episode
	Copies []Copy
}

// FoldPlaced folds ev into the fingerprint's placed episodes (start order) and returns the new
// list; eps is not changed.
func FoldPlaced(eps []Placed, ev Event, place func(Episode) []Copy) []Placed { return eps }

// Place re-places an open episode at a switch (§4.1 (a)): cur are its copies, to the copies the
// new version routes it to.
func Place(cur, to []Copy) (keep, add, drop []Copy) { return nil, nil, nil }
