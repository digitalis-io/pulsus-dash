//go:build itest

package main

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// kekRig is a migrated database with secrets of several organisations and throwaway KEK files.
type kekRig struct {
	db  *storetest.TestDB
	env []string
	dir string
}

type testKEK struct{ path, id string }

func newKEKRig(t *testing.T, c storetest.Cluster) *kekRig {
	t.Helper()
	db, _, env := migratedDB(t, c, "")
	return &kekRig{db: db, env: append(env, "PG_MAINT="+db.MaintURL), dir: t.TempDir()}
}

func (r *kekRig) kek(t *testing.T, name string) (testKEK, *secrets.Keyring) {
	t.Helper()
	p, k := kekFile(t, r.dir, name)
	ring, err := secrets.NewKeyring(k, nil)
	if err != nil || ring == nil {
		t.Fatalf("NewKeyring: %v", err)
	}
	return testKEK{p, ring.CurrentID()}, ring
}

// config writes a configuration with the maintenance DSN; primary empty means no kek block.
func (r *kekRig) config(t *testing.T, primary testKEK, extra ...testKEK) string {
	t.Helper()
	y := "postgres:\n  app_url_ref: env:PG_APP\n  maint_url_ref: env:PG_MAINT\n"
	if primary.path != "" {
		y += "kek:\n  provider: file\n  key_ref: file:" + primary.path + "\n"
		if len(extra) > 0 {
			var refs []string
			for _, e := range extra {
				refs = append(refs, `"file:`+e.path+`"`)
			}
			y += "  extra_key_refs: [" + strings.Join(refs, ", ") + "]\n"
		}
	}
	return writeConfig(t, y)
}

// write stores one secret in a new organisation, wrapped by ring's primary.
func (r *kekRig) write(t *testing.T, ring *secrets.Keyring) {
	t.Helper()
	db, err := store.Open(itestCtx(t), r.db.AppURL, 2)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	org, _ := core.NewOrgID()
	storetest.Exec(t, r.db.SuperURL, "INSERT INTO orgs (id, slug, name) VALUES ($1, $2, $2)", uuid.UUID(org), "o-"+org.String()[24:])
	var in secrets.Input
	if err := json.Unmarshal([]byte(`{"value":"a-throwaway-test-value"}`), &in); err != nil {
		t.Fatal(err)
	}
	id, _ := core.NewID()
	s := secrets.New(db, ring, nil)
	if err := db.Tx(itestCtx(t), org, func(ctx context.Context, tx *store.OrgTx) error {
		_, err := s.ApplyAll(ctx, tx, core.LocalActor(), secrets.OwnerRow{Table: "contact_points", ID: id}, map[string]secrets.Input{"hook.url": in})
		return err
	}); err != nil {
		t.Fatal(err)
	}
}

// serverKey makes the group key of a new organisation, wrapped by ring's primary.
func (r *kekRig) serverKey(t *testing.T, ring *secrets.Keyring) core.OrgID {
	t.Helper()
	db, err := store.Open(itestCtx(t), r.db.AppURL, 2)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	org, _ := core.NewOrgID()
	storetest.Exec(t, r.db.SuperURL, "INSERT INTO orgs (id, slug, name) VALUES ($1, $2, $2)", uuid.UUID(org), "o-"+org.String()[24:])
	if err := db.Tx(itestCtx(t), org, func(ctx context.Context, tx *store.OrgTx) error {
		_, err := notify.GroupID(ctx, secrets.New(db, ring, nil), tx, "a-group")
		return err
	}); err != nil {
		t.Fatal(err)
	}
	return org
}

func (r *kekRig) secrets(t *testing.T, sub, cfg string, flags ...string) result {
	t.Helper()
	return runCLI(t, itestCtx(t), r.env, append([]string{"secrets", sub, "--config", cfg}, flags...)...)
}

func wantResult(t *testing.T, what string, r result, code int, stdout, stderr string) {
	t.Helper()
	if r.code != code || !strings.Contains(r.stdout, stdout) || !strings.Contains(r.stderr, stderr) {
		t.Errorf("%s: exit %d stdout %q stderr %q, want %d with %q and %q", what, r.code, r.stdout, r.stderr, code, stdout, stderr)
	}
}

