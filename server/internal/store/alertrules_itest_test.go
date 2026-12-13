//go:build itest

package store

import (
	"context"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// storeRule writes a live rule at version 1 (by author) through the store, with one link row when
// linked, and returns its id.
func storeRule(t *testing.T, d *Db, org core.OrgID, uid string, author core.Actor, linked bool) uuid.UUID {
	t.Helper()
	id := uuid.New()
	err := d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
		folder, err := tx.EnsureRootFolder(ctx)
		if err != nil {
			return err
		}
		if _, err := tx.InsertRule(ctx, id, uid, folder, core.LocalPrincipalID, "Rule "+uid, "threshold", 7, false); err != nil {
			return err
		}
		if err := tx.InsertRuleVersion(ctx, NewRuleVersion{RuleID: id, Version: 1, SchemaVersion: 1,
			Spec: []byte(`{"title":"Rule ` + uid + `","ownerTeam":"payments","severity":"SEV2"}`), ContentHash: make([]byte, 32), Author: author}); err != nil {
			return err
		}
		if !linked {
			return nil
		}
		return tx.ReplaceRuleLinks(ctx, id, []RuleLinkRow{{BoardUID: "b", PanelID: "p", Refs: []string{"A"}, Origin: true,
			SourceBoardVersion: 1, SourceHash: make([]byte, 32), RuleHash: make([]byte, 32)}})
	})
	if err != nil {
		t.Fatalf("rule %s: %v", uid, err)
	}
	return id
}

// TestRuleAuthorNameSnapshot (#530 §3.7): a version stores its author's display name as written
// and reads it back; the local principal's and a user's without a name stay NULL and read as
// "Local user" and "Unknown"; a name past 200 characters is refused.
func TestRuleAuthorNameSnapshot(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			d := openApp(t, db)
			org := bootstrapOrg(t, db)
			user := core.Actor{Kind: core.ActorUser, ID: uuid.New(), Name: "Board Editor"}
			id := storeRule(t, d, org, "named", user, false)
			write := func(v int64, a core.Actor) error {
				return d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
					return tx.InsertRuleVersion(ctx, NewRuleVersion{RuleID: id, Version: v, SchemaVersion: 1, Spec: []byte(`{}`),
						ContentHash: make([]byte, 32), Author: a})
				})
			}
			if err := write(2, core.LocalActor()); err != nil {
				t.Fatal(err)
			}
			if err := write(3, core.Actor{Kind: core.ActorUser, ID: uuid.New()}); err != nil {
				t.Fatal(err)
			}
			if err := write(4, core.Actor{Kind: core.ActorUser, ID: uuid.New(), Name: strings.Repeat("n", 201)}); err == nil {
				t.Error("a 201-character author name was stored")
			}
			if err := write(4, core.Actor{Kind: core.ActorUser, ID: uuid.New(), Name: strings.Repeat("n", 200)}); err != nil {
				t.Errorf("a 200-character author name: %v", err)
			}
			rows := storetest.QueryRows(t, db.SuperURL, `SELECT version::text, coalesce(author_name, 'NULL') FROM alert_rule_versions
				WHERE rule_id = $1 AND version <= 3 ORDER BY version`, id)
			if want := [][]string{{"1", "Board Editor"}, {"2", "NULL"}, {"3", "NULL"}}; !slices.EqualFunc(rows, want, slices.Equal[[]string]) {
				t.Errorf("stored names %v, want %v", rows, want)
			}
			var got []string
			err := d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
				vs, err := tx.RuleVersions(ctx, id, 4, 10)
				for _, v := range vs {
					got = append(got, v.Author.DisplayName())
				}
				return err
			})
			if err != nil {
				t.Fatal(err)
			}
			if want := []string{"Unknown", "Local user", "Board Editor"}; !slices.Equal(got, want) {
				t.Errorf("version authors %v, want %v", got, want)
			}
			err = d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
				v, err := tx.RuleVersion(ctx, id, 1)
				if err == nil && (v.Author.Name != "Board Editor" || v.Author.Kind != core.ActorUser || v.Author.ID != user.ID) {
					t.Errorf("version 1 author %+v, want %+v", v.Author, user)
				}
				return err
			})
			if err != nil {
				t.Fatal(err)
			}
		})
	}
}

