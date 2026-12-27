//go:build itest

package store_test

import (
	"context"
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"regexp"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/migrations"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/rules"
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
				if _, err := store.Migrate(ctx, db.OwnerURL, store.MigrateOptions{Seed: seed, FS: fsys}.BindDefaultsForTest()); err != nil {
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
				if _, err := store.Migrate(ctx, db.OwnerURL, store.MigrateOptions{FS: storetest.AheadFS(t, 16), Seed: seed}.BindDefaultsForTest()); err != nil { // up to 16: the later ones apply on top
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

// TestFollowUpIndexes (T11-013, #576 §3.4): migrate builds the follow-up indexes concurrently
// after the migrations. On a schema-17 database with an INVALID alert_instances_active (of another
// definition) and an unattached index planted on a transitions leaf, migrate rebuilds both: the
// partial index of the live instances, and alert_transitions_rule with every leaf's index attached,
// all valid. A second run changes nothing; a leaf created later inherits the index.
func TestFollowUpIndexes(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
			defer cancel()
			db := storetest.NewDB(t, c)
			seed := func() (core.BootstrapSeed, error) {
				return core.BootstrapSeed{OrgSlug: "default", OrgName: "Default organisation",
					Binding: core.BindingSeed{Slug: "default", DatasourceURL: "http://localhost:9"}}, nil
			}
			if _, err := store.Migrate(ctx, db.OwnerURL, store.MigrateOptions{FS: storetest.AheadFS(t, 17), Seed: seed}.BindDefaultsForTest()); err != nil {
				t.Fatalf("migrate to 17: %v", err)
			}
			leaf := "alert_transitions_r13_" + time.Now().UTC().Format("2006_01")
			// This binary's migrate built the follow-up indexes already: back to a schema-17 state.
			storetest.Exec(t, db.SuperURL, "DROP INDEX IF EXISTS public.alert_instances_active")
			storetest.Exec(t, db.SuperURL, "DROP INDEX IF EXISTS public.alert_transitions_rule")
			storetest.Exec(t, db.SuperURL, "DROP INDEX IF EXISTS public.alert_transitions_r13_rule")
			storetest.Exec(t, db.SuperURL, "CREATE INDEX alert_instances_active ON public.alert_instances (org_id)")
			storetest.Exec(t, db.SuperURL, "UPDATE pg_index SET indisvalid = false WHERE indexrelid = 'public.alert_instances_active'::regclass")
			storetest.Exec(t, db.SuperURL, "CREATE INDEX "+leaf+"_rule_idx ON public."+leaf+" (org_id, rule_id, at, id)")
			planted := storetest.QueryString(t, db.SuperURL, "SELECT 'public."+leaf+"_rule_idx'::regclass::oid::text")
			if _, err := store.Migrate(ctx, db.OwnerURL, store.MigrateOptions{Seed: seed}); err != nil {
				t.Fatalf("migrate: %v", err)
			}
			state := func() string {
				return storetest.QueryString(t, db.SuperURL, `SELECT
					coalesce((SELECT i.indisvalid::text || ' ' || pg_get_indexdef(i.indexrelid) FROM pg_index i
					          WHERE i.indexrelid = to_regclass('public.alert_instances_active')), 'missing') || ' | ' ||
					coalesce((SELECT i.indisvalid::text FROM pg_index i WHERE i.indexrelid = to_regclass('public.alert_transitions_rule')), 'missing') || ' | ' ||
					coalesce((SELECT i.indisvalid::text FROM pg_index i WHERE i.indexrelid = to_regclass('public.alert_transitions_r13_rule')), 'missing')`)
			}
			want := "true CREATE INDEX alert_instances_active ON public.alert_instances USING btree (org_id, rule_id, labels_hash) WHERE (state <> 'normal'::text) | true | true"
			if got := state(); got != want {
				t.Fatalf("after migrate: %s\nwant %s", got, want)
			}
			// Every leaf of the transitions has a valid index attached under alert_transitions_r13_rule.
			unattached := func() int64 {
				return storetest.QueryInt(t, db.SuperURL, `SELECT count(*) FROM pg_inherits l
					WHERE l.inhparent = 'public.alert_transitions_r13'::regclass AND NOT EXISTS (
					  SELECT 1 FROM pg_inherits x JOIN pg_index i ON i.indexrelid = x.inhrelid
					  WHERE x.inhparent = 'public.alert_transitions_r13_rule'::regclass AND i.indrelid = l.inhrelid AND i.indisvalid)`)
			}
			if n := unattached(); n != 0 {
				t.Errorf("%d leaves without a valid attached rule index", n)
			}
			if got := storetest.QueryString(t, db.SuperURL, "SELECT coalesce(to_regclass('public."+leaf+"_rule_idx')::oid::text, 'missing')"); got == planted {
				t.Error("the planted unattached leaf index was kept, want it replaced")
			}
			oids := func() string {
				return storetest.QueryString(t, db.SuperURL, `SELECT string_agg(c.oid::text, ',' ORDER BY c.relname) FROM pg_class c
					WHERE c.relkind IN ('i', 'I') AND (c.relname IN ('alert_instances_active', 'alert_transitions_rule', 'alert_transitions_r13_rule')
					  OR c.relname LIKE 'alert\_transitions\_r13\_%\_rule\_idx')`)
			}
			before := oids()
			if _, err := store.Migrate(ctx, db.OwnerURL, store.MigrateOptions{Seed: seed}); err != nil {
				t.Fatalf("second migrate: %v", err)
			}
			if after := oids(); after != before || state() != want {
				t.Errorf("a second migrate rebuilt an index: %s → %s", before, after)
			}
			later := time.Now().UTC().AddDate(0, 8, 0)
			lo := time.Date(later.Year(), later.Month(), 1, 0, 0, 0, 0, time.UTC)
			storetest.Exec(t, db.SuperURL, "CREATE TABLE public.alert_transitions_r13_"+lo.Format("2006_01")+" PARTITION OF public.alert_transitions_r13 FOR VALUES FROM ('"+
				lo.Format(time.RFC3339)+"') TO ('"+lo.AddDate(0, 1, 0).Format(time.RFC3339)+"')")
			if n := unattached(); n != 0 || state() != want {
				t.Errorf("a later leaf: %d leaves without the index, state %s", n, state())
			}
		})
	}
}