// TestSecretsRewrapCmd (#603, itest:secret-kek-rotation): output, exit codes and roles.
func TestSecretsRewrapCmd(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			r := newKEKRig(t, c)
			a, ra := r.kek(t, "a")
			b, _ := r.kek(t, "b")
			other, _ := r.kek(t, "c")
			for range 3 {
				r.write(t, ra)
			}
			wantResult(t, "without A", r.secrets(t, "rewrap", r.config(t, other)), 1, "rewrapped 0 data keys; 3 remain\n",
				"3 data keys are wrapped by "+a.id+", which is not configured")

			cfg := r.config(t, b, a)
			wrong := *r
			otherDB, _, _ := migratedDB(t, c, "")
			copied := storetest.CopyDB(t, c, r.db)
			for name, tc := range map[string]struct{ env, want string }{
				"app role as maint":   {"PG_MAINT=" + r.db.AppURL, "config: postgres.maint_url_ref must connect as pulsus_maint"},
				"owner role as maint": {"PG_MAINT=" + r.db.OwnerURL, "config: postgres.maint_url_ref must connect as pulsus_maint"},
				"maint role as app":   {"PG_APP=" + r.db.MaintURL, "config: postgres.app_url_ref must connect as pulsus_app"},
				"another database":    {"PG_MAINT=" + otherDB.MaintURL, "must name the same database"},
				"a copy":              {"PG_MAINT=" + copied.MaintURL, "must name the same database"},
				"no maint":            {"PG_MAINT=not a url", "config: postgres.maint_url_ref: invalid connection string"},
			} {
				wrong.env = nil
				key, _, _ := strings.Cut(tc.env, "=")
				for _, e := range r.env {
					if !strings.HasPrefix(e, key+"=") {
						wrong.env = append(wrong.env, e)
					}
				}
				wrong.env = append(wrong.env, tc.env)
				wantResult(t, name, wrong.secrets(t, "rewrap", cfg), 2, "", tc.want)
			}
			wantResult(t, "no KEK", r.secrets(t, "rewrap", r.config(t, testKEK{})), 2, "", "config: kek.key_ref: is required for secrets rewrap")
			if n := storetest.QueryInt(t, r.db.SuperURL, "SELECT count(*) FROM data_keys WHERE kek_ref = $1", a.id); n != 3 {
				t.Fatalf("%d keys under A after refused runs, want 3", n)
			}

			wantResult(t, "rewrap", r.secrets(t, "rewrap", cfg), 0, "rewrapped 3 data keys; 0 remain\n", "")
			wantResult(t, "rerun", r.secrets(t, "rewrap", cfg), 0, "rewrapped 0 data keys; 0 remain\n", "")
			if n := storetest.QueryInt(t, r.db.SuperURL, "SELECT count(*) FROM data_keys WHERE kek_ref = $1", b.id); n != 3 {
				t.Errorf("%d keys under B, want 3", n)
			}
		})
	}
}

