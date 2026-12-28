//go:build itest

package main

import (
	"context"
	"fmt"
	"io/fs"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
	"github.com/digitalis-io/pulsus-dash/server/migrations"
)

// migrationNames are the embedded migrations' files above version after, in order, and the newest one's
// version. The tests take both from the files, so that a new migration doesn't change them; the number itself is
// pinned in internal/store (TestMigrationFiles).
func migrationNames(t *testing.T, after int64) (names []string, latest int64) {
	t.Helper()
	files, err := fs.Glob(migrations.FS, "*.sql")
	if err != nil || len(files) == 0 {
		t.Fatalf("the embedded migrations: %v, %v", files, err)
	}
	for _, f := range files {
		v, err := strconv.ParseInt(strings.SplitN(f, "_", 2)[0], 10, 64)
		if err != nil {
			t.Fatalf("migration %s: %v", f, err)
		}
		latest = max(latest, v)
		if v > after {
			names = append(names, f)
		}
	}
	return names, latest
}

func latestSchema(t *testing.T) int64 {
	t.Helper()
	_, latest := migrationNames(t, 0)
	return latest
}

// appliedLines is what migrate prints when it brings a schema from version after to the latest.
func appliedLines(t *testing.T, after int64) []string {
	t.Helper()
	names, latest := migrationNames(t, after)
	lines := make([]string, 0, len(names)+1)
	for _, n := range names {
		lines = append(lines, "applied "+n)
	}
	return append(lines, fmt.Sprintf("schema at version %d", latest))
}

// upToDate is what migrate prints when the schema is this binary's.
func upToDate(t *testing.T) string {
	t.Helper()
	return fmt.Sprintf("schema at version %d; nothing to apply", latestSchema(t))
}

// aheadText is migrate's refusal of a schema two versions ahead.
func aheadText(t *testing.T) string {
	t.Helper()
	latest := latestSchema(t)
	return fmt.Sprintf("pulsus-dash: database schema version %d is ahead of this binary (latest %d); refusing to migrate outside the N+1 window\n", latest+2, latest)
}

func itestCtx(t *testing.T) context.Context {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	t.Cleanup(cancel)
	return ctx
}

// dbConfig writes a config whose Postgres refs point at env variables holding db's URLs, plus
// extra YAML. It returns the config path and the environment, which turns alerting delivery off
// (#617: delivery needs a KEK); a test that delivers appends deliveryOn.
func dbConfig(t *testing.T, db *storetest.TestDB, extra string) (string, []string) {
	t.Helper()
	yml := "postgres:\n  owner_url_ref: env:PG_OWNER\n  app_url_ref: env:PG_APP\n" + extra
	return writeConfig(t, yml), []string{"PG_OWNER=" + db.OwnerURL, "PG_APP=" + db.AppURL, deliveryOff, adminOff}
}

const seedYAML = "datasource:\n  url: http://localhost:9\n"

// migrateCLI migrates, and seeds an installation without sign-in, unlike a real one: most tests ask without a session. The
// setting isn't in dbConfig, since a previous release would refuse it.
func migrateCLI(t *testing.T, cfg string, env []string, flags ...string) result {
	t.Helper()
	return runCLI(t, itestCtx(t), append([]string{"PULSUS_DASH_BOOTSTRAP_SIGN_IN=false"}, env...), append([]string{"migrate", "--config", cfg}, flags...)...)
}

func wantLines(t *testing.T, what, out string, lines ...string) {
	t.Helper()
	for _, l := range lines {
		if !strings.Contains(out, l+"\n") {
			t.Errorf("%s output %q lacks line %q", what, out, l)
		}
	}
}

func staticSeed() (core.BootstrapSeed, error) {
	return core.BootstrapSeed{OrgSlug: "default", OrgName: "Default organisation",
		Binding: core.BindingSeed{Slug: "default", DatasourceURL: "http://localhost:9"}}, nil
}

func versionOf(t *testing.T, db *storetest.TestDB) int64 {
	t.Helper()
	return storetest.QueryInt(t, db.SuperURL, "SELECT max(version_id) FROM goose_db_version WHERE is_applied")
}

