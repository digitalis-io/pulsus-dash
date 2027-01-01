package authz

import (
	"context"
	"errors"
	"slices"
	"testing"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// setAuthz is an authoriser whose ReadableRules answers set (or err); every other relation is
// refused.
type setAuthz struct {
	set core.RuleSet
	err error
}

func (s setAuthz) ReadableRules(context.Context, *core.RequestCtx) (core.RuleSet, error) {
	return s.set, s.err
}

// RuleAllowed allows a read of a rule in set (by id, or All); never a write.
func (s setAuthz) RuleAllowed(_ context.Context, _ *core.RequestCtx, p core.Permission, r core.RuleAuthzRef) (bool, error) {
	if s.err != nil {
		return false, s.err
	}
	return p == core.PermRuleRead && (s.set.All || slices.Contains(s.set.IDs, r.ID)), nil
}
func (setAuthz) TeamRulesWritable(context.Context, *core.RequestCtx, string) (bool, error) {
	return false, nil
}

// Holds lets every route through: the tests ask about the rule and the board.
func (setAuthz) Holds(context.Context, *core.RequestCtx, core.Permission) (bool, error) {
	return true, nil
}

func (setAuthz) BoardAllowed(context.Context, *core.RequestCtx, core.Permission, string) (bool, error) {
	return false, nil
}

// rolePermissions is ENT-003 as the operators' guide has it: the permissions each role adds to the one before.
var rolePermissions = map[string][]core.Permission{
	core.RoleViewer:    {"query.read", "board.read", "annotation.read", "alert.rule.read"},
	core.RoleResponder: {"alert.ack", "alert.silence"},
	core.RoleEditor:    {"board.write", "annotation.write", "alert.rule.write", "alert.contact.read", "alert.policy.read"},
	core.RoleAdmin:     {"alert.contact.write", "alert.policy.write", "redaction.write", "retention.write", "audit.read", "user.manage"},
}

// unit TestRoles (#60, ENT-003): each role holds exactly what the table says, through every question; nobody, an
// unknown role and a role in another spelling hold nothing; the server's own work is asked nothing.
func TestRoles(t *testing.T) {
	ctx, a := context.Background(), Roles{}
	ask := func(rc *core.RequestCtx, p core.Permission) []bool {
		var out []bool
		add := func(ok bool, err error) {
			if err != nil {
				t.Fatal(err)
			}
			out = append(out, ok)
		}
		add(a.Holds(ctx, rc, p))
		add(a.RuleAllowed(ctx, rc, p, core.RuleAuthzRef{UID: "r", OwnerTeam: "payments"}))
		add(a.BoardAllowed(ctx, rc, p, "b"))
		if p == core.PermRuleWrite {
			add(a.TeamRulesWritable(ctx, rc, "payments"))
		}
		if p == core.PermRuleRead {
			set, err := a.ReadableRules(ctx, rc)
			add(set.All, err)
			if len(set.IDs) != 0 {
				t.Errorf("a set with ids: %v", set)
			}
		}
		return out
	}
	var all []core.Permission
	least := map[core.Permission]string{}
	for _, r := range core.Roles {
		for _, p := range rolePermissions[r] {
			all, least[p] = append(all, p), r
		}
	}
	check := func(what string, rc *core.RequestCtx, held []core.Permission) {
		t.Helper()
		for _, p := range append([]core.Permission{"", "no.such"}, all...) {
			want := slices.Contains(held, p)
			if got := ask(rc, p); slices.Contains(got, !want) {
				t.Errorf("%s: %s = %v, want %v", what, p, got, want)
			}
		}
	}
	var held []core.Permission
	for _, r := range core.Roles {
		held = append(held, rolePermissions[r]...)
		check(r, &core.RequestCtx{Actor: core.Actor{Kind: core.ActorUser}, Principal: core.Principal{Role: r}}, held)
		if got := RolePermissions[r]; len(got) != len(held) {
			t.Errorf("%s holds %v, want %v", r, got, held)
		}
	}
	for p, r := range least {
		if got := LeastRole(p); got != r {
			t.Errorf("the least role for %s is %q, want %q", p, got, r)
		}
	}
	if LeastRole("no.such") != "" || LeastRole(core.PermRuleRead, core.PermContactRead) != core.RoleEditor {
		t.Error("the least role of an unknown permission, or of two")
	}
	check("the local principal", &core.RequestCtx{Actor: core.LocalActor(), Principal: core.LocalPrincipal}, all)
	for what, rc := range map[string]*core.RequestCtx{"no request": nil, "nobody": {}, "a local actor without a principal": {Actor: core.LocalActor()},
		"an unknown role": {Principal: core.Principal{ID: "u", Role: "owner"}}, "another spelling": {Principal: core.Principal{ID: "u", Role: "Admin"}},
		"the system principal without its actor": {Principal: core.SystemPrincipal}} {
		check(what, rc, nil)
	}
	if ok, err := a.Holds(ctx, &core.RequestCtx{Actor: core.SystemActor()}, core.PermRuleWrite); !ok || err != nil {
		t.Errorf("the server's own work: %v %v", ok, err)
	}
}

// unit TestReadFilter (#530 §5): ReadFilter keeps the rules the authoriser lets the caller read, each asked as given
// (review r2 #1): with this authoriser the ids in the set, all with All, none for the zero set; it fails with the
// authoriser.
func TestReadFilter(t *testing.T) {
	ctx := context.Background()
	rc := &core.RequestCtx{Actor: core.LocalActor(), Principal: core.LocalPrincipal}

	a, b, c := uuid.New(), uuid.New(), uuid.New()
	ids := []uuid.UUID{a, b, c}
	refs := []core.RuleAuthzRef{{ID: a, OwnerTeam: "payments"}, {ID: b}, {ID: c, OwnerTeam: "search"}}
	cases := []struct {
		name string
		set  core.RuleSet
		want []uuid.UUID
	}{
		{"All", core.AllRules, ids},
		{"IDs", core.RuleSet{IDs: []uuid.UUID{c, a, uuid.New()}}, []uuid.UUID{a, c}},
		{"zero", core.RuleSet{}, []uuid.UUID{}},
	}
	for _, tc := range cases {
		got, err := ReadFilter(setAuthz{set: tc.set})(ctx, rc, refs)
		if err != nil || got == nil || !slices.Equal(got, tc.want) {
			t.Errorf("%s: ReadFilter = %v, %v; want %v", tc.name, got, err, tc.want)
		}
	}
	got, err := ReadFilter(Roles{})(ctx, rc, refs)
	if err != nil || !slices.Equal(got, ids) {
		t.Errorf("Roles: ReadFilter = %v, %v; want every id", got, err)
	}
	boom := errors.New("boom")
	if got, err := ReadFilter(setAuthz{set: core.AllRules, err: boom})(ctx, rc, refs); !errors.Is(err, boom) || got != nil {
		t.Errorf("failing authoriser: ReadFilter = %v, %v; want the error", got, err)
	}
}
