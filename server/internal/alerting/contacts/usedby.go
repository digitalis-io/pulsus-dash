package contacts

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"time"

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
// core.ErrNotFound when it is not live. forDelete judges it as a delete does (#771): by the newest policy
// version alone when the delete would first put that in use.
func (s *Service) UsedBy(ctx context.Context, rc *core.RequestCtx, uid string, forDelete bool) (policy.UsedBy, error) {
	set, err := s.readable(ctx, rc)
	if err != nil {
		return policy.UsedBy{}, err
	}
	var u use
	err = s.db.TxWith(ctx, rc.Org, store.TxOptions{Snapshot: true}, func(ctx context.Context, tx *store.OrgTx) error {
		row, err := tx.ContactPointByUID(ctx, uid)
		if err != nil {
			return err
		}
		u, err = s.use(ctx, tx, rc.Org, row, set)
		return err
	})
	if err != nil {
		return policy.UsedBy{}, mapErr(err)
	}
	if forDelete {
		return u.forDelete, nil
	}
	return u.now, nil
}

// load compiles the policy versions vs, each once (version 0 is the built-in tree).
func (s *Service) load(ctx context.Context, tx *store.OrgTx, org core.OrgID, vs ...int64) ([]policy.UsedVersion, error) {
	var out []policy.UsedVersion
	for _, v := range vs {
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
		routed, head, err := tx.OrgPolicyState(ctx)
		if err != nil {
			return err
		}
		versions, err = s.load(ctx, tx, rc.Org, routed, head)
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

// use is what uses a contact point.
type use struct {
	// now is the used-by answer by the version in use and the newest one. forDelete is a delete's: by the
	// newest alone when moves. Both have the digest of forDelete, which a delete confirms.
	now, forDelete policy.UsedBy
	policy         store.PolicyUse
	// moves: the version in use can send to the contact point, but nothing goes by it any more, so a
	// delete puts the newest in use first (#771).
	moves bool
	// older: a version before the newest names it, so the in-use trigger locks the leader's lease.
	older bool
}

// use computes it in tx, from the live rules the caller reads, their rule_routes at the routed version's
// nodes, whether a policy version or a group holds the contact point, and the groups placed under it.
func (s *Service) use(ctx context.Context, tx *store.OrgTx, org core.OrgID, cp store.ContactPointRow, set core.RuleSet) (use, error) {
	pu, err := tx.PolicyUse(ctx)
	if err != nil {
		return use{}, err
	}
	refs, err := tx.PolicyRefsInUse(ctx, cp.UID)
	if err != nil {
		return use{}, err
	}
	versions, err := s.load(ctx, tx, org, pu.Routed, pu.Head)
	if err != nil {
		return use{}, err
	}
	in := policy.UsedByInput{ContactPoint: cp.UID, IsDefault: cp.IsDefault, Versions: versions, ScopeAll: set.All}
	rules, err := tx.UsedByRules(ctx, set)
	if err != nil {
		return use{}, err
	}
	for _, r := range rules {
		var labels map[string]string
		if err := json.Unmarshal(r.Labels, &labels); err != nil {
			return use{}, fmt.Errorf("contacts: rule labels: %w", err)
		}
		in.Rules = append(in.Rules, policy.UsedRuleIn{ID: r.ID, UID: r.UID, Title: r.Title, Labels: labels})
	}
	in.Deletable = len(pu.Holding(refs.Versions)) == 0 && refs.Groups == 0
	in.SendingOff = !s.delivery && !pu.Dispatching
	if set.All {
		n, err := tx.UsedByGroups(ctx, cp.UID, cp.IsDefault)
		if err != nil {
			return use{}, err
		}
		in.Groups = int(n)
	}
	// answer is the used-by answer by vs, the first the version whose placements are observed.
	answer := func(vs []policy.UsedVersion) (policy.UsedBy, error) {
		in.Versions, in.Observed = vs, map[uuid.UUID][]string{}
		obs, err := tx.RuleRoutesAt(ctx, vs[0].Comp.NodeIDs())
		if err != nil {
			return policy.UsedBy{}, err
		}
		for _, o := range obs {
			in.Observed[o.Rule] = append(in.Observed[o.Rule], o.Route)
		}
		return policy.UsedByOf(in), nil
	}
	u := use{policy: pu, older: slices.ContainsFunc(refs.Versions, func(v int64) bool { return v < pu.Head })}
	u.moves = pu.MovesOn() && (slices.Contains(refs.Versions, pu.Routed) || versions[0].Comp.Uses(cp.UID, cp.IsDefault))
	if u.now, err = answer(versions); err != nil {
		return use{}, err
	}
	u.forDelete = u.now
	if u.moves {
		if u.forDelete, err = answer(versions[1:]); err != nil {
			return use{}, err
		}
		u.now.Digest = u.forDelete.Digest
	}
	return u, nil
}

// confirmDelete is the used-by check of a delete (§3.3), after the contact point's row lock and the
// routing lock: a contact point no listed route places alerts under is deleted as before; otherwise
// the caller must read every rule (403 org_wide_required) and confirm the current digest (428
// confirm_required without one, 409 used_by_changed with another).
func confirmDelete(ub policy.UsedBy, set core.RuleSet, confirm string) error {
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

// errHeld is a delete that something holds, or held a moment ago: inUse reads again what it is.
var errHeld = errors.New("contacts: the contact point is in use")

// leaseHold is the most that remove's work takes, as that of a fenced transaction.
const leaseHold = 2 * time.Second

// remove is the end of a delete (#771): it puts the newest policy version in use when u.moves, and sets
// deleted_at. Either may lock the leader's lease row until COMMIT, which stops the alerting of every
// organisation, so all other work comes before it, and Postgres ends the transaction when it stalls. It is
// errHeld when the leader writes for longer than it waits, or has just written what holds the contact point.
func remove(ctx context.Context, tx *store.OrgTx, id uuid.UUID, u use) error {
	if !u.moves && !u.older {
		return tx.SoftDeleteContactPoint(ctx, id)
	}
	limited, cancel := context.WithTimeout(ctx, leaseHold)
	defer cancel()
	err := func(ctx context.Context) error {
		if err := tx.BoundLeaseHold(ctx); err != nil {
			return err
		}
		if u.moves {
			if ok, err := tx.TakeOverPolicy(ctx); err != nil {
				return err
			} else if !ok {
				return errHeld
			}
		}
		return tx.SoftDeleteContactPoint(ctx, id)
	}(limited)
	if limited.Err() != nil && ctx.Err() == nil {
		return errHeld
	}
	if c := store.SQLState(err); c == "57014" || c == "55P03" || c == "40P01" {
		return errHeld // the statement timeout, the lock timeout or a deadlock
	}
	return err
}
