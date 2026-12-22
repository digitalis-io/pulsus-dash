package policy

import (
	"maps"
	"slices"
	"strings"
)

// Where a rule's alerts go (#764, ALR-071): the three-valued walk of used-by over the labels the
// rule fixes, and whether a changed tree sends its alerts elsewhere.

// RuleIn is a rule as its destinations are computed: its uid ("" while unsaved), title, severity
// and spec labels.
type RuleIn struct {
	UID, Title, Severity string
	Labels               map[string]string
}

// known are the labels every alert of the rule has: the spec's; over them alertname,
// pulsus_rule_uid and alertstate=firing; and severity, the label else the rule's (a series' own can
// differ, which used-by treats as unknown). An empty title, severity or uid is unknown, and
// pulsus_state always is, even as a spec label.
func (r RuleIn) known() map[string]string {
	out := maps.Clone(r.Labels)
	if out == nil {
		out = map[string]string{}
	}
	if _, ok := out["severity"]; !ok {
		out["severity"] = r.Severity
	}
	out["alertname"], out["pulsus_rule_uid"], out["alertstate"] = r.Title, r.UID, "firing"
	for _, k := range []string{"severity", "alertname", "pulsus_rule_uid"} {
		if out[k] == "" {
			delete(out, k)
		}
	}
	delete(out, "pulsus_state")
	return out
}

// Placement is a node some of a rule's alerts may be placed at; Certain is whether all of them are.
type Placement struct {
	Node    *Node
	Certain bool
}

// Move is what a changed tree does to a rule's alerts.
type Move int

// MoveNone: they go where they went. Moved: they all go elsewhere. MayMove: some may, depending on
// labels the rule does not fix.
const (
	MoveNone Move = iota
	Moved
	MayMove
)

func isIn(known map[string]string) func(string) bool {
	return func(name string) bool { _, ok := known[name]; return ok }
}

// RulePlacements are the nodes the rule's alerts are or may be placed at, in tree order, and the
// sorted unknown labels that decide it (none when every placement is certain).
func (c *Compiled) RulePlacements(r RuleIn) (at []Placement, depends []string) {
	known := r.known()
	at = c.rulePlacements(known)
	return at, dependsOn(known, tree{c, at})
}

// tree is a compiled tree with a rule's placements in it.
type tree struct {
	c  *Compiled
	at []Placement
}

func (c *Compiled) rulePlacements(known map[string]string) []Placement {
	var out []Placement
	c.walk3(known, isIn(known), func(n *Node, p tri) {
		if p != triNo {
			out = append(out, Placement{Node: n, Certain: p == triYes})
		}
	})
	slices.SortFunc(out, func(a, b Placement) int { return slices.Compare(a.Node.At, b.Node.At) })
	return out
}

func allCertain(ps []Placement) bool {
	return !slices.ContainsFunc(ps, func(p Placement) bool { return !p.Certain })
}

// dependsOn are the sorted unknown labels left in the trees reduced for the rule; none for a tree
// whose placements are all certain.
func dependsOn(known map[string]string, ts ...tree) []string {
	out := []string{}
	isKnown := isIn(known)
	var walk func(n *cnode)
	walk = func(n *cnode) {
		for _, ch := range n.reduced(known, isKnown) {
			for i := range ch.matchers {
				if name := ch.matchers[i].name; !isKnown(name) && !slices.Contains(out, name) {
					out = append(out, name)
				}
			}
			walk(ch)
		}
	}
	for _, t := range ts {
		if !allCertain(t.at) {
			walk(t.c.root)
		}
	}
	slices.Sort(out)
	return out
}

// reduced are the node's children the rule's alerts can reach: not those a known label rules out,
// nor the siblings after a sure match without continue, which are never tried.
func (n *cnode) reduced(known map[string]string, isKnown func(string) bool) []*cnode {
	var out []*cnode
	for _, ch := range n.children {
		m := ch.match3(known, isKnown)
		if m == triNo {
			continue
		}
		out = append(out, ch)
		if m == triYes && !ch.cont {
			break
		}
	}
	return out
}

// unknownText are the node's matchers on unknown labels, sorted: the others surely hold.
func (n *cnode) unknownText(isKnown func(string) bool) []string {
	var out []string
	for i := range n.matchers {
		if !isKnown(n.matchers[i].name) {
			out = append(out, n.matchers[i].text)
		}
	}
	slices.Sort(out)
	return out
}

// sameReduced reports whether two nodes are equal once reduced for the rule: the target, and in
// order each child left with its unknown matchers, continue and subtree. Equal reduced trees route
// every alert of the rule the same way.
func sameReduced(a, b *cnode, known map[string]string, isKnown func(string) bool, target func(*Node) string) bool {
	if target(a.node) != target(b.node) {
		return false
	}
	return slices.EqualFunc(a.reduced(known, isKnown), b.reduced(known, isKnown), func(x, y *cnode) bool {
		return x.cont == y.cont && slices.Equal(x.unknownText(isKnown), y.unknownText(isKnown)) && sameReduced(x, y, known, isKnown, target)
	})
}

// targetsOf are the distinct targets of the placements, sorted.
func targetsOf(ps []Placement, target func(*Node) string) []string {
	out := make([]string, 0, len(ps))
	for _, p := range ps {
		if t := target(p.Node); !slices.Contains(out, t) {
			out = append(out, t)
		}
	}
	slices.SortFunc(out, strings.Compare)
	return out
}

// RuleMoves is what next, in place of now, does to the rule's alerts; target names where a node
// sends (the same text: the same place). With every placement certain in both trees only the
// targets decide. Otherwise the rule may move unless both trees have one and the same target or are
// equal once reduced for the rule: it may say so of a rule that does not move, never miss one that
// does.
func RuleMoves(now, next *Compiled, r RuleIn, target func(*Node) string) Move {
	known := r.known()
	return moves(tree{now, now.rulePlacements(known)}, tree{next, next.rulePlacements(known)}, known, target)
}

func moves(now, next tree, known map[string]string, target func(*Node) string) Move {
	a, b := targetsOf(now.at, target), targetsOf(next.at, target)
	same := slices.Equal(a, b)
	switch {
	case allCertain(now.at) && allCertain(next.at):
		if same {
			return MoveNone
		}
		return Moved
	case same && len(a) == 1, sameReduced(now.c.root, next.c.root, known, isIn(known), target):
		return MoveNone
	default:
		return MayMove
	}
}
