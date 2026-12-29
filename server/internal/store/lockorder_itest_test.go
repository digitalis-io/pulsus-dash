//go:build itest

package store_test

import (
	"context"
	"fmt"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// itest:area-move-race: every statement that waits for several rules takes them in byte order of their
// uids, whatever the database's own order is, so a folder's move, a dispatch and the evaluator never deadlock (#879, #883).
func TestRuleLockOrder(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
			defer cancel()
			db := storetest.NewShiftedDB(t, c)
			if got := storetest.QueryString(t, db.SuperURL, "SELECT min(u) FROM unnest(ARRAY['a-b', 'aa']) u"); got != "aa" {
				t.Fatalf("the database sorts %q first; the test needs an order other than C", got)
			}
			if _, err := store.Migrate(ctx, db.OwnerURL, store.MigrateOptions{Seed: func() (core.BootstrapSeed, error) {
				return core.BootstrapSeed{OrgSlug: "default", OrgName: "Default organisation",
					Binding: core.BindingSeed{Slug: "default", DatasourceURL: "http://localhost:9"}}, nil
			}}); err != nil {
				t.Fatal(err)
			}
			d, err := store.Open(ctx, db.AppURL, 4)
			if err != nil {
				t.Fatal(err)
			}
			defer d.Close()
			st, err := d.InstallState(ctx)
			if err != nil {
				t.Fatal(err)
			}
			folder := uuid.New()
			storetest.Exec(t, db.SuperURL, `INSERT INTO folders (org_id, id, uid, title, path, parent_id)
				SELECT org_id, $1, 'f', 'F', '/f/', id FROM folders WHERE uid = 'root'`, folder)
			// Made, numbered and asked for in the other order: a statement without an order of its own takes aa first.
			ids := []uuid.UUID{uuid.MustParse("00000000-0000-4000-8000-000000000001"), uuid.MustParse("ffffffff-0000-4000-8000-000000000001")}
			for i, uid := range []string{"aa", "a-b"} {
				storetest.Exec(t, db.SuperURL, `INSERT INTO alert_rules (org_id, id, uid, folder_id, owner_sa_id, title, kind, head_version, etag, shard)
					VALUES ($1, $2, $3, $4, gen_random_uuid(), 'r', 'threshold', 1, 1, 0)`, uuid.UUID(st.BootstrapOrg), ids[i], uid, folder)
			}
			for name, lock := range map[string]func(context.Context, *store.OrgTx) error{
				"a dispatch": func(ctx context.Context, tx *store.OrgTx) error { return tx.LockRulesShare(ctx, ids) },
				"a folder's move": func(ctx context.Context, tx *store.OrgTx) error {
					_, err := tx.RulesForMove(ctx, []uuid.UUID{folder})
					return err
				},
				"the evaluator": func(ctx context.Context, tx *store.OrgTx) error {
					at := time.Now()
					_, _, stale, err := tx.WriteEvalBatch(ctx, core.EvalBatch{Marks: []core.EvalMark{{Rule: ids[0], At: at, Status: "ok"}, {Rule: ids[1], At: at, Status: "ok"}}})
					if err == nil && len(stale) > 0 {
						err = fmt.Errorf("the marks of %v did not move", stale)
					}
					return err
				},
			} {
				release := storetest.InTx(t, db.SuperURL, "SELECT 1 FROM alert_rules WHERE uid = 'a-b' FOR UPDATE")
				done := make(chan error, 1)
				go func() { done <- d.Tx(ctx, st.BootstrapOrg, lock) }()
				for storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'") == 0 {
					if ctx.Err() != nil {
						t.Fatalf("%s never waited", name)
					}
					time.Sleep(5 * time.Millisecond)
				}
				if got := storetest.ExecCode(t, db.SuperURL, "SELECT 1 FROM alert_rules WHERE uid = 'aa' FOR UPDATE NOWAIT"); got != "" {
					t.Errorf("%s holds rule aa while it waits for a-b: SQLSTATE %s", name, got)
				}
				release()
				if err := <-done; err != nil {
					t.Errorf("%s: %v", name, err)
				}
			}
		})
	}
}
