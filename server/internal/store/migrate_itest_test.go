//go:build itest

package store_test

import (
	"context"
	"io/fs"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/migrations"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// templateColumns are migration 15's columns (#573): table.column.
var templateColumns = [][2]string{{"contact_points", "templates"}, {"delivery_jobs", "template_fallback"},
	{"notification_deliveries", "template_fallback"}}

// TestMigration15 (T11-012, #573): the three columns are nullable without a default (no
// rewrite); dropping the trigger, its function and the columns (the documented reverse, there is
// no Down section) leaves a schema migration 15 applies to again.
func TestMigration15(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
			defer cancel()
			db := storetest.NewDB(t, c)
			seed := func() (core.BootstrapSeed, error) {
				return core.BootstrapSeed{OrgSlug: "default", OrgName: "Default organisation",
					Binding: core.BindingSeed{Slug: "default", DatasourceURL: "http://localhost:9"}}, nil
			}
			// The migration set up to 15: a later migration would make 15 a missing one.
			fsys := storetest.AheadFS(t, 15)
			migrate := func() {
				t.Helper()
				if _, err := store.Migrate(ctx, db.OwnerURL, store.MigrateOptions{Seed: seed, FS: fsys}); err != nil {
					t.Fatalf("migrate: %v", err)
				}
			}
			check := func(present bool) {
				t.Helper()
				for _, tc := range templateColumns {
					n := storetest.QueryInt(t, db.SuperURL, `SELECT count(*) FROM information_schema.columns WHERE table_schema = 'public'
						AND table_name = $1 AND column_name = $2 AND is_nullable = 'YES' AND column_default IS NULL`, tc[0], tc[1])
					if (n == 1) != present {
						t.Errorf("%s.%s: %d nullable columns without a default, want present %v", tc[0], tc[1], n, present)
					}
				}
			}
			migrate()
			check(true)
			storetest.Exec(t, db.SuperURL, "DROP TRIGGER notification_deliveries_template_fallback ON notification_deliveries")
			storetest.Exec(t, db.SuperURL, "DROP FUNCTION pulsus_delivery_template_fallback()")
			for i := len(templateColumns) - 1; i >= 0; i-- {
				storetest.Exec(t, db.SuperURL, "ALTER TABLE "+templateColumns[i][0]+" DROP COLUMN "+templateColumns[i][1])
			}
			storetest.Exec(t, db.SuperURL, "DELETE FROM goose_db_version WHERE version_id = 15")
			check(false)
			migrate()
			check(true)
			if v := storetest.QueryInt(t, db.SuperURL, "SELECT max(version_id) FROM goose_db_version WHERE is_applied"); v != 15 {
				t.Errorf("version %d, want 15", v)
			}
		})
	}
}

