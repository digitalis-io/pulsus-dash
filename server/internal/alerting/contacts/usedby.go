package contacts

import (
	"context"
	"encoding/json"
	"fmt"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/policy"
	"github.com/digitalis-io/pulsus-dash/server/internal/authz"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// The blast radius of a contact point (#635 §3.3, §3.4, ALR-063): the routes that place alerts
// under it and the rules that use it, as the caller may see them (T16-036), and the confirmed
// delete.

// WithAuthz sets the authoriser used-by and delete read the caller's rule scope from (nil: Local).
func (s *Service) WithAuthz(a core.Authorizer) *Service {
	s.authz = a
	return s
}

// readable is the caller's readable rules.
func (s *Service) readable(ctx context.Context, rc *core.RequestCtx) (core.RuleSet, error) {
	set, err := authz.Or(s.authz).ReadableRules(ctx, rc)
	if err != nil {
		return core.RuleSet{}, fmt.Errorf("contacts: readable rules: %w", err)
	}
	return set, nil
}

// UsedBy is the contact point's used-by answer (§3.4), read in one repeatable-read transaction;
// core.ErrNotFound when it is not live.
func (s *Service) UsedBy(ctx context.Context, rc *core.RequestCtx, uid string) (policy.UsedBy, error) {
	set, err := s.readable(ctx, rc)
	if err != nil {
		return policy.UsedBy{}, err
	}
	var ub policy.UsedBy
	err = s.db.TxWith(ctx, rc.Org, store.TxOptions{Snapshot: true}, func(ctx context.Context, tx *store.OrgTx) error {
		row, err := tx.ContactPointByUID(ctx, uid)
		if err != nil {
			return err
		}
		ub, err = s.usedBy(ctx, tx, rc.Org, row, set, true)
		return err
	})
	if err != nil {
		return policy.UsedBy{}, mapErr(err)
	}
	return ub, nil
}

// usedVersions are the policy versions used-by reads: the routed one, then the head when it
// differs (version 0 is the built-in tree). The head alone when a delete would first put it in use
// (#771), which moves is false for once it has had its chance.
func (s *Service) usedVersions(ctx context.Context, tx *store.OrgTx, org core.OrgID, use store.PolicyUse, moves bool) ([]policy.UsedVersion, error) {
	versions := []int64{use.Routed, use.Head}
	if moves && use.MovesOn() {
		versions = versions[1:]
	}
	var out []policy.UsedVersion
	for _, v := range versions {
		if len(out) > 0 && out[0].Version == v {
			continue
		}
		c, err := policy.Load(ctx, tx, s.policies, org, v)
		if err != nil {
			return nil, err
		}
		out = append(out, policy.UsedVersion{Version: v, Comp: c})
	}
	return out, nil
}

// routeCounts is the number of routes used-by lists for each of the points (#763 §3.1).
func (s *Service) routeCounts(ctx context.Context, rc *core.RequestCtx, points []core.ContactPointSummary) (map[string]int, error) {
	if len(points) == 0 {
		return map[string]int{}, nil
	}
	var versions []policy.UsedVersion
	err := s.db.Tx(ctx, rc.Org, func(ctx context.Context, tx *store.OrgTx) error {
		use, err := tx.PolicyUse(ctx)
		if err != nil {
			return err
		}
		versions, err = s.usedVersions(ctx, tx, rc.Org, use, true)
		return err
	})
	if err != nil {
		return nil, err
	}
	refs := make([]policy.PointRef, 0, len(points))
	for _, p := range points {
		refs = append(refs, policy.PointRef{UID: p.UID, IsDefault: p.IsDefault})
	}
	return policy.RouteCounts(versions, refs), nil
}

// usedBy computes the answer in tx: the routed version and the head (version 0 the built-in tree),
// the live rules the caller reads, their rule_routes at the routed version's nodes, whether a
// policy version or a group holds the contact point, and the groups placed under it.
func (s *Service) usedBy(ctx context.Context, tx *store.OrgTx, org core.OrgID, cp store.ContactPointRow, set core.RuleSet, moves bool) (policy.UsedBy, error) {
	use, err := tx.PolicyUse(ctx)
	if err != nil {
		return policy.UsedBy{}, err
	}
	versions, err := s.usedVersions(ctx, tx, org, use, moves)
	if err != nil {
		return policy.UsedBy{}, err
	}
	in := policy.UsedByInput{ContactPoint: cp.UID, IsDefault: cp.IsDefault, Versions: versions, ScopeAll: set.All, Observed: map[uuid.UUID][]string{}}
	rules, err := tx.UsedByRules(ctx, set)
	if err != nil {
		return policy.UsedBy{}, err
	}
	for _, r := range rules {
		var labels map[string]string
		if err := json.Unmarshal(r.Labels, &labels); err != nil {
			return policy.UsedBy{}, fmt.Errorf("contacts: rule labels: %w", err)
		}
		in.Rules = append(in.Rules, policy.UsedRuleIn{ID: r.ID, UID: r.UID, Title: r.Title, Labels: labels})
	}
	obs, err := tx.RuleRoutesAt(ctx, in.Versions[0].Comp.NodeIDs())
	if err != nil {
		return policy.UsedBy{}, err
	}
	for _, o := range obs {
		in.Observed[o.Rule] = append(in.Observed[o.Rule], o.Route)
	}
	refs, err := tx.PolicyRefsInUse(ctx, cp.UID)
	if err != nil {
		return policy.UsedBy{}, err
	}
	in.Deletable = len(use.Holding(refs.Versions)) == 0 && refs.Groups == 0
	in.SendingOff = !s.delivery && !use.Dispatching
	if set.All {
		n, err := tx.UsedByGroups(ctx, cp.UID, cp.IsDefault)
		if err != nil {
			return policy.UsedBy{}, err
		}
		in.Groups = int(n)
	}
	return policy.UsedByOf(in), nil
}

// confirmDelete is the used-by check of a delete (§3.3), after the contact point's row lock and the
// routing lock: a contact point no listed route places alerts under is deleted as before; otherwise
// the caller must read every rule (403 org_wide_required) and confirm the current digest (428
// confirm_required without one, 409 used_by_changed with another).
func (s *Service) confirmDelete(ctx context.Context, tx *store.OrgTx, org core.OrgID, cp store.ContactPointRow, set core.RuleSet, confirm string) error {
	ub, err := s.usedBy(ctx, tx, org, cp, set, false)
	if err != nil {
		return err
	}
	switch {
	case len(ub.Routes) == 0:
		return nil
	case !set.All:
		return &policy.UsedByRefusal{Reason: policy.ReasonOrgWide, UsedBy: ub}
	case confirm == "":
		return &policy.UsedByRefusal{Reason: policy.ReasonConfirm, UsedBy: ub}
	case confirm != ub.Digest:
		return &policy.UsedByRefusal{Reason: policy.ReasonChanged, UsedBy: ub}
	}
	return nil
}