// schema25Claim is the create's key claim of the schema-25 binary (#629), verbatim: it never reads
// alert_rule_batch_idempotency.
const schema25Claim = `INSERT INTO alert_rule_idempotency (org_id, idem_key, request_hash, rule_id, created_at)
VALUES ($1, $2, $3, $4, now())
ON CONFLICT (org_id, idem_key) DO UPDATE
  SET request_hash = EXCLUDED.request_hash, rule_id = EXCLUDED.rule_id, created_at = EXCLUDED.created_at,
      rule_uid = NULL, etag = NULL, response = NULL
  WHERE alert_rule_idempotency.created_at <= now() - interval '24 hours'
RETURNING rule_id`

// TestBatchKeyMixedVersion (T11-012, #527 §3.1, review r5 #7): alert_rule_batch_idempotency beside
// a schema-25 binary. Its create claims keys as before, a fresh one and one an expired batch row
// holds alike, and leaves the batch rows alone; this binary's batch refuses a key live on a create
// (422) and reclaims it once that row has expired. A batch row answered without its uids is refused.
func TestBatchKeyMixedVersion(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
			defer cancel()
			db := storetest.NewDB(t, c)
			seed := func() (core.BootstrapSeed, error) {
				return core.BootstrapSeed{OrgSlug: "default", OrgName: "Default organisation",
					Binding: core.BindingSeed{Slug: "default", DatasourceURL: "http://localhost:9"}}, nil
			}
			if _, err := store.Migrate(ctx, db.OwnerURL, store.MigrateOptions{Seed: seed}); err != nil {
				t.Fatalf("migrate: %v", err)
			}
			app, err := store.Open(ctx, db.AppURL, 4)
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(app.Close)
			st, err := app.InstallState(ctx)
			if err != nil {
				t.Fatal(err)
			}
			org := st.BootstrapOrg
			rc := &core.RequestCtx{Org: org, Actor: core.LocalActor(), RequestID: "itest-mixed", Principal: core.LocalPrincipal, Scope: core.FullTenantScope()}
			svc := rules.New(app, nil)
			spec, err := os.ReadFile("../../../wire/fixtures/alert-rule-spec/valid-standalone.json")
			if err != nil {
				t.Fatal(err)
			}
			rule, err := svc.CreateRule(ctx, rc, spec)
			if err != nil {
				t.Fatalf("create: %v", err)
			}
			batchRow := func(key, age string) {
				storetest.Exec(t, db.SuperURL, `INSERT INTO alert_rule_batch_idempotency (org_id, idem_key, request_hash, created_at, rule_uids, response)
					VALUES ($1, $2::text, sha256(convert_to($2::text, 'UTF8')), now() - $3::interval, ARRAY[$4::text], '\x7b7d')`, uuid.UUID(org), key, age, rule.UID)
			}
			batchRow("k-live", "1 minute")
			batchRow("k-expired", "25 hours")
			expiredAt := storetest.QueryString(t, db.SuperURL, "SELECT created_at::text FROM alert_rule_batch_idempotency WHERE idem_key = 'k-expired'")

			// The schema-25 create: a fresh key, then the key an expired batch row holds.
			for _, key := range []string{"k-fresh", "k-expired"} {
				storetest.OrgExec(t, db.AppURL, org, schema25Claim, uuid.UUID(org), key, make([]byte, 32), rule.ID)
				if n := storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM alert_rule_idempotency WHERE idem_key = $1 AND created_at > now() - interval '1 hour'", key); n != 1 {
					t.Fatalf("%s: %d live create rows, want 1", key, n)
				}
			}
			if got := storetest.QueryString(t, db.SuperURL, "SELECT created_at::text FROM alert_rule_batch_idempotency WHERE idem_key = 'k-expired'"); got != expiredAt {
				t.Fatalf("the expired batch row moved: %s, want %s", got, expiredAt)
			}

			render := func(rs []core.AlertRule) ([]byte, error) { return []byte(`{"rules":[]}`), nil }
			specs := []json.RawMessage{spec}
			if _, err := svc.CreateRules(ctx, rc, specs, "k-expired", render); !errors.Is(err, core.ErrIdempotencyKeyReused) {
				t.Fatalf("batch on a live create key: %v, want ErrIdempotencyKeyReused", err)
			}
			storetest.Exec(t, db.SuperURL, "UPDATE alert_rule_idempotency SET created_at = now() - interval '25 hours' WHERE idem_key = 'k-expired'")
			res, err := svc.CreateRules(ctx, rc, specs, "k-expired", render)
			if err != nil || res.Replayed || len(res.Rules) != 1 {
				t.Fatalf("batch after the create row expired: %+v %v, want one new rule", res, err)
			}
			if n := storetest.QueryInt(t, db.SuperURL, `SELECT count(*) FROM alert_rule_batch_idempotency WHERE idem_key = 'k-expired'
				AND created_at > now() - interval '1 hour' AND rule_uids = ARRAY[$1::text]`, res.Rules[0].UID); n != 1 {
				t.Fatalf("%d reclaimed batch rows, want 1", n)
			}
			// An answer needs its uids.
			if code := storetest.OrgExecCode(t, db.AppURL, org, `INSERT INTO alert_rule_batch_idempotency (org_id, idem_key, request_hash, response)
				VALUES ($1, 'k-bad', sha256('x'::bytea), '\x7b7d')`, uuid.UUID(org)); code != "23514" {
				t.Fatalf("answered row without uids: %q, want 23514", code)
			}
		})
	}
}

