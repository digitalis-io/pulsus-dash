package policy

import (
	"crypto/sha256"
	"encoding/hex"
	"maps"
	"slices"
	"strconv"
	"strings"

	"github.com/google/uuid"
)

// The blast radius of a contact point (#635 §3.4, ALR-063): the routes that place alerts under it
// and the rules that use it.

// UsedBy is a contact point's routes and rules (§3.4). Rules are listed by uid, at most
// MaxUsedRules; Groups is nil unless Scope is "all".
type UsedBy struct {
	ContactPoint  string      `json:"contactPoint"`
	Routes        []UsedRoute `json:"routes"`
	Rules         []UsedRule  `json:"rules"`
	Scope         string      `json:"scope"`
	RulesTotal    int         `json:"rulesTotal"`
	PossibleRules int         `json:"possibleRules"`
	Groups        *int        `json:"groups,omitempty"`
	// Complete is false when Scope is "readable", PossibleRules > 0 or RulesTotal > MaxUsedRules.
	Complete bool `json:"complete"`
	// Deletable: no policy version that can still send and no group names it (#771).
	Deletable bool   `json:"deletable"`
	Digest    string `json:"digest"`
	// SendingOff: no dispatcher works, and the server's own setting is off (not in the digest).
	SendingOff bool `json:"sendingOff,omitempty"`
}

// UsedRoute is a node whose placement reference is the contact point.
type UsedRoute struct {
	RouteID    string   `json:"routeId"`
	Name       string   `json:"name"`
	Path       []string `json:"path"`
	Versions   []string `json:"versions"`
	Explicit   bool     `json:"explicit"`
	ViaDefault bool     `json:"viaDefault"`
}

// UsedRule is a rule that uses the contact point: Basis observed, predicted or possible.
type UsedRule struct {
	UID      string   `json:"uid"`
	Title    string   `json:"title"`
	Basis    string   `json:"basis"`
	RouteIDs []string `json:"routeIds"`
}

// The bases of a used rule.
const (
	BasisObserved  = "observed"
	BasisPredicted = "predicted"
	BasisPossible  = "possible"
)

// MaxUsedRules is the most rules a used-by answer lists.
const MaxUsedRules = 2000

// The reasons a contact point delete is refused (§3.3).
const (
	ReasonOrgWide = "org_wide_required"
	ReasonConfirm = "confirm_required"
	ReasonChanged = "used_by_changed"
)

// UsedByRefusal is a refused contact point delete: Reason, and the used-by answer it was judged by.
type UsedByRefusal struct {
	Reason string
	UsedBy UsedBy
}

func (e *UsedByRefusal) Error() string {
	return "policy: the contact point delete was refused: " + e.Reason
}

// UsedVersion is a version used-by reads: the routed version, and the head when it differs.
type UsedVersion struct {
	Version int64
	Comp    *Compiled
}

// UsedRuleIn is a rule used-by evaluates: a live rule the caller reads, with its head spec labels.
type UsedRuleIn struct {
	ID         uuid.UUID
	UID, Title string
	Labels     map[string]string
}

// UsedByInput is what a used-by answer is computed from (§3.4), read in one transaction.
type UsedByInput struct {
	ContactPoint string
	IsDefault    bool
	// Versions: the routed version first, then the head when it differs.
	Versions []UsedVersion
	Rules    []UsedRuleIn
	// Observed are the rule_routes rows of the rules, by rule: route ids of the routed version.
	Observed  map[uuid.UUID][]string
	ScopeAll  bool
	Deletable bool
	Groups    int
	// SendingOff is copied to the answer.
	SendingOff bool
}

// tri is a three-valued truth: no, unknown, yes (Kleene: and = min, or = max, not = 2 − x).
type tri int

const (
	triNo tri = iota
	triUnknown
	triYes
)

func triNot(a tri) tri { return 2 - a }

// match3 is a node's three-valued match: a matcher on a label the rule's spec does not fix is
// unknown.
func (n *cnode) match3(known map[string]string, isKnown func(string) bool) tri {
	out := triYes
	for i := range n.matchers {
		m := &n.matchers[i]
		if !isKnown(m.name) {
			out = min(out, triUnknown)
			continue
		}
		if !m.holds(known) {
			return triNo
		}
	}
	return out
}

