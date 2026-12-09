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
func (setAuthz) BoardAllowed(context.Context, *core.RequestCtx, core.Permission, string) (bool, error) {
	return false, nil
}

// unit TestAuthzLocalAndReadFilter (#530 §5): Local allows everything (D12); ReadFilter keeps the
// rules the authoriser lets the caller read, each asked as given (review r2 #1): with this
// authoriser the ids in the set, all with All, none for the zero set; it fails with the authoriser.
func TestAuthzLocalAndReadFilter(t *testing.T) {
	ctx := context.Background()
	rc := &core.RequestCtx{Actor: core.LocalActor(), Principal: core.LocalPrincipal}
	var l Local
	set, err := l.ReadableRules(ctx, rc)
	if err != nil || !set.All {
		t.Errorf("Local.ReadableRules = %+v, %v; want All", set, err)
	}
	for _, p := range []core.Permission{core.PermRuleRead, core.PermRuleWrite} {
		if ok, err := l.RuleAllowed(ctx, rc, p, core.RuleAuthzRef{UID: "r", OwnerTeam: "payments"}); !ok || err != nil {
			t.Errorf("Local.RuleAllowed(%s) = %v, %v", p, ok, err)
		}
	}
	if ok, err := l.TeamRulesWritable(ctx, rc, "search"); !ok || err != nil {
		t.Errorf("Local.TeamRulesWritable = %v, %v", ok, err)
	}
	for _, p := range []core.Permission{core.PermBoardRead, core.PermBoardWrite} {
		if ok, err := l.BoardAllowed(ctx, rc, p, "b"); !ok || err != nil {
			t.Errorf("Local.BoardAllowed(%s) = %v, %v", p, ok, err)
		}
	}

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
	got, err := ReadFilter(Local{})(ctx, rc, refs)
	if err != nil || !slices.Equal(got, ids) {
		t.Errorf("Local: ReadFilter = %v, %v; want every id", got, err)
	}
	boom := errors.New("boom")
	if got, err := ReadFilter(setAuthz{set: core.AllRules, err: boom})(ctx, rc, refs); !errors.Is(err, boom) || got != nil {
		t.Errorf("failing authoriser: ReadFilter = %v, %v; want the error", got, err)
	}
}