// replayMigration is the migration of the state-at history (#666).
const replayMigration = "alert_replay"

// TestMigration30Additive (T11-012, T11-013, T11-026, #666 §3.4): on the previous schema with
// 10 000 transitions and instances, the migration rewrites neither table (their files are the
// same), leaves the five new columns NULL, and creates the carries' class parent and leaves with
// RLS forced on them and on the two coverage tables; the app role holds SELECT and INSERT on the
// carries' parent and no privilege on a partition.
func TestMigration30Additive(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
			defer cancel()
			db := storetest.NewDB(t, c)
			seed := func() (core.BootstrapSeed, error) {
				return core.BootstrapSeed{OrgSlug: "default", OrgName: "Default organisation",
					Binding: core.BindingSeed{Slug: "default", DatasourceURL: "http://localhost:9"}}, nil
			}
			entries, err := fs.ReadDir(migrations.FS, ".")
			if err != nil {
				t.Fatal(err)
			}
			var prev, this int64
			for _, e := range entries {
				v, err := strconv.ParseInt(strings.SplitN(e.Name(), "_", 2)[0], 10, 64)
				if err != nil {
					continue
				}
				if strings.Contains(e.Name(), replayMigration) {
					this = v
				} else if this == 0 {
					prev = max(prev, v)
				}
			}
			if this == 0 || prev == 0 {
				t.Fatalf("migrations: replay %d, previous %d", this, prev)
			}
			if _, err := store.Migrate(ctx, db.OwnerURL, store.MigrateOptions{FS: storetest.AheadFS(t, prev), Seed: seed}.BindDefaultsForTest()); err != nil {
				t.Fatalf("migrate to %d: %v", prev, err)
			}
			storetest.Exec(t, db.SuperURL, `INSERT INTO alert_rules (org_id, id, uid, folder_id, owner_sa_id, title, kind, head_version, etag, shard)
				SELECT o.id, '00000000-0000-4000-8000-000000000001', 'm30', f.id, gen_random_uuid(), 'm30', 'threshold', 1, 1, 0
				FROM orgs o JOIN folders f ON f.org_id = o.id LIMIT 1`)
			storetest.Exec(t, db.SuperURL, `INSERT INTO alert_instances (org_id, rule_id, labels_hash, labels, series_labels, state, state_since, fencing,
				eval_state, history_since) SELECT org_id, id, int8send(g), '{}', '{}', 'firing', now(), 1, '{}', now()
				FROM alert_rules, generate_series(1, 10000) g`)
			storetest.Exec(t, db.SuperURL, `INSERT INTO alert_transitions (org_id, rclass, at, id, rule_id, rule_version, labels_hash, kind, from_state,
				to_state, from_since, flags_before, flags_after, severity, tenant_binding_id, labels, fencing, data_status)
				SELECT org_id, 13, now() - g * interval '1 second', gen_random_uuid(), id, 1, int8send(g), 'state', 'normal', 'firing', now(), 0, 0,
				'SEV2', gen_random_uuid(), '{}', 1, 'ok' FROM alert_rules, generate_series(1, 10000) g`)
			files := func() string {
				return storetest.QueryString(t, db.SuperURL, `SELECT string_agg(c.relname || '=' || c.relfilenode, ',' ORDER BY c.relname) FROM pg_class c
					WHERE c.relkind = 'r' AND (c.relname = 'alert_instances' OR c.relname LIKE 'alert\_transitions\_r13\_%')`)
			}
			before := files()
			if _, err := store.Migrate(ctx, db.OwnerURL, store.MigrateOptions{Seed: seed}); err != nil {
				t.Fatalf("migrate: %v", err)
			}
			if after := files(); after != before {
				t.Errorf("a table was rewritten:\n%s\n%s", before, after)
			}
			if n := storetest.QueryInt(t, db.SuperURL, `SELECT count(*) FROM alert_transitions WHERE state_since IS NULL AND fired_at IS NULL AND resolved_at IS NULL`); n != 10000 {
				t.Errorf("%d transitions with NULL timers, want 10000", n)
			}
			if n := storetest.QueryInt(t, db.SuperURL, `SELECT count(*) FROM alert_instances WHERE history_version IS NULL AND carry_since IS NULL`); n != 10000 {
				t.Errorf("%d instances with NULL carry columns, want 10000", n)
			}
			leaf := "alert_transition_carries_r13_" + time.Now().UTC().Format("2006_01")
			for _, rel := range []string{"alert_transition_carries", "alert_transition_carries_r13", leaf, "alert_replay_coverage", "alert_replay_hours", "alert_rule_deletions"} {
				if got := storetest.QueryString(t, db.SuperURL, `SELECT coalesce((SELECT (relrowsecurity AND relforcerowsecurity)::text FROM pg_class
					WHERE oid = to_regclass('public.' || $1)), 'missing')`, rel); got != "true" {
					t.Errorf("%s: RLS enabled and forced %s, want true", rel, got)
				}
			}
			if got := storetest.QueryString(t, db.SuperURL, `SELECT has_table_privilege('pulsus_app', 'public.alert_transition_carries', 'SELECT')::text || ' ' ||
				has_table_privilege('pulsus_app', 'public.alert_transition_carries', 'INSERT')::text || ' ' ||
				has_table_privilege('pulsus_app', 'public.alert_transition_carries', 'UPDATE')::text || ' ' ||
				has_table_privilege('pulsus_app', 'public.alert_transition_carries_r13', 'SELECT')::text || ' ' ||
				has_table_privilege('pulsus_app', 'public.`+leaf+`', 'SELECT')::text || ' ' ||
				has_table_privilege('pulsus_app', 'public.alert_replay_hours', 'DELETE')::text`); got != "true true false false false true" {
				t.Errorf("privileges %q, want parent SELECT and INSERT only, no partition privilege, DELETE on the hours", got)
			}
			if n := storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM pg_inherits WHERE inhparent = 'public.alert_transition_carries_r13'::regclass"); n < 14 {
				t.Errorf("%d carry leaves, want the class's 13 months back and 3 ahead", n)
			}
		})
	}
}

