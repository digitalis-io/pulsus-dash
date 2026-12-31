package tracefacts

// Waited says whether a step was waited for.
type Waited uint8

// Unsure: the trace can't tell.
const (
	No Waited = iota
	Yes
	Unsure
)

// Waited says whether the step at place i was waited for (T23-040).
func (t *Tree) Waited(i int32) Waited { return No }

// Stretch is a time in which one step held the request, ns after Tree.Start.
type Stretch struct {
	Step     int32 // -1: none did, between several beginnings
	From, To int64
	Unsure   int64 // how much of it steps cover of which nobody can tell whether they were waited for
}

// Path is who held the request, one stretch after the other, without a gap (T23-040).
func (t *Tree) Path() []Stretch { return nil }
