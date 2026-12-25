//go:build itest

package store_test

import (
	"context"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// TestTransitionsOpenIndex (#792 §3.1, T11-013): the index of the alert events' starts.
func TestTransitionsOpenIndex(t *testing.T) {
	testClassIndex(t, "alert_transitions", "alert_transitions_open", "_open_idx", "(org_id, at, id) WHERE kind = 'state' AND to_state IN ('firing','nodata','error')",
		"(org_id, at, id) WHERE ((kind = 'state'::text) AND (to_state = ANY (ARRAY['firing'::text, 'nodata'::text, 'error'::text])))")
}

// TestDeliveriesGroupIndex (#851, T11-013): the index of a group's own attempts (ToldInGroup).
func TestDeliveriesGroupIndex(t *testing.T) {
	const on = "(org_id, contact_point_id, group_key, at)"
	testClassIndex(t, "notification_deliveries", "notification_deliveries_group", "_group_idx", on, on)
}

// testClassIndex: on a database with two retention classes in use, migrate builds index on table, and
// attaches a valid index on every leaf of both; an invalid leftover on a leaf (named with suffix) and a
// parent of another definition are replaced. A second run rebuilds nothing, and a leaf and a class made
// later inherit the index. on is what it is created on, and def how Postgres prints that.
func testClassIndex(t *testing.T, table, index, suffix, on, def string) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
			defer cancel()
			db := storetest.NewDB(t, c)
			opts := store.MigrateOptions{Seed: func() (core.BootstrapSeed, error) {
				return core.BootstrapSeed{OrgSlug: "default", OrgName: "Default organisation",
					Binding: core.BindingSeed{Slug: "default", DatasourceURL: "http://localhost:9"}}, nil
			}}
			if _, err := store.Migrate(ctx, db.OwnerURL, opts); err != nil {
				t.Fatal(err)
			}
			setClass := func(class int) {
				storetest.Exec(t, db.SuperURL, `INSERT INTO retention_policies (org_id, domain, rclass, changed_at)
					SELECT bootstrap_org_id, 'alert_history', $1, now() FROM install_state ON CONFLICT (org_id, domain) DO UPDATE SET rclass = EXCLUDED.rclass`, class)
				storetest.Exec(t, db.SuperURL, "SELECT * FROM public.pulsus_alerting_partitions_maintain()")
			}
			setClass(6)
			// Back to a database that an earlier release migrated.
			storetest.Exec(t, db.SuperURL, "DROP INDEX IF EXISTS public."+index)
			leaf := table + "_r6_" + time.Now().UTC().Format("2006_01")
			storetest.Exec(t, db.SuperURL, "CREATE INDEX "+leaf+suffix+" ON public."+leaf+" "+on)
			storetest.Exec(t, db.SuperURL, "UPDATE pg_index SET indisvalid = false WHERE indexrelid = 'public."+leaf+suffix+"'::regclass")
			storetest.Exec(t, db.SuperURL, "CREATE INDEX "+index+" ON ONLY public."+table+" (org_id)")
			if _, err := store.Migrate(ctx, db.OwnerURL, opts); err != nil {
				t.Fatalf("migrate: %v", err)
			}
			want := "CREATE INDEX " + index + " ON ONLY public." + table + " USING btree " + def
			// The leaves of every class without a valid index under the parent.
			state := func() (string, int64) {
				t.Helper()
				return storetest.QueryString(t, db.SuperURL, `SELECT coalesce((SELECT i.indisvalid::text || ' ' || pg_get_indexdef(i.indexrelid) FROM pg_index i
						WHERE i.indexrelid = to_regclass($1)), 'missing')`, "public."+index),
					storetest.QueryInt(t, db.SuperURL, `SELECT count(*) FROM pg_partition_tree(to_regclass($1)) p WHERE p.isleaf AND NOT EXISTS (
						SELECT 1 FROM pg_partition_tree(to_regclass($2)) x JOIN pg_index i ON i.indexrelid = x.relid
						WHERE i.indrelid = p.relid AND i.indisvalid)`, "public."+table, "public."+index)
			}
			if got, n := state(); got != "true "+want || n != 0 {
				t.Fatalf("%s, %d leaves without it, want it valid on every leaf of both classes", got, n)
			}
			oids := func() string {
				return storetest.QueryString(t, db.SuperURL, "SELECT string_agg(relid::oid::text, ',' ORDER BY relid) FROM pg_partition_tree(to_regclass($1))", "public."+index)
			}
			was := oids()
			if _, err := store.Migrate(ctx, db.OwnerURL, opts); err != nil {
				t.Fatalf("second migrate: %v", err)
			}
			if now := oids(); now != was {
				t.Errorf("a second migrate rebuilt an index: %s, then %s", was, now)
			}
			later := time.Now().UTC().AddDate(0, 8, 0)
			lo := time.Date(later.Year(), later.Month(), 1, 0, 0, 0, 0, time.UTC)
			storetest.Exec(t, db.SuperURL, "CREATE TABLE public."+table+"_r6_"+lo.Format("2006_01")+" PARTITION OF public."+table+"_r6 FOR VALUES FROM ('"+
				lo.Format(time.RFC3339)+"') TO ('"+lo.AddDate(0, 1, 0).Format(time.RFC3339)+"')")
			setClass(25)
			if got, n := state(); got != "true "+want || n != 0 {
				t.Errorf("after a later leaf and class: %s, %d leaves without it", got, n)
			}
			if _, err := store.Migrate(ctx, db.OwnerURL, opts); err != nil {
				t.Errorf("migrate after a later class: %v", err)
			}
		})
	}
}