// TestMigration32 (T11-002, T11-003, #628): notification_templates refuses a bad name and an
// oversized body, and its RLS is forced with a WITH CHECK that refuses another organisation's row.
func TestMigration32(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
			defer cancel()
			db := storetest.NewDB(t, c)
			seed := func() (core.BootstrapSeed, error) {
				return core.BootstrapSeed{OrgSlug: "default", OrgName: "Default organisation",
					Binding: core.BindingSeed{Slug: "default", DatasourceURL: "http://localhost:9"}}, nil
			}
			if _, err := store.Migrate(ctx, db.OwnerURL, store.MigrateOptions{Seed: seed}); err != nil {
				t.Fatalf("migrate: %v", err)
			}
			org := uuid.MustParse(storetest.QueryString(t, db.SuperURL, "SELECT bootstrap_org_id::text FROM install_state"))
			other := uuid.New()
			storetest.Exec(t, db.SuperURL, "INSERT INTO orgs (id, slug, name) VALUES ($1, 'other', 'Other')", other)
			const insert = "INSERT INTO notification_templates (org_id, name, id, body, version) VALUES ($1, $2, gen_random_uuid(), $3, 1)"
			if code := storetest.OrgExecCode(t, db.AppURL, org, insert, org, "footer", "x"); code != "" {
				t.Errorf("a valid row: %s", code)
			}
			for _, tc := range []struct{ name, body string }{{"a b", "x"}, {".lead", "x"}, {strings.Repeat("n", 101), "x"}, {"big", strings.Repeat("x", 65537)}, {"empty", ""}} {
				if code := storetest.OrgExecCode(t, db.AppURL, org, insert, org, tc.name, tc.body); code != "23514" {
					t.Errorf("name %.20q body %d bytes: %q, want the CHECK violation 23514", tc.name, len(tc.body), code)
				}
			}
			if code := storetest.OrgExecCode(t, db.AppURL, org, insert, other, "footer", "x"); code != "42501" {
				t.Errorf("another organisation's row: %q, want the RLS refusal 42501", code)
			}
			if got := storetest.QueryString(t, db.SuperURL, `SELECT coalesce((SELECT (relrowsecurity AND relforcerowsecurity)::text FROM pg_class
				WHERE oid = to_regclass('public.notification_templates')), 'missing')`); got != "true" {
				t.Errorf("RLS enabled and forced: %s, want true", got)
			}
		})
	}
}

