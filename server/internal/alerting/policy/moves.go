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

// RulePlacements is a stub.
func (c *Compiled) RulePlacements(RuleIn) (at []Placement, depends []string) { return nil, nil }

func allCertain(ps []Placement) bool {
	return !slices.ContainsFunc(ps, func(p Placement) bool { return !p.Certain })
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

// RuleMoves is a stub.
func RuleMoves(_, _ *Compiled, _ RuleIn, _ func(*Node) string) Move { return MoveNone }
