package tracefacts

// Failed is Step.Status of a step that failed.
const Failed uint8 = 2

// Call is one call between two places, which steps are told apart by (T23-047, ADR-0101). Both sides of it are one call.
type Call struct {
	From   int32 // the step that called: the one above, or the one that sent, when nobody recorded taking it
	To     int32 // the step that took the call; -1: none did
	Failed bool  // one of the sides did
	Waited Waited
}

// Calls answers the calls of a trace. Not yet.
func (t *Tree) Calls(func(i int32) int32, bool) []Call { return nil }

// Link is all calls from one place to another.
type Link struct {
	From, To int32
	Calls    int64
}

// Tiers isn't there yet.
func Tiers(n int, _ []Link, _ []int64) []int32 { return make([]int32, n) }