// TestMigration33 (T11-002, T11-003, T11-012, #694): incident_routes and incident_route_fallbacks
// refuse an empty or oversized reference and a labels hash that is not 8 bytes, their RLS is forced
// with a WITH CHECK that refuses another organisation's row, and the app role may update
// alert_transitions.incident_id and no other column.
func TestMigration33(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
			defer cancel()
			db := storetest.NewDB(t, c)
			seed := func() (core.BootstrapSeed, error) {
				return core.BootstrapSeed{OrgSlug: "default", OrgName: "Default organisation",
					Binding: core.BindingSeed{Slug: "default", DatasourceURL: "http://localhost:9"}}, nil
			}
			if _, err := store.Migrate(ctx, db.OwnerURL, store.MigrateOptions{Seed: seed}); err != nil {
				t.Fatalf("migrate: %v", err)
			}
			org := uuid.MustParse(storetest.QueryString(t, db.SuperURL, "SELECT bootstrap_org_id::text FROM install_state"))
			other := uuid.New()
			storetest.Exec(t, db.SuperURL, "INSERT INTO orgs (id, slug, name) VALUES ($1, 'other', 'Other')", other)
			inc := uuid.New()
			storetest.Exec(t, db.SuperURL, `INSERT INTO incidents (org_id, id, number, title, severity, status, opened_at, last_onset_at, last_activity_at)
				VALUES ($1, $2, 1, 'I', 'SEV2', 'open', now(), now(), now())`, org, inc)
			const route = "INSERT INTO incident_routes (org_id, incident_id, ref, group_key, created_at, fencing) VALUES ($1, $2, $3, 'k', now(), 1)"
			const fallback = `INSERT INTO incident_route_fallbacks (org_id, rule_id, labels_hash, starts_at, ref, group_key, created_at)
				VALUES ($1, gen_random_uuid(), $2, now(), 'hook', 'k', now())`
			if code := storetest.OrgExecCode(t, db.AppURL, org, route, org, inc, "hook"); code != "" {
				t.Errorf("a valid route: %s", code)
			}
			if code := storetest.OrgExecCode(t, db.AppURL, org, fallback, org, []byte{1, 2, 3, 4, 5, 6, 7, 8}); code != "" {
				t.Errorf("a valid fallback: %s", code)
			}
			for _, ref := range []string{"", strings.Repeat("r", 201)} {
				if code := storetest.OrgExecCode(t, db.AppURL, org, route, org, inc, ref); code != "23514" {
					t.Errorf("ref of %d characters: %q, want the CHECK violation 23514", len(ref), code)
				}
			}
			if code := storetest.OrgExecCode(t, db.AppURL, org, fallback, org, []byte{1, 2, 3}); code != "23514" {
				t.Errorf("a 3-byte labels hash: %q, want the CHECK violation 23514", code)
			}
			if code := storetest.OrgExecCode(t, db.AppURL, org, fallback, other, []byte{1, 2, 3, 4, 5, 6, 7, 8}); code != "42501" {
				t.Errorf("another organisation's fallback: %q, want the RLS refusal 42501", code)
			}
			if got := storetest.QueryString(t, db.SuperURL, `SELECT string_agg((relrowsecurity AND relforcerowsecurity)::text, ' ' ORDER BY relname)
				FROM pg_class WHERE relname IN ('incident_routes', 'incident_route_fallbacks') AND relkind = 'r'`); got != "true true" {
				t.Errorf("RLS enabled and forced: %s, want true true", got)
			}
			if got := storetest.QueryString(t, db.SuperURL, `SELECT has_column_privilege('pulsus_app', 'public.alert_transitions', 'incident_id', 'UPDATE')::text
				|| ' ' || has_column_privilege('pulsus_app', 'public.alert_transitions', 'to_state', 'UPDATE')::text
				|| ' ' || has_table_privilege('pulsus_app', 'public.incident_routes', 'DELETE')::text`); got != "true false false" {
				t.Errorf("privileges %q, want UPDATE on incident_id only and no DELETE on incident_routes", got)
			}
		})
	}
}

// TestMigration34 (T11-002, T11-012, T11-013, #695): the incidents' ack and resolve columns, the
// resolve guard on both incident tables, the feed's NOTIFY triggers, and the follow-up index of
// the feed rows' incident (valid after migrate).
func TestMigration34(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
			defer cancel()
			db := storetest.NewDB(t, c)
			seed := func() (core.BootstrapSeed, error) {
				return core.BootstrapSeed{OrgSlug: "default", OrgName: "Default organisation",
					Binding: core.BindingSeed{Slug: "default", DatasourceURL: "http://localhost:9"}}, nil
			}
			if _, err := store.Migrate(ctx, db.OwnerURL, store.MigrateOptions{Seed: seed}); err != nil {
				t.Fatalf("migrate: %v", err)
			}
			if got := storetest.QueryString(t, db.SuperURL, `SELECT coalesce(string_agg(column_name || ':' || data_type || ':' || is_nullable, ' '
				ORDER BY column_name), '') FROM information_schema.columns WHERE table_name = 'incidents'
				AND column_name IN ('acked_at', 'acked_by', 'unacked_at', 'resolved_by')`); got !=
				"acked_at:timestamp with time zone:YES acked_by:uuid:YES resolved_by:uuid:YES unacked_at:timestamp with time zone:YES" {
				t.Errorf("columns %q", got)
			}
			if got := storetest.QueryString(t, db.SuperURL, `SELECT string_agg(tgname, ' ' ORDER BY tgname) FROM pg_trigger
				WHERE tgrelid IN ('public.incidents'::regclass, 'public.incident_alerts'::regclass) AND NOT tgisinternal`); got !=
				"incident_alerts_feed incident_alerts_feed_update incident_alerts_resolve_guard incidents_feed incidents_feed_update incidents_resolve_guard" {
				t.Errorf("triggers %q", got)
			}
			if got := storetest.QueryString(t, db.SuperURL, `SELECT coalesce((SELECT indisvalid::text || ' ' || pg_get_indexdef(indexrelid) FROM pg_index
				WHERE indexrelid = to_regclass('public.incident_alerts_member_active')), 'missing')`); got !=
				"true CREATE INDEX incident_alerts_member_active ON public.incident_alerts USING btree (org_id, rule_id, labels_hash) WHERE active" {
				t.Errorf("follow-up index %q", got)
			}
		})
	}
}