// TestListRulesReadablePredicate (#530 §3.3, T11-024): the list, its facets and its keyset are
// over the readable rules only, each id pinned to its owner team; the zero set lists nothing,
// AllRules every rule.
func TestListRulesReadablePredicate(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			d := openApp(t, db)
			org := bootstrapOrg(t, db)
			var ids []uuid.UUID
			for i, uid := range []string{"r-1", "r-2", "r-3", "r-4", "r-5"} {
				ids = append(ids, storeRule(t, d, org, uid, core.LocalActor(), i%2 == 0))
			}
			list := func(f core.RuleFilter) ([]string, bool, core.RuleFacets) {
				t.Helper()
				var uids []string
				var more bool
				var facets core.RuleFacets
				err := d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
					items, m, fc, err := tx.ListRules(ctx, f)
					for _, it := range items {
						uids = append(uids, it.UID)
					}
					more, facets = m, fc
					return err
				})
				if err != nil {
					t.Fatal(err)
				}
				return uids, more, facets
			}
			// r-2 standalone, r-3 linked, each pinned to its owner team (#530).
			readable := core.RuleSet{IDs: []uuid.UUID{ids[1], ids[2]}, OwnerTeams: []string{"payments", "payments"}}
			uids, more, facets := list(core.RuleFilter{Readable: readable, Limit: 50})
			slices.Sort(uids)
			if !slices.Equal(uids, []string{"r-2", "r-3"}) || more || facets != (core.RuleFacets{Linked: 1, Standalone: 1}) {
				t.Errorf("readable 2: %v more %v facets %+v, want [r-2 r-3] and facets {1 1}", uids, more, facets)
			}
			// The keyset pages over the two: one per page, then the end.
			first, more, _ := list(core.RuleFilter{Readable: readable, Limit: 1})
			if len(first) != 1 || !more {
				t.Fatalf("page 1: %v more %v", first, more)
			}
			at := time.Time{}
			err := d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
				h, err := tx.RuleHead(ctx, first[0])
				at = h.UpdatedAt
				return err
			})
			if err != nil {
				t.Fatal(err)
			}
			second, more, _ := list(core.RuleFilter{Readable: readable, Limit: 1, After: &core.RuleCursor{At: at, UID: first[0]}})
			if len(second) != 1 || more || second[0] == first[0] {
				t.Errorf("page 2: %v more %v after %v", second, more, first)
			}
			// A pair whose team is not the rule's current owner team does not match (#530 review r3).
			stale := core.RuleSet{IDs: []uuid.UUID{ids[1], ids[2]}, OwnerTeams: []string{"search", "payments"}}
			if uids, _, facets := list(core.RuleFilter{Readable: stale, Limit: 50}); !slices.Equal(uids, []string{"r-3"}) ||
				facets != (core.RuleFacets{Linked: 1}) {
				t.Errorf("stale team pin: %v facets %+v, want [r-3] and {1 0}", uids, facets)
			}
			if uids, _, facets := list(core.RuleFilter{Limit: 50}); len(uids) != 0 || facets != (core.RuleFacets{}) {
				t.Errorf("zero set: %v facets %+v, want none", uids, facets)
			}
			if uids, _, facets := list(core.RuleFilter{Readable: core.AllRules, Limit: 50}); len(uids) != 5 || facets != (core.RuleFacets{Linked: 3, Standalone: 2}) {
				t.Errorf("all: %v facets %+v, want 5 and {3 2}", uids, facets)
			}
		})
	}
}

// storeRuleSpec writes a live rule at version 1 of kind with spec, and links as its link rows
// (board, panel pairs), and returns its id.
func storeRuleSpec(t *testing.T, d *Db, org core.OrgID, uid, kind, spec string, links [][2]string) uuid.UUID {
	t.Helper()
	id := uuid.New()
	err := d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
		folder, err := tx.EnsureRootFolder(ctx)
		if err != nil {
			return err
		}
		if _, err := tx.InsertRule(ctx, id, uid, folder, core.LocalPrincipalID, "Rule "+uid, kind, 7, false); err != nil {
			return err
		}
		if err := tx.InsertRuleVersion(ctx, NewRuleVersion{RuleID: id, Version: 1, SchemaVersion: 1, Spec: []byte(spec),
			ContentHash: make([]byte, 32), Author: core.LocalActor()}); err != nil {
			return err
		}
		rows := make([]RuleLinkRow, 0, len(links))
		for _, l := range links {
			rows = append(rows, RuleLinkRow{BoardUID: l[0], PanelID: l[1], Refs: []string{"A"}, Origin: false,
				SourceBoardVersion: 1, SourceHash: make([]byte, 32), RuleHash: make([]byte, 32)})
		}
		return tx.ReplaceRuleLinks(ctx, id, rows)
	})
	if err != nil {
		t.Fatalf("rule %s: %v", uid, err)
	}
	return id
}

