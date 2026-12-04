package policy

// Failed is the first matcher of a node that did not hold, with the label's value (nil when the
// label is missing).
type Failed struct {
	Matcher string  `json:"matcher"`
	Value   *string `json:"value"`
}

// Step is one node of a routing trace.
type Step struct {
	RouteID   string  `json:"routeId"`
	Depth     int     `json:"depth"`
	Evaluated bool    `json:"evaluated"`
	Matched   bool    `json:"matched"`
	Continue  bool    `json:"continue"`
	Failed    *Failed `json:"failed,omitempty"`
}

// Match is one routing result: the node, its receiver reference and the alert's group.
type Match struct {
	Node        *Node
	Ref         string
	GroupLabels map[string]string
	GroupKey    string
	GroupHash   [32]byte
}

// Trace is a routing walk: every node reached, and the matches depth-first.
type Trace struct {
	Steps   []Step
	Matches []Match
}

// Route routes an alert's labels through the tree.
func (c *Compiled) Route(labels map[string]string) Trace { return Trace{} }