// TestMigration35 (T11-002, T11-003, T11-012, T11-013, #693): the incidents' merge and origin
// columns and their NOT VALID constraints, the members' role, the stage-1 results table with the
// app role's grants, the guard extended to merged incidents, and the follow-up index of the merged
// incidents (valid after migrate).
func TestMigration35(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
			defer cancel()
			db := storetest.NewDB(t, c)
			seed := func() (core.BootstrapSeed, error) {
				return core.BootstrapSeed{OrgSlug: "default", OrgName: "Default organisation",
					Binding: core.BindingSeed{Slug: "default", DatasourceURL: "http://localhost:9"}}, nil
			}
			if _, err := store.Migrate(ctx, db.OwnerURL, store.MigrateOptions{Seed: seed}); err != nil {
				t.Fatalf("migrate: %v", err)
			}
			cols := func(table string, names ...string) string {
				return storetest.QueryString(t, db.SuperURL, `SELECT coalesce(string_agg(column_name || ':' || data_type || ':' || is_nullable ||
					':' || coalesce(column_default, '-'), ' ' ORDER BY column_name), '') FROM information_schema.columns WHERE table_name = $1
					AND column_name = ANY($2)`, table, names)
			}
			if got := cols("incidents", "merged_into", "origin_unit", "origin_entity_key", "origin_explained", "origin_at"); got !=
				"merged_into:uuid:YES:- origin_at:timestamp with time zone:YES:- origin_entity_key:text:YES:- origin_explained:ARRAY:YES:- origin_unit:text:YES:-" {
				t.Errorf("incidents columns %q", got)
			}
			if got := cols("incident_alerts", "role"); got != "role:text:NO:'none'::text" {
				t.Errorf("incident_alerts.role %q", got)
			}
			if got := cols("incident_origin_results", "org_id", "id", "incident_id", "unit", "entity_key", "explained", "created_at", "at"); got !=
				"at:timestamp with time zone:YES:- created_at:timestamp with time zone:NO:clock_timestamp() entity_key:text:YES:- explained:ARRAY:NO:- "+
					"id:bigint:NO:- incident_id:uuid:NO:- org_id:uuid:NO:- unit:text:NO:-" {
				t.Errorf("incident_origin_results columns %q", got)
			}
			if got := storetest.QueryString(t, db.SuperURL, `SELECT string_agg(conname || ':' || contype::text || ':' || convalidated::text, ' ' ORDER BY conname)
				FROM pg_constraint WHERE conname IN ('incidents_merged_into', 'incidents_origin', 'incident_alerts_role')`); got !=
				"incident_alerts_role:c:false incidents_merged_into:f:false incidents_origin:c:false" {
				t.Errorf("constraints %q", got)
			}
			if got := storetest.QueryString(t, db.SuperURL, `SELECT string_agg(privilege_type, ',' ORDER BY privilege_type) FROM information_schema.role_table_grants
				WHERE grantee = 'pulsus_app' AND table_name = 'incident_origin_results'`); got != "DELETE,INSERT,SELECT" {
				t.Errorf("app grants %q, want DELETE,INSERT,SELECT", got)
			}
			if got := storetest.QueryString(t, db.SuperURL, `SELECT string_agg(column_name, ',' ORDER BY column_name) FROM information_schema.column_privileges
				WHERE grantee = 'pulsus_app' AND table_name = 'incident_origin_results' AND privilege_type = 'UPDATE'`); got != "at" {
				t.Errorf("app column updates %q, want at", got)
			}
			if got := storetest.QueryString(t, db.SuperURL, `SELECT (pg_get_functiondef('public.pulsus_incident_resolve_guard'::regproc) LIKE '%merged_into%')::text`); got != "true" {
				t.Error("the guard does not freeze merged incidents")
			}
			if got := storetest.QueryString(t, db.SuperURL, `SELECT coalesce((SELECT indisvalid::text || ' ' || pg_get_indexdef(indexrelid) FROM pg_index
				WHERE indexrelid = to_regclass('public.incidents_merged')), 'missing')`); got !=
				"true CREATE INDEX incidents_merged ON public.incidents USING btree (org_id, merged_into) WHERE (merged_into IS NOT NULL)" {
				t.Errorf("follow-up index %q", got)
			}
		})
	}
}

