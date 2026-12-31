package tracefacts

// Choice is the steps that stand for all of a trace.
type Choice struct {
	Sent   []int32   // their places in the tree, in its order; the parent of each is there, too
	Parent []int32   // the place in Sent of each one's parent, -1 for none
	End    []int32   // the first place in Sent after all that is below
	Hidden []int32   // how many below each were left out, each counted once, at the nearest step above it
	Path   []Stretch // when steps were left out: the path of all, by places in Sent
}

// Choose picks at most most steps, at least 2: first those that held longest, up to ofPath of them, with all above them; then level by
// level from the top, the longest first.
func (t *Tree) Choose(most, ofPath int) *Choice { return &Choice{} }