func TestMigrateFromEmpty(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := storetest.NewDB(t, c)
			cfg, env := dbConfig(t, db, seedYAML)
			r := migrateCLI(t, cfg, env)
			if r.code != 0 {
				t.Fatalf("exit %d stderr %q", r.code, r.stderr)
			}
			wantLines(t, "migrate", r.stdout, appliedLines(t, 0)...)
			wantLines(t, "migrate", r.stdout, "applied 00001_tenancy.sql", `seeded organisation "default" with tenant binding "default"`)
			if n := storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM orgs WHERE slug = 'default'"); n != 1 {
				t.Errorf("%d default orgs, want 1", n)
			}
			if n := storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM orgs"); n != 1 {
				t.Errorf("%d orgs, want 1", n)
			}
			if n := storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM tenant_bindings WHERE slug = 'default'"); n != 1 {
				t.Errorf("%d default bindings, want 1", n)
			}
		})
	}
}

func TestMigrateIdempotent(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := storetest.NewDB(t, c)
			cfg, env := dbConfig(t, db, seedYAML)
			if r := migrateCLI(t, cfg, env); r.code != 0 {
				t.Fatalf("first: exit %d stderr %q", r.code, r.stderr)
			}
			r := migrateCLI(t, cfg, env)
			if r.code != 0 {
				t.Fatalf("second: exit %d stderr %q", r.code, r.stderr)
			}
			wantLines(t, "second migrate", r.stdout, upToDate(t), "organisation already seeded")
			if n := storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM orgs"); n != 1 {
				t.Errorf("%d orgs, want 1", n)
			}
		})
	}
}

// TestMigratePrintsOrganisation (#763 §5.3): every migrate prints the bootstrap organisation's id
// (egress.exceptions names it); a dry run does not.
func TestMigratePrintsOrganisation(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := storetest.NewDB(t, c)
			cfg, env := dbConfig(t, db, seedYAML)
			for _, run := range []string{"first", "second"} {
				r := migrateCLI(t, cfg, env)
				if r.code != 0 {
					t.Fatalf("%s: exit %d stderr %q", run, r.code, r.stderr)
				}
				wantLines(t, run+" migrate", r.stdout, "organisation id "+storetest.QueryString(t, db.SuperURL, "SELECT bootstrap_org_id::text FROM install_state"))
			}
			if r := migrateCLI(t, cfg, env, "--dry-run"); r.code != 0 || strings.Contains(r.stdout, "organisation id") {
				t.Errorf("dry run: exit %d output %q, want no id line", r.code, r.stdout)
			}
		})
	}
}

func TestMigrateDryRun(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := storetest.NewDB(t, c)
			cfg, env := dbConfig(t, db, seedYAML)
			r := migrateCLI(t, cfg, env, "--dry-run")
			if r.code != 0 {
				t.Fatalf("exit %d stderr %q", r.code, r.stderr)
			}
			wantLines(t, "dry run", r.stdout, "pending 00001_tenancy.sql",
				`would seed organisation "default" with tenant binding "default"`)
			if !strings.HasSuffix(r.stdout, "dry run: nothing changed\n") {
				t.Errorf("last line of %q is not the dry-run line", r.stdout)
			}
			if v := storetest.QueryString(t, db.SuperURL, "SELECT to_regclass('public.goose_db_version')::text"); v != "" {
				t.Errorf("goose_db_version exists after a dry run")
			}
		})
	}
}

func TestMigrateRefusesAhead(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := storetest.NewDB(t, c)
			if _, err := store.Migrate(itestCtx(t), db.OwnerURL, store.MigrateOptions{FS: storetest.AheadFS(t, latestSchema(t)+2), Seed: staticSeed}.BindDefaultsForTest()); err != nil {
				t.Fatalf("migrate to two ahead: %v", err)
			}
			cfg, env := dbConfig(t, db, seedYAML)
			r := migrateCLI(t, cfg, env)
			if want := aheadText(t); r.code != 1 || r.stderr != want {
				t.Errorf("exit %d stderr %q, want 1 %q", r.code, r.stderr, want)
			}
			if v, want := versionOf(t, db), latestSchema(t)+2; v != want {
				t.Errorf("version %d, want %d", v, want)
			}
		})
	}
}

