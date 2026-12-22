package policy

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// The limits of a destinations answer (#764).
const (
	MaxMovedRules  = 200
	maxLabelNames  = 50
	maxLabelValues = 50
	// rulesPerCheck is how many rules are evaluated between two looks at the context.
	rulesPerCheck = 100
)

// Why nobody is notified at a node.
const (
	NobodyNoDefault     = "no_default"
	NobodyMissing       = "missing"
	NobodyNoIntegration = "no_integration"
)

// DestRequest is a destinations question: a Draft tree in place of the head (nil: none), one Rule
// (nil: every rule the caller reads), and the caller's readable rules.
type DestRequest struct {
	Draft    []byte
	Rule     *RuleIn
	Readable core.RuleSet
}

// DestPoint is a contact point as a destination names it.
type DestPoint struct {
	UID  string `json:"uid"`
	Name string `json:"name"`
}

// Destination is one place a rule's alerts go: the node, and its contact point (nil: none) or, with
// OwnerOfOrigin, the owner of the origin and the contact point as the fallback.
type Destination struct {
	At            []int      `json:"at"`
	RouteID       string     `json:"routeId"`
	RouteName     string     `json:"routeName"`
	OwnerOfOrigin bool       `json:"ownerOfOrigin"`
	Certain       bool       `json:"certain"`
	ContactPoint  *DestPoint `json:"contactPoint"`
	Nobody        string     `json:"nobody,omitempty"`
}

// RouteDest is a node of the shown tree with the numbers of rules placed there.
type RouteDest struct {
	At           []int      `json:"at"`
	RouteID      string     `json:"routeId"`
	ContactPoint *DestPoint `json:"contactPoint"`
	Nobody       string     `json:"nobody,omitempty"`
	Certain      int        `json:"certain"`
	Possible     int        `json:"possible"`
}

// LabelValues is a label name of the rules with its values.
type LabelValues struct {
	Name   string   `json:"name"`
	Values []string `json:"values"`
}

// RuleDest is a rule with its destinations now and, with a draft, under it.
type RuleDest struct {
	UID     *string           `json:"uid"`
	Title   string            `json:"title"`
	Labels  map[string]string `json:"labels"`
	Depends []string          `json:"depends"`
	Now     []Destination     `json:"now"`
	Next    []Destination     `json:"next,omitempty"`

	nobody bool
	move   Move
}

// DestResult is a destinations answer (§3.1 of #764).
type DestResult struct {
	Version       int64         `json:"version"`
	RoutedVersion int64         `json:"routedVersion"`
	Draft         bool          `json:"draft"`
	Scope         string        `json:"scope"`
	Routes        []RouteDest   `json:"routes"`
	Labels        []LabelValues `json:"labels"`
	Moved         int           `json:"moved"`
	MayMove       int           `json:"mayMove"`
	Nobody        int           `json:"nobody"`
	Rules         []RuleDest    `json:"rules"`
}

// Destinations answers where the rules' alerts go (#764, ALR-071, ALR-072): under the head and, with
// a draft (validated as a save is), which rules it moves. Everything is read in one read-only
// snapshot; nothing is stored or audited.
func (s *Service) Destinations(ctx context.Context, rc *core.RequestCtx, req DestRequest) (DestResult, error) {
	res := DestResult{Draft: req.Draft != nil, Scope: "readable"}
	if req.Readable.All {
		res.Scope = "all"
	}
	in := destInput{one: req.Rule != nil}
	err := s.o.DB.TxWith(ctx, rc.Org, store.TxOptions{Snapshot: true}, func(ctx context.Context, tx *store.OrgTx) error {
		var err error
		if in.live, err = liveSet(ctx, tx); err != nil {
			return err
		}
		if in.now, err = s.simTree(ctx, tx, rc.Org, SimRequest{Version: "head"}, in.live, &SimResult{}); err != nil {
			return err
		}
		res.Version = in.now.Version
		if res.RoutedVersion, err = tx.RoutedPolicyVersion(ctx); err != nil {
			return err
		}
		if req.Draft != nil {
			if in.next, err = s.simTree(ctx, tx, rc.Org, SimRequest{Draft: req.Draft}, in.live, &SimResult{}); err != nil {
				return err
			}
		}
		if req.Rule != nil {
			in.rules = []RuleIn{*req.Rule}
			return nil
		}
		in.rules, err = countedRules(ctx, tx, req.Readable)
		return err
	})
	if err == nil {
		err = in.compute(ctx, &res)
	}
	var ve *ValidationError
	switch {
	case errors.As(err, &ve):
		return DestResult{}, err
	case err != nil:
		return DestResult{}, fmt.Errorf("policy: destinations: %w", err)
	}
	return res, nil
}

// countedRules are the live rules the caller reads that notify; a paused one counts (T16-029).
func countedRules(ctx context.Context, tx *store.OrgTx, read core.RuleSet) ([]RuleIn, error) {
	rows, err := tx.UsedByRules(ctx, read)
	if err != nil {
		return nil, err
	}
	out := make([]RuleIn, 0, len(rows))
	for _, r := range rows {
		if !r.Notify {
			continue
		}
		in := RuleIn{UID: r.UID, Title: r.Title, Severity: r.Severity}
		if err := json.Unmarshal(r.Labels, &in.Labels); err != nil {
			return nil, fmt.Errorf("rule labels: %w", err)
		}
		out = append(out, in)
	}
	return out, nil
}

// destInput is what an answer is computed from: the head, the draft (nil: none), the rules and the
// live contact points; one is a question about one rule.
type destInput struct {
	now, next *Compiled
	rules     []RuleIn
	live      map[string]store.LiveContactPoint
	one       bool
}

