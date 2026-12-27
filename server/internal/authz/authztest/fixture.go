// Package authztest is the test-only authoriser of itest:rule-link-rbac (#530 §3.4): fixture
// principals with grants after 07 Table 4.4, until #393's matrix generator (T16 §10). It is
// imported by tests only; the binary never links it (TestFixtureNotInBinary).
package authztest

import (
	"context"
	"net/http"
	"slices"
	"strings"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// PrincipalHeader names the fixture principal of a request.
const PrincipalHeader = "X-Test-Principal"

// Nobody is the principal of a request without a known fixture principal: it holds no grant and
// is never the local principal.
const Nobody = "nobody"

// Principals are the fixture principals Identify knows (#530 §5).
var Principals = []string{"payments-editor", "payments-editor-2", "board-only", "viewer", "viewer-r", "board-editor", "search-editor",
	"payments-viewer"}

// Grants are one principal's grants: rules it reads by id, the teams whose rules it reads and
// writes, and the boards it reads and writes.
type Grants struct {
	ReadRules               []uuid.UUID
	ReadTeams, WriteTeams   []string
	ReadBoards, WriteBoards []string
}

// Fixture is a core.Authorizer over fixed grants: By maps a principal ID to its grants; Rules
// reads the organisation's rules for ReadableRules. A rule is readable when its id is in
// ReadRules or its owner team in ReadTeams; a rule or a team is writable when the team is in
// WriteTeams; board.read is ReadBoards ∪ WriteBoards, board.write WriteBoards.
type Fixture struct {
	By    map[string]Grants
	Rules func(context.Context) ([]core.RuleAuthzRef, error)
}

var _ core.Authorizer = (*Fixture)(nil)

func (f *Fixture) grants(rc *core.RequestCtx) Grants { return f.By[rc.Principal.ID] }

func (g Grants) reads(r core.RuleAuthzRef) bool {
	return slices.Contains(g.ReadRules, r.ID) || slices.Contains(g.ReadTeams, r.OwnerTeam)
}

// Holds implements core.Authorizer: always, so that the routes' own checks are what the tests see.
func (f *Fixture) Holds(context.Context, *core.RequestCtx, core.Permission) (bool, error) {
	return true, nil
}

// ReadableRules implements core.Authorizer.
func (f *Fixture) ReadableRules(ctx context.Context, rc *core.RequestCtx) (core.RuleSet, error) {
	rules, err := f.Rules(ctx)
	if err != nil {
		return core.RuleSet{}, err
	}
	g := f.grants(rc)
	set := core.RuleSet{IDs: []uuid.UUID{}, OwnerTeams: []string{}}
	for _, r := range rules {
		if g.reads(r) {
			set.IDs = append(set.IDs, r.ID)
			set.OwnerTeams = append(set.OwnerTeams, r.OwnerTeam)
		}
	}
	return set, nil
}

// RuleAllowed implements core.Authorizer.
func (f *Fixture) RuleAllowed(_ context.Context, rc *core.RequestCtx, p core.Permission, r core.RuleAuthzRef) (bool, error) {
	g := f.grants(rc)
	switch p {
	case core.PermRuleRead:
		return g.reads(r), nil
	case core.PermRuleWrite:
		return slices.Contains(g.WriteTeams, r.OwnerTeam), nil
	}
	return false, nil
}

// TeamRulesWritable implements core.Authorizer.
func (f *Fixture) TeamRulesWritable(_ context.Context, rc *core.RequestCtx, team string) (bool, error) {
	return slices.Contains(f.grants(rc).WriteTeams, team), nil
}

// BoardAllowed implements core.Authorizer.
func (f *Fixture) BoardAllowed(_ context.Context, rc *core.RequestCtx, p core.Permission, board string) (bool, error) {
	g := f.grants(rc)
	switch p {
	case core.PermBoardRead:
		return slices.Contains(g.ReadBoards, board) || slices.Contains(g.WriteBoards, board), nil
	case core.PermBoardWrite:
		return slices.Contains(g.WriteBoards, board), nil
	}
	return false, nil
}

// fixtureNS is the namespace of the fixture principals' user ids.
var fixtureNS = uuid.MustParse("6f1c2b0e-530a-4d1e-9a51-000000000530")

// ActorID is the fixed user id of a fixture principal.
func ActorID(id string) uuid.UUID { return uuid.NewSHA1(fixtureNS, []byte(id)) }

// DisplayName is a fixture principal's name: its id's words capitalised ("board-editor" →
// "Board Editor").
func DisplayName(id string) string {
	words := strings.Split(id, "-")
	for i, w := range words {
		if w != "" {
			words[i] = strings.ToUpper(w[:1]) + w[1:]
		}
	}
	return strings.Join(words, " ")
}

// Identify is the gateway's Deps.Identify of the tests: the X-Test-Principal of a known fixture
// principal, as a user; anything else (absent, unknown, "local") is Nobody, without grants.
func Identify(r *http.Request) (core.Principal, core.Actor) {
	id := r.Header.Get(PrincipalHeader)
	if !slices.Contains(Principals, id) {
		id = Nobody
	}
	name := DisplayName(id)
	return core.Principal{ID: id, Name: name, Role: "user"}, core.Actor{Kind: core.ActorUser, ID: ActorID(id), Name: name}
}