// TestMigration36 (T11-002, T11-003, T11-012, #706): the stage-1 run records under the RLS template
// with their CHECKs and the app role's grants (a composite foreign key: a row naming another
// organisation's incident is 23503, a row of another organisation 42501), and the results' onset
// and the NOT VALID CHECK that admits a clear (unit ”, no entity, nothing explained).
func TestMigration36(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
			defer cancel()
			db := storetest.NewDB(t, c)
			seed := func() (core.BootstrapSeed, error) {
				return core.BootstrapSeed{OrgSlug: "default", OrgName: "Default organisation",
					Binding: core.BindingSeed{Slug: "default", DatasourceURL: "http://localhost:9"}}, nil
			}
			if _, err := store.Migrate(ctx, db.OwnerURL, store.MigrateOptions{Seed: seed}); err != nil {
				t.Fatalf("migrate: %v", err)
			}
			cols := func(table string, names ...string) string {
				return storetest.QueryString(t, db.SuperURL, `SELECT coalesce(string_agg(column_name || ':' || data_type || ':' || is_nullable ||
					':' || coalesce(column_default, '-'), ' ' ORDER BY column_name), '') FROM information_schema.columns WHERE table_name = $1
					AND column_name = ANY($2)`, table, names)
			}
			if got := cols("incident_origin_runs", "org_id", "incident_id", "inputs_hash", "engine_version", "degraded", "unit", "fencing", "ran_at"); got !=
				"degraded:boolean:NO:- engine_version:text:NO:- fencing:bigint:NO:- incident_id:uuid:NO:- inputs_hash:bytea:NO:- "+
					"org_id:uuid:NO:- ran_at:timestamp with time zone:NO:clock_timestamp() unit:text:YES:-" {
				t.Errorf("incident_origin_runs columns %q", got)
			}
			if got := cols("incident_origin_results", "onset"); got != "onset:timestamp with time zone:YES:-" {
				t.Errorf("incident_origin_results.onset %q", got)
			}
			if got := storetest.QueryString(t, db.SuperURL, `SELECT string_agg(conname || ':' || convalidated::text, ' ' ORDER BY conname) FROM pg_constraint
				WHERE conrelid = 'public.incident_origin_results'::regclass AND contype = 'c' AND conname LIKE '%unit%'`); got != "incident_origin_results_unit:false" {
				t.Errorf("results unit constraints %q, want the NOT VALID one only", got)
			}
			if got := storetest.QueryString(t, db.SuperURL, `SELECT string_agg(privilege_type, ',' ORDER BY privilege_type) FROM information_schema.role_table_grants
				WHERE grantee = 'pulsus_app' AND table_name = 'incident_origin_runs'`); got != "DELETE,INSERT,SELECT,UPDATE" {
				t.Errorf("app grants %q", got)
			}
			if got := storetest.QueryString(t, db.SuperURL, `SELECT relrowsecurity::text || ' ' || relforcerowsecurity::text FROM pg_class
				WHERE oid = 'public.incident_origin_runs'::regclass`); got != "true true" {
				t.Errorf("row security %q", got)
			}
			orgA := uuid.MustParse(storetest.QueryString(t, db.SuperURL, "SELECT bootstrap_org_id::text FROM install_state"))
			orgB := uuid.New()
			storetest.Exec(t, db.SuperURL, "INSERT INTO orgs (id, slug, name) VALUES ($1, 'org-b', 'Org B')", orgB)
			inc := uuid.New()
			storetest.Exec(t, db.SuperURL, `INSERT INTO incidents (org_id, id, number, title, severity, status, opened_at, last_onset_at, last_activity_at)
				VALUES ($1, $2, 1, 'i', 'SEV2', 'open', now(), now(), now())`, orgA, inc)
			ins := `INSERT INTO incident_origin_runs (org_id, incident_id, inputs_hash, engine_version, degraded, unit, fencing)
				VALUES ($1, $2, sha256('x'::bytea), 's1-v2', true, NULL, 1)`
			if code := storetest.OrgExecCode(t, db.AppURL, orgB, ins, orgB, inc); code != "23503" {
				t.Errorf("org B naming org A's incident: %q, want 23503", code)
			}
			if code := storetest.OrgExecCode(t, db.AppURL, orgB, ins, orgA, inc); code != "42501" {
				t.Errorf("org B writing an org A row: %q, want 42501", code)
			}
			for name, x := range map[string]struct{ sql, code string }{
				"short hash": {`INSERT INTO incident_origin_runs (org_id, incident_id, inputs_hash, engine_version, degraded, fencing)
					VALUES ($1, $2, '\x01', 's1-v2', true, 1)`, "23514"},
				"empty unit": {`INSERT INTO incident_origin_runs (org_id, incident_id, inputs_hash, engine_version, degraded, unit, fencing)
					VALUES ($1, $2, sha256('x'::bytea), 's1-v2', true, '', 1)`, "23514"},
				"a clear": {`INSERT INTO incident_origin_results (org_id, incident_id, unit, explained) VALUES ($1, $2, '', '{}')`, ""},
				"a clear with an entity": {`INSERT INTO incident_origin_results (org_id, incident_id, unit, entity_key, explained)
					VALUES ($1, $2, '', 'e1', '{}')`, "23514"},
				"a clear explaining": {`INSERT INTO incident_origin_results (org_id, incident_id, unit, explained) VALUES ($1, $2, '', '{e1}')`, "23514"},
			} {
				if code := storetest.ExecCode(t, db.SuperURL, x.sql, orgA, inc); code != x.code {
					t.Errorf("%s: %q, want %q", name, code, x.code)
				}
			}
		})
	}
}

