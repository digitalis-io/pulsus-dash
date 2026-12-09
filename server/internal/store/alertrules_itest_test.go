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
		if _, err := tx.InsertRule(ctx, id, uid, folder, core.LocalPrincipalID, "Rule "+uid, "threshold", 7); err != nil {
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