func TestNPlusOneAccepted(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := storetest.NewDB(t, c)
			if _, err := store.Migrate(itestCtx(t), db.OwnerURL, store.MigrateOptions{FS: storetest.AheadFS(t, latestSchema(t)+1), Seed: staticSeed}.BindDefaultsForTest()); err != nil {
				t.Fatalf("migrate to one ahead: %v", err)
			}
			cfg, env := dbConfig(t, db, seedYAML)
			r := migrateCLI(t, cfg, env)
			if r.code != 0 {
				t.Fatalf("exit %d stderr %q", r.code, r.stderr)
			}
			wantLines(t, "migrate", r.stdout, fmt.Sprintf("schema at version %d (one ahead of this binary); nothing to apply", latestSchema(t)+1))
			s := startServe(t, cfg, env)
			s.waitReady(t)
			s.stop(t)
		})
	}
}

func TestConcurrentMigrate(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := storetest.NewDB(t, c)
			cfg, env := dbConfig(t, db, seedYAML)
			results := make(chan result, 2)
			for range 2 {
				go func() { results <- migrateCLI(t, cfg, env) }()
			}
			for range 2 {
				if r := <-results; r.code != 0 {
					t.Errorf("exit %d stderr %q", r.code, r.stderr)
				}
			}
			if v, want := versionOf(t, db), latestSchema(t); v != want {
				t.Errorf("version %d, want %d", v, want)
			}
			for _, table := range []string{"orgs", "install_state"} {
				if n := storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM "+table); n != 1 {
					t.Errorf("%d rows in %s, want 1", n, table)
				}
			}
		})
	}
}

func TestMigrateSchemaAdvancedWhileWaiting(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := storetest.NewDB(t, c)
			locked := make(chan struct{})
			release := make(chan struct{})
			bDone := make(chan error, 1)
			go func() {
				_, err := store.Migrate(itestCtx(t), db.OwnerURL, store.MigrateOptions{
					FS: storetest.AheadFS(t, latestSchema(t)+2), Seed: staticSeed,
					AfterLock: func() { close(locked); <-release },
				})
				bDone <- err
			}()
			select {
			case <-locked:
			case err := <-bDone:
				t.Fatalf("B finished before taking the lock: %v", err)
			case <-time.After(time.Minute):
				t.Fatal("B never took the lock")
			}

			cfg, env := dbConfig(t, db, seedYAML)
			var out, errb lockedBuffer
			aDone := make(chan int, 1)
			go func() {
				aDone <- run(itestCtx(t), runEnv{Args: []string{"migrate", "--config", cfg}, Environ: env, Stdout: &out, Stderr: &errb})
			}()
			deadline := time.Now().Add(time.Minute)
			for !strings.Contains(out.String(), "waiting for migration lock") {
				if time.Now().After(deadline) {
					close(release)
					t.Fatalf("A never waited for the lock; stdout %q stderr %q", out.String(), errb.String())
				}
				time.Sleep(20 * time.Millisecond)
			}
			close(release)
			if err := <-bDone; err != nil {
				t.Fatalf("B: %v", err)
			}
			if code, want := <-aDone, aheadText(t); code != 1 || errb.String() != want {
				t.Errorf("A: exit %d stderr %q, want 1 %q", code, errb.String(), want)
			}
			if strings.Contains(out.String(), "applied") || strings.Contains(out.String(), "seeded") {
				t.Errorf("A applied or seeded: %q", out.String())
			}
			if v, want := versionOf(t, db), latestSchema(t)+2; v != want {
				t.Errorf("version %d, want %d", v, want)
			}
			if n := storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM orgs"); n != 1 {
				t.Errorf("%d orgs, want 1", n)
			}
		})
	}
}