// point resolves a node's contact point, and says why nobody is notified there.
func (in *destInput) point(n *Node) (*DestPoint, string) {
	r := receiverOf(n.Ref, in.live)
	switch {
	case r.Missing && n.Ref == DefaultRef:
		return nil, NobodyNoDefault
	case r.Missing:
		return nil, NobodyMissing
	case !in.live[*r.UID].Sends:
		return &DestPoint{UID: *r.UID, Name: *r.Name}, NobodyNoIntegration
	}
	return &DestPoint{UID: *r.UID, Name: *r.Name}, ""
}

func (in *destInput) compute(ctx context.Context, res *DestResult) error {
	res.Routes, res.Labels, res.Rules = []RouteDest{}, []LabelValues{}, []RuleDest{}
	// Per node of both trees: its place, contact point and target, resolved once.
	places := map[*Node]Destination{}
	targets := map[*Node]string{}
	shown := in.now
	if in.next != nil {
		shown = in.next
	}
	index := map[*Node]int{}
	for _, c := range []*Compiled{in.now, in.next} {
		if c == nil {
			continue
		}
		for _, id := range sortedNodeIDs(c) {
			n, _ := c.Node(id)
			p, why := in.point(n)
			places[n] = Destination{At: n.At, RouteID: n.ID, RouteName: n.Name, OwnerOfOrigin: n.Owner, ContactPoint: p, Nobody: why}
			if p != nil {
				targets[n] = p.UID
			}
			if n.Owner {
				targets[n] = OwnerRef(targets[n])
			}
			if c == shown && !in.one {
				index[n] = len(res.Routes)
				res.Routes = append(res.Routes, RouteDest{At: n.At, RouteID: n.ID, ContactPoint: p, Nobody: why})
			}
		}
	}
	target := func(n *Node) string { return targets[n] }
	list := func(ps []Placement) []Destination {
		out := make([]Destination, 0, len(ps))
		seen := map[string]int{}
		for _, p := range ps {
			d := places[p.Node]
			d.Certain = p.Certain
			if i, ok := seen[target(p.Node)]; ok && !in.one {
				out[i].Certain = out[i].Certain || d.Certain
				continue
			}
			seen[target(p.Node)] = len(out)
			out = append(out, d)
		}
		return out
	}
	for i, r := range in.rules {
		if i%rulesPerCheck == 0 && ctx.Err() != nil {
			return ctx.Err()
		}
		known := r.known()
		now := tree{in.now, in.now.rulePlacements(known)}
		at, move, next := now, MoveNone, tree{}
		if in.next != nil {
			next = tree{in.next, in.next.rulePlacements(known)}
			at, move = next, moves(now, next, known, target)
		}
		if !in.one {
			for _, p := range at.at {
				if rd := &res.Routes[index[p.Node]]; p.Certain {
					rd.Certain++
				} else {
					rd.Possible++
				}
			}
			if move == MoveNone {
				continue
			}
		}
		d := RuleDest{Title: r.Title, Labels: known, Now: list(now.at), move: move}
		if r.UID != "" {
			d.UID = &r.UID
		}
		if in.next == nil {
			d.Depends = dependsOn(known, now)
		} else {
			d.Depends = dependsOn(known, now, next)
			d.Next = list(next.at)
			d.nobody = move != MoveNone && reachesNobody(d.Next)
		}
		switch move {
		case Moved:
			res.Moved++
		case MayMove:
			res.MayMove++
		}
		if d.nobody {
			res.Nobody++
		}
		res.Rules = append(res.Rules, d)
	}
	slices.SortStableFunc(res.Rules, func(a, b RuleDest) int {
		if a.nobody != b.nobody {
			if a.nobody {
				return -1
			}
			return 1
		}
		return cmp.Or(cmp.Compare(a.move, b.move), strings.Compare(strings.ToLower(a.Title), strings.ToLower(b.Title)))
	})
	res.Rules = res.Rules[:min(len(res.Rules), MaxMovedRules)]
	if !in.one {
		res.Labels = labelValues(in.rules)
	}
	return nil
}

// reachesNobody reports whether an alert with these destinations reaches nobody, or may: one of
// them notifies nobody, and none that is certain notifies someone.
func reachesNobody(ds []Destination) bool {
	some := false
	for _, d := range ds {
		if d.Nobody == "" && d.Certain {
			return false
		}
		some = some || d.Nobody != ""
	}
	return some
}

// labelValues are the rules' labels as suggestions: severity and alertname first, then the others
// by name, each with its values sorted.
func labelValues(rules []RuleIn) []LabelValues {
	values := map[string]map[string]bool{}
	for _, r := range rules {
		for k, v := range r.known() {
			if k == "pulsus_rule_uid" || k == "alertstate" {
				continue
			}
			if values[k] == nil {
				values[k] = map[string]bool{}
			}
			values[k][v] = true
		}
	}
	out := make([]LabelValues, 0, len(values))
	for name, set := range values {
		vs := make([]string, 0, len(set))
		for v := range set {
			vs = append(vs, v)
		}
		slices.Sort(vs)
		out = append(out, LabelValues{Name: name, Values: vs[:min(len(vs), maxLabelValues)]})
	}
	rank := func(name string) int {
		if i := slices.Index([]string{"severity", "alertname"}, name); i >= 0 {
			return i
		}
		return 2
	}
	slices.SortFunc(out, func(a, b LabelValues) int { return cmp.Or(rank(a.Name)-rank(b.Name), strings.Compare(a.Name, b.Name)) })
	return out[:min(len(out), maxLabelNames)]
}