// placements3 is, per node id a rule's alert can reach, whether it is placed there.
func (c *Compiled) placements3(known map[string]string, isKnown func(string) bool) map[string]tri {
	out := map[string]tri{}
	c.walk3(known, isKnown, func(n *Node, p tri) { out[n.ID] = p })
	return out
}

// walk3 is the walk of Route with three-valued matches: it visits every node a rule's alert can
// reach with whether the alert is placed there, which it is when no child matched.
func (c *Compiled) walk3(known map[string]string, isKnown func(string) bool, visit func(*Node, tri)) {
	var walk func(n *cnode, reach tri)
	walk = func(n *cnode, reach tri) {
		matched, stopped := triNo, triNo
		for _, ch := range n.children {
			m := ch.match3(known, isKnown)
			eff := min(m, triNot(stopped))
			if r := min(reach, eff); r != triNo {
				walk(ch, r)
			}
			matched = max(matched, eff)
			if !ch.cont {
				stopped = max(stopped, m)
			}
		}
		visit(n.node, min(reach, triNot(matched)))
	}
	walk(c.root, triYes)
}

// usesRef reports whether a node's placement reference is the contact point's: its uid (an owner
// node's @owner:uid too), or while it is the default @default (and @owner:@default).
func usesRef(n *Node, uid string, isDefault bool) (explicit, viaDefault bool) {
	return n.Ref == uid, isDefault && n.Ref == DefaultRef
}

// Uses reports whether a node of the version places alerts under the contact point.
func (c *Compiled) Uses(uid string, isDefault bool) bool {
	return slices.ContainsFunc(c.NodeIDs(), func(id string) bool {
		n, _ := c.Node(id)
		explicit, via := usesRef(n, uid, isDefault)
		return explicit || via
	})
}

// UsedByOf computes a contact point's used-by answer (§3.4): the nodes of the versions whose
// placement reference is the contact point; each rule's first basis that applies: observed (a
// rule_routes row at a listed routed node), predicted (the three-valued walk places it at a listed
// node through known matchers only), possible (through an unknown one). Known labels are the spec's
// labels, alertname, pulsus_rule_uid and alertstate=firing; any other (severity unless the spec
// sets it, pulsus_state) is unknown.
func UsedByOf(in UsedByInput) UsedBy {
	ub := UsedBy{ContactPoint: in.ContactPoint, Routes: []UsedRoute{}, Rules: []UsedRule{}, Scope: "readable", Deletable: in.Deletable,
		SendingOff: in.SendingOff}
	if in.ScopeAll {
		ub.Scope = "all"
		g := in.Groups
		ub.Groups = &g
	}
	byRoute := map[string]int{}
	routedListed := map[string]bool{}
	listed := map[string]bool{}
	for vi, v := range in.Versions {
		ver := strconv.FormatInt(v.Version, 10)
		for _, id := range sortedNodeIDs(v.Comp) {
			n, _ := v.Comp.Node(id)
			explicit, via := usesRef(n, in.ContactPoint, in.IsDefault)
			if !explicit && !via {
				continue
			}
			listed[id] = true
			if vi == 0 {
				routedListed[id] = true
			}
			if i, ok := byRoute[id]; ok {
				ub.Routes[i].Versions = append(ub.Routes[i].Versions, ver)
				continue
			}
			byRoute[id] = len(ub.Routes)
			ub.Routes = append(ub.Routes, UsedRoute{RouteID: id, Name: n.Name, Path: slices.Clone(n.Path), Versions: []string{ver}, Explicit: explicit,
				ViaDefault: via})
		}
	}
	if len(ub.Routes) > 0 {
		for _, r := range in.Rules {
			u, ok := usedRule(in, r, routedListed, listed)
			if !ok {
				continue
			}
			ub.RulesTotal++
			if u.Basis == BasisPossible {
				ub.PossibleRules++
			}
			ub.Rules = append(ub.Rules, u)
		}
	}
	slices.SortFunc(ub.Rules, func(a, b UsedRule) int { return strings.Compare(a.UID, b.UID) })
	digestRules := ub.Rules
	if len(ub.Rules) > MaxUsedRules {
		ub.Rules = ub.Rules[:MaxUsedRules]
	}
	ub.Complete = ub.Scope == "all" && ub.PossibleRules == 0 && ub.RulesTotal <= MaxUsedRules
	ub.Digest = usedByDigest(ub, digestRules)
	return ub
}