func TestSeedValuesCheckedWhenUnseeded(t *testing.T) {
	const refusal = "config: datasource.credentials_ref: an inline secret cannot be stored in the tenant binding; use env:NAME or file:PATH"
	cases := []struct{ name, extra, want string }{
		{"no url", "", "config: datasource.url is required to seed the first organisation"},
		{"scope", seedYAML + "  scope_org_id: \"a b\"\n", "config: datasource.scope_org_id: must match ^[A-Za-z0-9_.-]{1,150}$"},
		{"inline", "allow_inline_secrets: true\n" + seedYAML + "  credentials_ref: u:p\n", refusal},
	}
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := storetest.NewDB(t, c)
			for _, tc := range cases {
				cfg, env := dbConfig(t, db, tc.extra)
				for _, flags := range [][]string{nil, {"--dry-run"}} {
					r := migrateCLI(t, cfg, env, flags...)
					want := "pulsus-dash: " + tc.want + "\n"
					if r.code != 2 || r.stderr != want {
						t.Errorf("%s %v: exit %d stderr %q, want 2 %q", tc.name, flags, r.code, r.stderr, want)
					}
				}
			}
			for _, rel := range []string{"goose_db_version", "orgs"} {
				if v := storetest.QueryString(t, db.SuperURL, "SELECT to_regclass('public."+rel+"')::text"); v != "" {
					t.Errorf("%s exists after refused seeds", rel)
				}
			}
		})
	}
}

const bindingRow = "SELECT row_to_json(b)::text FROM tenant_bindings b"

func TestSeedValuesIgnoredWhenSeeded(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := storetest.NewDB(t, c)
			cfg, env := dbConfig(t, db, seedYAML)
			if r := migrateCLI(t, cfg, env); r.code != 0 {
				t.Fatalf("seed: exit %d stderr %q", r.code, r.stderr)
			}
			before := storetest.QueryString(t, db.SuperURL, bindingRow)
			bad := "datasource:\n  url: ftp://x\n  scope_org_id: \"a b\"\n  credentials_ref: %s\nbootstrap:\n  org_slug: Bad\n"
			ownerOnly := writeConfig(t, "postgres:\n  owner_url_ref: env:PG_OWNER\n")
			for _, extra := range []string{
				strings.Replace(bad, "%s", "env:1X", 1),
				strings.Replace(bad, "%s", "u:p", 1),
				"", // a config with only owner_url_ref
			} {
				cfg, env := dbConfig(t, db, extra)
				if extra == "" {
					cfg = ownerOnly
				}
				r := migrateCLI(t, cfg, env)
				if r.code != 0 {
					t.Errorf("plain: exit %d stderr %q", r.code, r.stderr)
				}
				wantLines(t, "plain", r.stdout, upToDate(t), "organisation already seeded")
				r = migrateCLI(t, cfg, env, "--dry-run")
				if r.code != 0 || !strings.Contains(r.stdout, "dry run: nothing changed\n") || strings.Contains(r.stdout, "would seed") {
					t.Errorf("dry run: exit %d stdout %q stderr %q", r.code, r.stdout, r.stderr)
				}
			}
			if after := storetest.QueryString(t, db.SuperURL, bindingRow); after != before {
				t.Errorf("binding changed:\n%s\n%s", before, after)
			}
		})
	}
}