// TestSecretsCheckCmd (#603, itest:secret-kek-rotation): the census and the two counts.
func TestSecretsCheckCmd(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			r := newKEKRig(t, c)
			a, ra := r.kek(t, "a")
			b, rb := r.kek(t, "b")
			r.write(t, ra)
			r.write(t, ra)
			r.write(t, rb)
			cfg := r.config(t, b, a)
			for _, cc := range []string{cfg, r.config(t, testKEK{})} { // a KEK is not needed
				res := r.secrets(t, "check", cc)
				wantResult(t, "census", res, 0, fmt.Sprintf("%s 2\n", a.id), "")
				wantResult(t, "census", res, 0, fmt.Sprintf("%s 1\n", b.id), "")
			}
			wantResult(t, "A in use", r.secrets(t, "check", cfg, "--retired-kek", a.id, "--grace", "1s"), 1, "",
				"2 data keys are still wrapped by "+a.id+" (check 1/2)")
			wantResult(t, "the primary", r.secrets(t, "check", cfg, "--retired-kek", b.id, "--grace", "1s"), 2, "", "is the primary KEK (kek.key_ref)")
			for _, g := range []string{"0s", "999ms", "61m"} {
				wantResult(t, "grace "+g, r.secrets(t, "check", cfg, "--retired-kek", a.id, "--grace", g), 2, "", "--grace must be from 1s to 1h")
			}
			wantResult(t, "a malformed id", r.secrets(t, "check", cfg, "--retired-kek", "a", "--grace", "1s"), 2, "", "--retired-kek must be")
			if res := r.secrets(t, "rewrap", cfg); res.code != 0 {
				t.Fatalf("rewrap: exit %d stderr %q", res.code, res.stderr)
			}
			res := r.secrets(t, "check", cfg, "--retired-kek", a.id, "--grace", "1s")
			wantResult(t, "after the rewrap", res, 0, a.id+" may be removed from kek.extra_key_refs\n", "")
			wantResult(t, "an unknown id", r.secrets(t, "check", cfg, "--retired-kek", "file#0123456789abcdef", "--grace", "1s"), 2, "",
				"file#0123456789abcdef is not in kek.extra_key_refs")
			wantResult(t, "no KEK", r.secrets(t, "check", r.config(t, testKEK{}), "--retired-kek", a.id), 2, "", "config: kek.key_ref: is required for secrets check --retired-kek")
			end := storetest.InTx(t, r.db.AppURL, "SELECT 1")
			wantResult(t, "an open transaction", r.secrets(t, "check", cfg, "--retired-kek", a.id, "--grace", "3s"), 1, "",
				"1 open transactions began before the first count, the oldest (pulsus_app)")
			wantResult(t, "one older than the grace period", r.secrets(t, "check", cfg, "--retired-kek", a.id, "--grace", "1s"), 1, "",
				"1 open transactions are older than the grace period, the oldest (pulsus_app)")
			end()
			// The live database has a key under A again; the counts of any other one say nothing.
			r.write(t, ra)
			otherDB, _, _ := migratedDB(t, c, "")
			for what, dsn := range map[string]string{"another database": otherDB.MaintURL, "a copy": storetest.CopyDB(t, c, r.db).MaintURL} {
				w := *r
				w.env = append(append([]string{}, r.env[:len(r.env)-1]...), "PG_MAINT="+dsn)
				res := w.secrets(t, "check", cfg, "--retired-kek", a.id, "--grace", "1s")
				wantResult(t, what, res, 2, "", "must name the same database")
				if strings.Contains(res.stdout, "may be removed") {
					t.Errorf("%s: stdout %q clears the KEK", what, res.stdout)
				}
			}
			noApp := writeConfig(t, "postgres:\n  maint_url_ref: env:PG_MAINT\n")
			wantResult(t, "the census needs no app URL", r.secrets(t, "check", noApp), 0, a.id+" 1\n", "")
			wantResult(t, "no app URL", r.secrets(t, "check", noApp, "--retired-kek", a.id), 2, "", "config: postgres.app_url_ref is required for secrets check --retired-kek")
			bad := *r
			bad.env = append(append([]string{}, r.env[:len(r.env)-1]...), "PG_MAINT="+r.db.AppURL)
			wantResult(t, "the app role", bad.secrets(t, "check", cfg), 2, "", "config: postgres.maint_url_ref must connect as pulsus_maint")
		})
	}
}

// TestSecretsRecoverCmd (#603): the lost KEK is named explicitly and must not be configured.
func TestSecretsRecoverCmd(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			r := newKEKRig(t, c)
			a, ra := r.kek(t, "a")
			b, _ := r.kek(t, "b")
			r.write(t, ra)
			r.write(t, ra)
			wantResult(t, "no id", r.secrets(t, "recover", r.config(t, b)), 2, "", "--lost-kek must be")
			wantResult(t, "still configured", r.secrets(t, "recover", r.config(t, b, a), "--lost-kek", a.id), 2, "", a.id+" is configured")
			wantResult(t, "an unknown id", r.secrets(t, "recover", r.config(t, b), "--lost-kek", "file#0123456789abcdef"), 2, "",
				"no data key is wrapped by file#0123456789abcdef")
			org := r.serverKey(t, ra)
			res := r.secrets(t, "recover", r.config(t, b), "--lost-kek", a.id)
			wantResult(t, "recover", res, 0, "retired 3 data keys\n", "organisation "+org.String()+": notify.group-key")
			wantResult(t, "recover", res, 0, "", "every notification of the organisation fails until")
			wantResult(t, "replace", r.secrets(t, "recover", r.config(t, b), "--lost-kek", a.id, "--replace-server-keys"), 0,
				"retired 0 data keys\ndeleted 1 server-made keys; the server makes new ones on first use\n", "")
			wantResult(t, "rerun", r.secrets(t, "recover", r.config(t, b), "--lost-kek", a.id), 0, "retired 0 data keys\n", "")

			// A damaged data key is named by its id.
			r.write(t, ra)
			id := storetest.QueryString(t, r.db.SuperURL, "UPDATE data_keys SET wrapped_dek = decode(repeat('11', 60), 'hex') WHERE retired_at IS NULL RETURNING id::text")
			cfg := r.config(t, b, a)
			wantResult(t, "rewrap", r.secrets(t, "rewrap", cfg), 1, "", "data key "+id+" of organisation ")
			for _, flags := range [][]string{{"--data-key", id, "--lost-kek", a.id}, {"--data-key", "x"}} {
				wantResult(t, "bad flags", r.secrets(t, "recover", cfg, flags...), 2, "", "")
			}
			wantResult(t, "an unknown data key", r.secrets(t, "recover", cfg, "--data-key", uuid.NewString()), 2, "", "no data key has the id")
			wantResult(t, "the damaged key", r.secrets(t, "recover", cfg, "--data-key", id), 0, "retired 1 data keys\n", "")
			res = r.secrets(t, "check", cfg, "--retired-kek", a.id, "--grace", "1s")
			wantResult(t, "phase 4 after the rewrap", res, 0, a.id+" may be removed from kek.extra_key_refs\n", "1 damaged data keys")
		})
	}
}

