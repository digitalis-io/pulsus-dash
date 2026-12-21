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
			for name, tc := range map[string]struct{ env, want string }{
				"app role as maint":   {"PG_MAINT=" + r.db.AppURL, "config: postgres.maint_url_ref must connect as pulsus_maint"},
				"owner role as maint": {"PG_MAINT=" + r.db.OwnerURL, "config: postgres.maint_url_ref must connect as pulsus_maint"},
				"maint role as app":   {"PG_APP=" + r.db.MaintURL, "config: postgres.app_url_ref must connect as pulsus_app"},
				"another database":    {"PG_MAINT=" + otherDB.MaintURL, "must name the same database"},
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
				"2 data keys still wrapped by "+a.id+" (check 1/2)")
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
			if strings.Contains(res.stderr, "is not in kek.extra_key_refs") {
				t.Errorf("a configured extra was called unknown: %q", res.stderr)
			}
			wantResult(t, "an unknown id", r.secrets(t, "check", cfg, "--retired-kek", "file#0123456789abcdef", "--grace", "1s"), 0, "",
				"file#0123456789abcdef is not in kek.extra_key_refs")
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
			wantResult(t, "recover", r.secrets(t, "recover", r.config(t, b), "--lost-kek", a.id), 0, "retired 2 data keys\n", "")
			wantResult(t, "rerun", r.secrets(t, "recover", r.config(t, b), "--lost-kek", a.id), 0, "retired 0 data keys\n", "")
		})
	}
}