// TestMigration16 (T11-012, T11-014, #574 §3.6), as the production owner role (pulsus_owner,
// NOBYPASSRLS): delivery_jobs.integration_kind is NOT NULL with the constant default webhook (no
// rewrite), nflog_lineages.msgid_domain is nullable without a default, and the route revision
// trigger counts a kind change of a live default's integration; the documented reverse (the
// schema-13 trigger function, the two columns dropped) leaves a schema migration 16 applies to
// again.
func TestMigration16(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
			defer cancel()
			db := storetest.NewDB(t, c)
			if r := storetest.QueryString(t, db.SuperURL, "SELECT rolbypassrls::text FROM pg_roles WHERE rolname = 'pulsus_owner'"); r != "false" {
				t.Fatalf("pulsus_owner bypasses RLS: %s", r)
			}
			seed := func() (core.BootstrapSeed, error) {
				return core.BootstrapSeed{OrgSlug: "default", OrgName: "Default organisation",
					Binding: core.BindingSeed{Slug: "default", DatasourceURL: "http://localhost:9"}}, nil
			}
			migrate := func() {
				t.Helper()
				if _, err := store.Migrate(ctx, db.OwnerURL, store.MigrateOptions{FS: storetest.AheadFS(t, 16), Seed: seed}); err != nil { // up to 16: the later ones apply on top
					t.Fatalf("migrate: %v", err)
				}
			}
			column := func(table, col string) string {
				return storetest.QueryString(t, db.SuperURL, `SELECT coalesce(max(is_nullable || ' ' || coalesce(column_default, 'NULL')), 'absent')
					FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 AND column_name = $2`, table, col)
			}
			check := func(present bool) {
				t.Helper()
				want := map[[2]string]string{{"delivery_jobs", "integration_kind"}: "NO 'webhook'::text", {"nflog_lineages", "msgid_domain"}: "YES NULL"}
				for k, w := range want {
					if !present {
						w = "absent"
					}
					if got := column(k[0], k[1]); got != w {
						t.Errorf("%s.%s: %q, want %q", k[0], k[1], got, w)
					}
				}
			}
			migrate()
			check(true)
			// The trigger: a kind change in place on the live default bumps the revision.
			org, err := uuid.Parse(storetest.QueryString(t, db.SuperURL, "SELECT bootstrap_org_id::text FROM install_state"))
			if err != nil {
				t.Fatal(err)
			}
			cp := uuid.New()
			storetest.OrgExec(t, db.AppURL, org, `INSERT INTO contact_points (org_id, id, uid, name, integrations, delivery, is_default, version,
				created_at, updated_at) VALUES ($1, $2, 'm', 'm', '[{"uid":"a","kind":"webhook","disabled":false,"settings":{}}]', '{}', true, 1, now(), now())`,
				org, cp)
			rev := func() int64 {
				return storetest.QueryInt(t, db.SuperURL, "SELECT revision FROM notify_route_state WHERE org_id = $1", org)
			}
			r0 := rev()
			storetest.OrgExec(t, db.AppURL, org, `UPDATE contact_points SET integrations = jsonb_set(integrations, '{0,kind}', '"email"') WHERE id = $1`, cp)
			if r := rev(); r != r0+1 {
				t.Errorf("revision %d after a kind change, want %d", r, r0+1)
			}
			storetest.OrgExec(t, db.AppURL, org, `UPDATE contact_points SET integrations = jsonb_set(integrations, '{0,settings}', '{"host":"x"}') WHERE id = $1`, cp)
			if r := rev(); r != r0+1 {
				t.Errorf("revision %d after a settings change, want %d", r, r0+1)
			}
			// The documented reverse, as the owner.
			b, err := fs.ReadFile(migrations.FS, "00013_notify_dispatch.sql")
			if err != nil {
				t.Fatal(err)
			}
			fn := regexp.MustCompile(`(?s)CREATE FUNCTION pulsus_route_revision\(\).*?END \$\$;`).Find(b)
			if fn == nil {
				t.Fatal("no schema-13 pulsus_route_revision")
			}
			storetest.Exec(t, db.OwnerURL, strings.Replace(string(fn), "CREATE FUNCTION", "CREATE OR REPLACE FUNCTION", 1))
			storetest.Exec(t, db.OwnerURL, "ALTER TABLE nflog_lineages DROP COLUMN msgid_domain")
			storetest.Exec(t, db.OwnerURL, "ALTER TABLE delivery_jobs DROP COLUMN integration_kind")
			storetest.Exec(t, db.SuperURL, "DELETE FROM goose_db_version WHERE version_id = 16")
			check(false)
			storetest.OrgExec(t, db.AppURL, org, `UPDATE contact_points SET integrations = jsonb_set(integrations, '{0,kind}', '"webhook"') WHERE id = $1`, cp)
			if r := rev(); r != r0+1 {
				t.Errorf("revision %d after a kind change under the schema-13 trigger, want %d", r, r0+1)
			}
			migrate()
			check(true)
			if v := storetest.QueryInt(t, db.SuperURL, "SELECT max(version_id) FROM goose_db_version WHERE is_applied"); v != 16 {
				t.Errorf("version %d, want 16", v)
			}
		})
	}
}

