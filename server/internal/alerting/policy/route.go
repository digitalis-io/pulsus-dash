package policy

import "maps"

// Failed is the first matcher of a node that did not hold, with the label's value (nil when the
// label is missing).
type Failed struct {
	Matcher string  `json:"matcher"`
	Value   *string `json:"value"`
}

// Step is one node of a routing trace; At is its place in the tree (Node.At).
type Step struct {
	RouteID   string  `json:"routeId"`
	At        []int   `json:"at"`
	Depth     int     `json:"depth"`
	Evaluated bool    `json:"evaluated"`
	Matched   bool    `json:"matched"`
	Continue  bool    `json:"continue"`
	Failed    *Failed `json:"failed,omitempty"`
}

// Match is one routing result: the node, its placement reference (the node's receiver reference,
// or OwnerRef of it at an owner-of-origin node, #703) and the alert's group.
type Match struct {
	Node        *Node
	Ref         string
	GroupLabels map[string]string
	GroupKey    string
	GroupHash   [32]byte
	// Incident is a match at an incident node: GroupKey is "" and GroupHash zero; the dispatcher
	// keys the group by the alert's incident (#694).
	Incident bool
}

// Trace is a routing walk: every node reached plus the siblings of matched nodes (not evaluated
// when a match stopped them), and the matches depth-first.
type Trace struct {
	Steps   []Step
	Matches []Match
}

// Route routes an alert's labels through the tree (§3.1): the root matches every alert; its
// children are tried in order, the first match wins unless it has continue, which lets the later
// siblings try; a matched node descends, and with no matching child it is itself the match. The
// dispatcher and the simulator both call it.
func (c *Compiled) Route(labels map[string]string) Trace {
	tr := Trace{Steps: []Step{{RouteID: c.root.node.ID, At: c.root.node.At, Evaluated: true, Matched: true}}}
	c.walk(c.root, labels, 0, &tr)
	return tr
}

func (c *Compiled) walk(n *cnode, labels map[string]string, depth int, tr *Trace) {
	matched, stopped := false, false
	for _, ch := range n.children {
		st := Step{RouteID: ch.node.ID, At: ch.node.At, Depth: depth + 1, Continue: ch.cont}
		if stopped {
			tr.Steps = append(tr.Steps, st)
			continue
		}
		st.Evaluated = true
		if f := ch.fail(labels); f != nil {
			st.Failed = f
			tr.Steps = append(tr.Steps, st)
			continue
		}
		st.Matched = true
		tr.Steps = append(tr.Steps, st)
		c.walk(ch, labels, depth+1, tr)
		matched = true
		stopped = !ch.cont
	}
	if !matched {
		tr.Matches = append(tr.Matches, match(n.node, labels))
	}
}

// fail is the node's first matcher that does not hold, or nil.
func (n *cnode) fail(labels map[string]string) *Failed {
	for i := range n.matchers {
		m := &n.matchers[i]
		if m.holds(labels) {
			continue
		}
		f := &Failed{Matcher: m.text}
		if v, ok := labels[m.name]; ok {
			f.Value = &v
		}
		return f
	}
	return nil
}

// match is the alert's group at a node: groupBy's labels that are present, or every label. At an
// incident node the group is the alert's incident, known only at dispatch: no key, no labels.
func match(n *Node, labels map[string]string) Match {
	ref := n.Ref
	if n.Owner {
		ref = OwnerRef(n.Ref)
	}
	if n.Incident {
		return Match{Node: n, Ref: ref, GroupLabels: map[string]string{}, Incident: true}
	}
	var gl map[string]string
	if n.All {
		gl = maps.Clone(labels)
		if gl == nil {
			gl = map[string]string{}
		}
	} else {
		gl = make(map[string]string, len(n.GroupBy))
		for _, k := range n.GroupBy {
			if v, ok := labels[k]; ok {
				gl[k] = v
			}
		}
	}
	key := GroupKey(ref, gl)
	return Match{Node: n, Ref: ref, GroupLabels: gl, GroupKey: key, GroupHash: GroupHash(key)}
}