func TestCredentialsRefInBinding(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := storetest.NewDB(t, c)
			cfg, env := dbConfig(t, db, seedYAML+"  credentials_ref: env:PDB_CREDS\n")
			env = append(env, "PDB_CREDS=u:s3cr3t-val")
			var outputs []string
			r := migrateCLI(t, cfg, env)
			if r.code != 0 {
				t.Fatalf("migrate: exit %d stderr %q", r.code, r.stderr)
			}
			outputs = append(outputs, r.stdout, r.stderr)
			if v := storetest.QueryString(t, db.SuperURL, "SELECT credentials_ref FROM tenant_bindings"); v != "env:PDB_CREDS" {
				t.Errorf("credentials_ref = %q, want env:PDB_CREDS", v)
			}

			s := startServe(t, cfg, env)
			s.waitReady(t)
			s.stop(t)
			outputs = append(outputs, s.stdout.String(), s.stderr.String())

			d, err := store.Open(itestCtx(t), db.AppURL, 2)
			if err != nil {
				t.Fatal(err)
			}
			st, err := d.InstallState(itestCtx(t))
			if err != nil {
				t.Fatal(err)
			}
			var bindings []core.TenantBinding
			err = d.Tx(itestCtx(t), st.BootstrapOrg, func(ctx context.Context, tx *store.OrgTx) error {
				var err error
				bindings, err = tx.TenantBindings(ctx)
				return err
			})
			d.Close()
			if err != nil || len(bindings) != 1 || bindings[0].CredentialsRef != "env:PDB_CREDS" {
				t.Errorf("TenantBindings = %+v, %v; want one with CredentialsRef env:PDB_CREDS", bindings, err)
			}

			cfg2, env2 := dbConfig(t, db, "datasource:\n  url: http://localhost:9999\n  credentials_ref: file:/run/other\n")
			r = migrateCLI(t, cfg2, append(env2, "PDB_CREDS=u:s3cr3t-val"))
			if r.code != 0 {
				t.Fatalf("second migrate: exit %d stderr %q", r.code, r.stderr)
			}
			outputs = append(outputs, r.stdout, r.stderr)
			row := storetest.QueryString(t, db.SuperURL, "SELECT credentials_ref || ' ' || datasource_url FROM tenant_bindings")
			if row != "env:PDB_CREDS http://localhost:9" {
				t.Errorf("binding after second migrate = %q, want unchanged", row)
			}
			outputs = append(outputs, storetest.QueryString(t, db.SuperURL, "SELECT string_agg(row_to_json(b)::text, ',') FROM tenant_bindings b"))
			for _, o := range outputs {
				if strings.Contains(o, "s3cr3t") {
					t.Errorf("output or row contains the resolved credential: %q", o)
				}
			}
			if code := storetest.ExecCode(t, db.SuperURL, "UPDATE tenant_bindings SET credentials_ref = 'u:p'"); code != "23514" {
				t.Errorf("literal credentials_ref: SQLSTATE %q, want 23514", code)
			}
		})
	}
}

// TestOwnerRoutingStagedUpgrade (#703 §3.1 rollout): 35 → 36 → 37 one migration set at a time, then
// this release serves (/readyz 200) with the follow-up indexes of migration 37 valid; a schema-35
// database migrated by this release's migrate in one run gets 36 and 37.
func TestOwnerRoutingStagedUpgrade(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := storetest.NewDB(t, c)
			for _, v := range []int64{35, 36} {
				if _, err := store.Migrate(itestCtx(t), db.OwnerURL, store.MigrateOptions{FS: storetest.AheadFS(t, v), Seed: staticSeed}.BindDefaultsForTest()); err != nil {
					t.Fatalf("migrate to v%d: %v", v, err)
				}
				if got := versionOf(t, db); got != v {
					t.Fatalf("version %d, want %d", got, v)
				}
			}
			cfg, env := dbConfig(t, db, seedYAML)
			r := migrateCLI(t, cfg, env)
			if r.code != 0 {
				t.Fatalf("exit %d stderr %q", r.code, r.stderr)
			}
			wantLines(t, "migrate", r.stdout, append(appliedLines(t, 36), "applied 00037_owner_routing.sql")...)
			for _, idx := range []string{"delivery_jobs_gate_due", "delivery_jobs_lineage", "notify_digest_members_lineage"} {
				if got := storetest.QueryString(t, db.SuperURL, "SELECT coalesce((SELECT indisvalid::text FROM pg_index WHERE indexrelid = to_regclass($1)), 'absent')",
					"public."+idx); got != "true" {
					t.Errorf("index %s: %s, want valid", idx, got)
				}
			}
			s := startServe(t, cfg, env)
			s.waitReady(t)
			if code, _ := s.get(t, "/readyz"); code != 200 {
				t.Errorf("/readyz = %d, want 200", code)
			}
			s.stop(t)
			// One run from 35.
			db2 := storetest.NewDB(t, c)
			if _, err := store.Migrate(itestCtx(t), db2.OwnerURL, store.MigrateOptions{FS: storetest.AheadFS(t, 35), Seed: staticSeed}.BindDefaultsForTest()); err != nil {
				t.Fatalf("migrate to v35: %v", err)
			}
			cfg2, env2 := dbConfig(t, db2, seedYAML)
			r = migrateCLI(t, cfg2, env2)
			if r.code != 0 {
				t.Fatalf("from 35: exit %d stderr %q", r.code, r.stderr)
			}
			wantLines(t, "migrate from 35", r.stdout, append(appliedLines(t, 35), "applied 00036_incident_origin_runs.sql", "applied 00037_owner_routing.sql")...)
		})
	}
}