// usedRule is the rule's basis and routes, or false when it does not use the contact point.
func usedRule(in UsedByInput, r UsedRuleIn, routedListed, listed map[string]bool) (UsedRule, bool) {
	var obs []string
	for _, id := range in.Observed[r.ID] {
		if routedListed[id] && !slices.Contains(obs, id) {
			obs = append(obs, id)
		}
	}
	if len(obs) > 0 {
		slices.Sort(obs)
		return UsedRule{UID: r.UID, Title: r.Title, Basis: BasisObserved, RouteIDs: obs}, true
	}
	known := maps.Clone(r.Labels)
	if known == nil {
		known = map[string]string{}
	}
	known["alertname"], known["pulsus_rule_uid"], known["alertstate"] = r.Title, r.UID, "firing"
	isKnown := func(name string) bool { _, ok := known[name]; return ok }
	best := triNo
	var ids []string
	for _, v := range in.Versions {
		for id, p := range v.Comp.placements3(known, isKnown) {
			if !listed[id] || p == triNo {
				continue
			}
			best = max(best, p)
			if !slices.Contains(ids, id) {
				ids = append(ids, id)
			}
		}
	}
	if best == triNo {
		return UsedRule{}, false
	}
	slices.Sort(ids)
	basis := BasisPredicted
	if best == triUnknown {
		basis = BasisPossible
	}
	return UsedRule{UID: r.UID, Title: r.Title, Basis: basis, RouteIDs: ids}, true
}

// usedByDigest is SHA-256("ub1\n" ‖ scope ‖ "\n" ‖ the sorted routeId@version ‖ "\n" ‖ the sorted
// visible uid:basis ‖ "\n" ‖ deletable), as "sha256:" + hex.
func usedByDigest(ub UsedBy, rules []UsedRule) string {
	var routes, rs []string
	for _, r := range ub.Routes {
		for _, v := range r.Versions {
			routes = append(routes, r.RouteID+"@"+v)
		}
	}
	for _, r := range rules {
		rs = append(rs, r.UID+":"+r.Basis)
	}
	slices.Sort(routes)
	slices.Sort(rs)
	h := sha256.Sum256([]byte("ub1\n" + ub.Scope + "\n" + strings.Join(routes, ",") + "\n" + strings.Join(rs, ",") + "\n" +
		strconv.FormatBool(ub.Deletable)))
	return "sha256:" + hex.EncodeToString(h[:])
}

// sortedNodeIDs are the version's node ids in path order (the root first).
func sortedNodeIDs(c *Compiled) []string {
	var out []string
	var walk func(n *cnode)
	walk = func(n *cnode) {
		out = append(out, n.node.ID)
		for _, ch := range n.children {
			walk(ch)
		}
	}
	walk(c.root)
	return out
}

// PointRef is a contact point as the list counts its routes (#763).
type PointRef struct {
	UID       string
	IsDefault bool
}

// RouteCounts is len(UsedByOf(…).Routes) per point uid: the distinct routes of the versions whose
// placement reference is the point, in one pass over the trees (#763 §3.1).
func RouteCounts(versions []UsedVersion, points []PointRef) map[string]int {
	routes := map[string]map[string]bool{} // by reference: the route ids that place alerts under it
	for _, v := range versions {
		for _, id := range v.Comp.NodeIDs() {
			n, _ := v.Comp.Node(id)
			if routes[n.Ref] == nil {
				routes[n.Ref] = map[string]bool{}
			}
			routes[n.Ref][id] = true
		}
	}
	out := make(map[string]int, len(points))
	for _, p := range points {
		used := len(routes[p.UID])
		if p.IsDefault {
			for id := range routes[DefaultRef] {
				if !routes[p.UID][id] {
					used++
				}
			}
		}
		out[p.UID] = used
	}
	return out
}