// TestFollowUpIndex (#575, T11-013 note of 2026-12-04): migrate builds notify_alerts_key
// concurrently after the migrations; a run with it valid leaves it alone, an INVALID leftover of a
// failed build and a missing index are built again.
func TestFollowUpIndex(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
			defer cancel()
			db := storetest.NewDB(t, c)
			seed := func() (core.BootstrapSeed, error) {
				return core.BootstrapSeed{OrgSlug: "default", OrgName: "Default organisation",
					Binding: core.BindingSeed{Slug: "default", DatasourceURL: "http://localhost:9"}}, nil
			}
			migrate := func() {
				t.Helper()
				if _, err := store.Migrate(ctx, db.OwnerURL, store.MigrateOptions{Seed: seed}); err != nil {
					t.Fatalf("migrate: %v", err)
				}
			}
			index := func() string {
				return storetest.QueryString(t, db.SuperURL, `SELECT coalesce((SELECT CASE WHEN i.indisvalid THEN 'valid' ELSE 'invalid' END
					FROM pg_index i WHERE i.indexrelid = to_regclass('public.notify_alerts_key')), 'missing')`)
			}
			migrate()
			if got := index(); got != "valid" {
				t.Fatalf("after migrate the index is %s", got)
			}
			oid := storetest.QueryString(t, db.SuperURL, "SELECT 'public.notify_alerts_key'::regclass::oid::text")
			migrate()
			if got := storetest.QueryString(t, db.SuperURL, "SELECT 'public.notify_alerts_key'::regclass::oid::text"); got != oid || index() != "valid" {
				t.Errorf("a second migrate rebuilt a valid index")
			}
			storetest.Exec(t, db.SuperURL, "UPDATE pg_index SET indisvalid = false WHERE indexrelid = 'public.notify_alerts_key'::regclass")
			if got := index(); got != "invalid" {
				t.Fatalf("the index is %s, want invalid", got)
			}
			migrate()
			if got := index(); got != "valid" {
				t.Errorf("an INVALID leftover is %s after migrate, want valid", got)
			}
			storetest.Exec(t, db.SuperURL, "DROP INDEX public.notify_alerts_key")
			migrate()
			if got := index(); got != "valid" {
				t.Errorf("a missing index is %s after migrate, want valid", got)
			}
		})
	}
}

// TestFollowUpConstraint (review r2 #4, r3 #14): right after migration 17 the route_ids CHECK is
// NOT VALID and already refuses a new empty route_ids; the follow-up step then validates it.
func TestFollowUpConstraint(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
			defer cancel()
			db := storetest.NewDB(t, c)
			seed := func() (core.BootstrapSeed, error) {
				return core.BootstrapSeed{OrgSlug: "default", OrgName: "Default organisation",
					Binding: core.BindingSeed{Slug: "default", DatasourceURL: "http://localhost:9"}}, nil
			}
			migrate := func(skip bool) {
				t.Helper()
				if _, err := store.Migrate(ctx, db.OwnerURL, store.MigrateOptions{Seed: seed, SkipFollowUps: skip}); err != nil {
					t.Fatalf("migrate: %v", err)
				}
			}
			validated := func() string {
				return storetest.QueryString(t, db.SuperURL, `SELECT convalidated::text FROM pg_constraint
					WHERE conname = 'notify_alerts_route_ids_check' AND conrelid = 'public.notify_alerts'::regclass`)
			}
			migrate(true)
			if got := validated(); got != "false" {
				t.Fatalf("right after migration 17 the CHECK is validated %s, want false (no scan in the migration)", got)
			}
			code := storetest.ExecCode(t, db.SuperURL, `INSERT INTO notify_alerts (org_id, group_hash, alert_key, starts_at, state, rule_id, labels,
				event_id, origin, route_ids) SELECT bootstrap_org_id, sha256('g'::bytea), substring(sha512('k'::bytea) from 1 for 24), now(), 'firing',
				gen_random_uuid(), '{}', 1, now(), '{}' FROM install_state`)
			if code != "23514" {
				t.Errorf("an empty route_ids under the NOT VALID CHECK = %q, want 23514", code)
			}
			migrate(false)
			if got := validated(); got != "true" {
				t.Errorf("after the follow-up step the CHECK is validated %s, want true", got)
			}
		})
	}
}