// TestMigration46 (itest:folders-migration, T11-012, T11-013, #877): boards and rules of schema 45 keep
// every column, no table is rewritten, and the new constraints hold for the rows written from here on.
func TestMigration46(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
			defer cancel()
			db := storetest.NewDB(t, c)
			seed := func() (core.BootstrapSeed, error) {
				return core.BootstrapSeed{OrgSlug: "default", OrgName: "Default organisation",
					Binding: core.BindingSeed{Slug: "default", DatasourceURL: "http://localhost:9"}}, nil
			}
			if _, err := store.Migrate(ctx, db.OwnerURL, store.MigrateOptions{FS: storetest.AheadFS(t, 45), Seed: seed}.BindDefaultsForTest()); err != nil {
				t.Fatalf("migrate to 45: %v", err)
			}
			storetest.Exec(t, db.SuperURL, "INSERT INTO orgs (id, slug, name) VALUES (gen_random_uuid(), 'other', 'Other')")
			storetest.Exec(t, db.SuperURL, `INSERT INTO folders (org_id, id, uid, title, path) SELECT id, gen_random_uuid(), 'root', 'Root', '/' FROM orgs ON CONFLICT DO NOTHING`)
			storetest.Exec(t, db.SuperURL, `INSERT INTO boards (org_id, id, uid, folder_id, title, head_version, etag)
				SELECT org_id, gen_random_uuid(), 'b-' || g, id, 'b ' || g, 1, 1 FROM folders, generate_series(1, 500) g`)
			storetest.Exec(t, db.SuperURL, `INSERT INTO alert_rules (org_id, id, uid, folder_id, owner_sa_id, title, kind, head_version, etag, shard)
				SELECT org_id, gen_random_uuid(), 'r-' || g, id, gen_random_uuid(), 'r', 'threshold', 1, 1, 0 FROM folders, generate_series(1, 50) g`)
			state := func() string {
				return storetest.QueryString(t, db.SuperURL, `SELECT (SELECT string_agg((to_jsonb(f) - 'parent_id' - 'deleted_at')::text, ',' ORDER BY id) FROM folders f)
					|| (SELECT md5(string_agg(b::text, ',' ORDER BY id)) FROM boards b) || (SELECT md5(string_agg(r::text, ',' ORDER BY id)) FROM alert_rules r)
					|| (SELECT string_agg(relname || relfilenode, ',' ORDER BY relname) FROM pg_class WHERE relkind = 'r' AND relname IN ('folders', 'boards', 'alert_rules'))`)
			}
			before := state()
			if _, err := store.Migrate(ctx, db.OwnerURL, store.MigrateOptions{FS: storetest.AheadFS(t, 46), Seed: seed}.BindDefaultsForTest()); err != nil {
				t.Fatalf("migrate to 46: %v", err)
			}
			if after := state(); after != before {
				t.Errorf("rows or files changed:\n%s\n%s", before, after)
			}
			if got := storetest.QueryString(t, db.SuperURL, "SELECT count(*) || ' ' || count(parent_id) || ' ' || count(deleted_at) FROM folders WHERE uid = 'root'"); got != "2 0 0" {
				t.Errorf("roots, their parents and deletes %q, want 2 0 0", got)
			}
			org := uuid.MustParse(storetest.QueryString(t, db.SuperURL, "SELECT bootstrap_org_id::text FROM install_state"))
			const insert = `INSERT INTO folders (org_id, id, uid, title, path, parent_id) SELECT $1, $2, 'f', $3, '/f/', `
			own := func(where string) string { return "(SELECT id FROM folders WHERE " + where + ")" }
			id := uuid.New()
			for _, x := range []struct{ name, parent, title, code string }{
				{"in the root", own("uid = 'root'"), "Kafka", ""},
				{"in another organisation's folder", "$4::uuid", "Kafka", "23503"},
				{"in itself", "$2", "Kafka", "23514"},
				{"no title", own("uid = 'root'"), "", "23514"},
				{"101 characters", own("uid = 'root'"), strings.Repeat("é", 101), "23514"},
			} {
				args := []any{org, id, x.title}
				if strings.Contains(x.parent, "$4") {
					args = append(args, storetest.QueryString(t, db.SuperURL, "SELECT id::text FROM folders WHERE org_id <> $1", org))
				}
				sql := insert + x.parent
				if x.code == "23503" {
					// The key is checked at the end of the statement, as the superuser too.
					if got := storetest.ExecCode(t, db.SuperURL, sql, args...); got != x.code {
						t.Errorf("%s: SQLSTATE %q, want %q", x.name, got, x.code)
					}
					continue
				}
				if got := storetest.OrgExecCode(t, db.AppURL, org, sql, args...); got != x.code {
					t.Errorf("%s: SQLSTATE %q, want %q", x.name, got, x.code)
				}
			}
			storetest.Exec(t, db.SuperURL, insert+own("uid = 'root' AND org_id = $1"), org, id, "Kafka")
			const twin = `INSERT INTO folders (org_id, id, uid, title, path, parent_id) SELECT org_id, gen_random_uuid(), 'g', 'kafka', '/g/', parent_id FROM folders WHERE uid = 'f'`
			if got := storetest.ExecCode(t, db.SuperURL, twin); got != "23505" {
				t.Errorf("a sibling of the same title: SQLSTATE %q, want 23505", got)
			}
			storetest.Exec(t, db.SuperURL, "UPDATE folders SET deleted_at = now() WHERE uid = 'f'")
			if got := storetest.ExecCode(t, db.SuperURL, twin); got != "" {
				t.Errorf("the title of a deleted folder: SQLSTATE %q", got)
			}
		})
	}
}