// listAll is one ListRules call in its own transaction.
func listAll(t *testing.T, d *Db, org core.OrgID, f core.RuleFilter) ([]core.RuleListItem, core.RuleFacets) {
	t.Helper()
	var items []core.RuleListItem
	var facets core.RuleFacets
	err := d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
		var err error
		items, _, facets, err = tx.ListRules(ctx, f)
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	return items, facets
}

// TestListRulesNilFilters (#529 §3.2, r1 #4): nil and empty kind and severity filters keep every
// rule in the list and its facets; a filter keeps the rules matching it in both.
func TestListRulesNilFilters(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			d := openApp(t, db)
			org := bootstrapOrg(t, db)
			storeRuleSpec(t, d, org, "k-1", "threshold", `{"ownerTeam":"a","severity":"SEV1"}`, nil)
			storeRuleSpec(t, d, org, "k-2", "absence", `{"ownerTeam":"a","severity":"SEV2"}`, nil)
			storeRuleSpec(t, d, org, "k-3", "threshold", `{"ownerTeam":"a","severity":"SEV2"}`, nil)
			for _, tc := range []struct {
				name             string
				kinds, sevs      []string
				want             []string
				wantFacetsLinked int64
			}{
				{name: "nil", want: []string{"k-1", "k-2", "k-3"}},
				{name: "empty", kinds: []string{}, sevs: []string{}, want: []string{"k-1", "k-2", "k-3"}},
				{name: "absence", kinds: []string{"absence"}, want: []string{"k-2"}},
				{name: "SEV1", sevs: []string{"SEV1"}, want: []string{"k-1"}},
			} {
				items, facets := listAll(t, d, org, core.RuleFilter{Readable: core.AllRules, Limit: 50, Kinds: tc.kinds, Severities: tc.sevs})
				var uids []string
				for _, it := range items {
					uids = append(uids, it.UID)
				}
				slices.Sort(uids)
				if !slices.Equal(uids, tc.want) || facets.Linked+facets.Standalone != int64(len(tc.want)) {
					t.Errorf("%s: %v facets %+v, want %v and %d in the facets", tc.name, uids, facets, tc.want, len(tc.want))
				}
			}
		})
	}
}

// TestListRulesLinkSummary (#529 §3.3): a list row carries its stored link rows and their distinct
// boards, and its head spec's owner team.
func TestListRulesLinkSummary(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			d := openApp(t, db)
			org := bootstrapOrg(t, db)
			storeRuleSpec(t, d, org, "l-1", "threshold", `{"ownerTeam":"checkout","severity":"SEV2"}`,
				[][2]string{{"b1", "p1"}, {"b1", "p2"}, {"b2", "p1"}})
			storeRuleSpec(t, d, org, "l-2", "threshold", `{"ownerTeam":"payments","severity":"SEV2"}`, nil)
			items, _ := listAll(t, d, org, core.RuleFilter{Readable: core.AllRules, Limit: 50})
			got := map[string]core.RuleListItem{}
			for _, it := range items {
				got[it.UID] = it
			}
			if l := got["l-1"]; l.LinkSummary != (core.RuleLinkSummary{Count: 3, Boards: 2}) || l.Links != 3 || l.OwnerTeam != "checkout" {
				t.Errorf("l-1: links %+v (%d) team %q, want {3 2} and checkout", l.LinkSummary, l.Links, l.OwnerTeam)
			}
			if l := got["l-2"]; l.LinkSummary != (core.RuleLinkSummary{}) || l.OwnerTeam != "payments" {
				t.Errorf("l-2: links %+v team %q, want {0 0} and payments", l.LinkSummary, l.OwnerTeam)
			}
		})
	}
}
