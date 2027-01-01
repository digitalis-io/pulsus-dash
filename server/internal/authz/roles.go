// Package authz decides what a caller may do: Roles, the built-in roles (#60, ENT-003, T06-023), and ReadFilter, the
// rule filter of the reads over any core.Authorizer (#530, T16-036). Grants and teams are #391–#393.
package authz

import (
	"context"
	"slices"
	"strings"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

var (
	viewer = []core.Permission{core.PermQueryRead, core.PermBoardRead, core.PermAnnotationRead, core.PermRuleRead}
	// A role holds what the one before it does, and more.
	responder = append(slices.Clone(viewer), core.PermAlertAck, core.PermSilence)
	editor    = append(slices.Clone(responder), core.PermBoardWrite, core.PermAnnotationWrite, core.PermRuleWrite,
		core.PermContactRead, core.PermPolicyRead)
	admin = append(slices.Clone(editor), core.PermContactWrite, core.PermPolicyWrite, core.PermRedactionWrite,
		core.PermRetentionWrite, core.PermAuditRead, core.PermUserManage)
)

// RolePermissions is what each built-in role holds, on everything of the organisation. Another role holds nothing.
// Whose boards somebody sees isn't asked here: another user's Personal area is closed to every role (#879).
var RolePermissions = map[string][]core.Permission{
	core.RoleViewer: viewer, core.RoleResponder: responder, core.RoleEditor: editor, core.RoleAdmin: admin,
}

// RoleHolds reports whether role holds every one of ps.
func RoleHolds(role string, ps ...core.Permission) bool {
	for _, p := range ps {
		if !slices.Contains(RolePermissions[role], p) {
			return false
		}
	}
	return true
}

// LeastRole is the first of core.Roles that holds every one of ps, or "".
func LeastRole(ps ...core.Permission) string {
	for _, r := range core.Roles {
		if RoleHolds(r, ps...) {
			return r
		}
	}
	return ""
}

// RoleName is a role as people read it.
func RoleName(role string) string {
	if role == "" {
		return ""
	}
	return strings.ToUpper(role[:1]) + role[1:]
}

// Roles answers from the role of the request's principal. The server's own work (core.ActorSystem, which no request
// has) is allowed everything. Nobody manages users, service accounts or tokens with an access token.
type Roles struct{}

var _ core.Authorizer = Roles{}

// Holds implements core.Authorizer.
func (Roles) Holds(_ context.Context, rc *core.RequestCtx, p core.Permission) (bool, error) {
	if rc != nil && rc.Actor.Token != uuid.Nil && p == core.PermUserManage {
		return false, nil // a token that makes tokens outlives its own revocation
	}
	return rc != nil && (rc.Actor.Kind == core.ActorSystem || RoleHolds(rc.Principal.Role, p)), nil
}

// ReadableRules implements core.Authorizer: every rule, or none.
func (a Roles) ReadableRules(ctx context.Context, rc *core.RequestCtx) (core.RuleSet, error) {
	if ok, err := a.Holds(ctx, rc, core.PermRuleRead); err != nil || !ok {
		return core.RuleSet{}, err
	}
	return core.AllRules, nil
}

// RuleAllowed implements core.Authorizer.
func (a Roles) RuleAllowed(ctx context.Context, rc *core.RequestCtx, p core.Permission, _ core.RuleAuthzRef) (bool, error) {
	return a.Holds(ctx, rc, p)
}

// TeamRulesWritable implements core.Authorizer.
func (a Roles) TeamRulesWritable(ctx context.Context, rc *core.RequestCtx, _ string) (bool, error) {
	return a.Holds(ctx, rc, core.PermRuleWrite)
}

// BoardAllowed implements core.Authorizer. A board that the caller may not see looks like one that doesn't exist
// before this is asked.
func (a Roles) BoardAllowed(ctx context.Context, rc *core.RequestCtx, p core.Permission, _ string) (bool, error) {
	return a.Holds(ctx, rc, p)
}

// Or is a, or Roles when a is nil.
func Or(a core.Authorizer) core.Authorizer {
	if a == nil {
		return Roles{}
	}
	return a
}

// ReadFilter is the rule read filter of a (nil: Roles): the ids of the rules a allows
// alert.rule.read on, each asked as the caller's read saw it (its owner team from the same
// snapshot as the data, #530), in their order. An authoriser error fails the read.
func ReadFilter(a core.Authorizer) core.RuleReadFilter {
	a = Or(a)
	return func(ctx context.Context, rc *core.RequestCtx, rules []core.RuleAuthzRef) ([]uuid.UUID, error) {
		out := make([]uuid.UUID, 0, len(rules))
		for _, r := range rules {
			ok, err := a.RuleAllowed(ctx, rc, core.PermRuleRead, r)
			if err != nil {
				return nil, err
			}
			if ok {
				out = append(out, r.ID)
			}
		}
		return out, nil
	}
}