// TestSecretsRefuseStandby (#603): a standby may lack committed data keys, so no command works on
// one, whichever of the two connections reaches it.
func TestSecretsRefuseStandby(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			r := newKEKRig(t, c)
			a, ra := r.kek(t, "a")
			b, _ := r.kek(t, "b")
			r.write(t, ra)
			cfg := r.config(t, b, a)
			for _, key := range []string{"postgres.maint_url_ref", "postgres.app_url_ref"} {
				for _, args := range [][]string{{"rewrap"}, {"check", "--retired-kek", a.id, "--grace", "1s"}, {"recover", "--lost-kek", a.id}} {
					var out, errb lockedBuffer
					code := run(itestCtx(t), runEnv{Args: append([]string{"secrets", args[0], "--config", cfg}, args[1:]...), Environ: r.env, Stdout: &out, Stderr: &errb,
						SecretsPool: func(k string, db *store.Db) { db.SetInRecoveryForTest(k == key) }})
					wantResult(t, args[0]+" with "+key+" on a standby", result{code, out.String(), errb.String()}, 2, "", "config: "+key+" names a standby")
					if out.String() != "" {
						t.Errorf("%s: stdout %q, want none", args[0], out.String())
					}
				}
			}
			if n := storetest.QueryInt(t, r.db.SuperURL, "SELECT count(*) FROM data_keys WHERE kek_ref = $1 AND retired_at IS NULL", a.id); n != 1 {
				t.Errorf("%d untouched keys, want 1", n)
			}
		})
	}
}

// TestSecretsWrongLabelCmd (#603): a data key whose kek_ref names the wrong KEK.
func TestSecretsWrongLabelCmd(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			r := newKEKRig(t, c)
			a, _ := r.kek(t, "a")
			b, rb := r.kek(t, "b")
			lost, _ := r.kek(t, "lost")
			r.write(t, rb)
			id := storetest.QueryString(t, r.db.SuperURL, "UPDATE data_keys SET kek_ref = $1 RETURNING id::text", lost.id)
			cfg := r.config(t, b, a)
			wantResult(t, "recover --lost-kek", r.secrets(t, "recover", cfg, "--lost-kek", lost.id, "--replace-server-keys"), 1, "retired 0 data keys\n",
				"data key "+id+" of organisation ")
			wantResult(t, "recover --lost-kek", r.secrets(t, "recover", cfg, "--lost-kek", lost.id), 1, "", "is labelled "+lost.id+" but "+b.id+" opens it")
			wantResult(t, "recover --data-key", r.secrets(t, "recover", cfg, "--data-key", id), 2, "", "data key "+id+" opens with "+b.id)
			wantResult(t, "rewrap", r.secrets(t, "rewrap", cfg), 0, "was labelled "+lost.id+" but "+b.id+" opens it; the label is corrected\n", "")
			wantResult(t, "rerun", r.secrets(t, "rewrap", cfg), 0, "rewrapped 0 data keys; 0 remain\n", "")
			storetest.Exec(t, r.db.SuperURL, "UPDATE data_keys SET wrapped_dek = decode(repeat('11', 60), 'hex')")
			wantResult(t, "damaged under the primary's label", r.secrets(t, "rewrap", cfg), 1, "", "data key "+id+" of organisation ")
		})
	}
}

// TestSecretsCheckBlindCmd (#603): the check says what to do when it cannot see the transactions.
func TestSecretsCheckBlindCmd(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			r := newKEKRig(t, c)
			a, _ := r.kek(t, "a")
			b, _ := r.kek(t, "b")
			storetest.Exec(t, r.db.SuperURL, "ALTER DATABASE "+r.db.Name+" SET track_activities = off")
			res := r.secrets(t, "check", r.config(t, b, a), "--retired-kek", a.id, "--grace", "1s")
			wantResult(t, "track_activities off", res, 2, "", "track_activities is off")
		})
	}
}
