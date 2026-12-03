//go:build itest

package main

import (
	"crypto/rand"
	"encoding/base64"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// kekFile writes a fresh base64 KEK into dir and returns its path and bytes.
func kekFile(t *testing.T, dir, name string) (string, []byte) {
	t.Helper()
	k := make([]byte, 32)
	if _, err := rand.Read(k); err != nil {
		t.Fatal(err)
	}
	p := filepath.Join(dir, name)
	if err := os.WriteFile(p, []byte(base64.StdEncoding.EncodeToString(k)+"\n"), 0o400); err != nil {
		t.Fatal(err)
	}
	return p, k
}

// TestServeRefusesMissingKEK (#571 acceptance 3, T19-010): an unreadable KEK refuses start-up and
// config check.
func TestServeRefusesMissingKEK(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db, _, _ := migratedDB(t, c, "")
			missing := filepath.Join(t.TempDir(), "missing")
			cfg, env := dbConfig(t, db, "kek:\n  provider: file\n  key_ref: file:"+missing+"\n")
			s := startServe(t, cfg, env)
			want := "config: kek.key_ref: cannot read file"
			if code := s.exit(t); code != 2 || !strings.Contains(s.stderr.String(), want) {
				t.Errorf("serve: exit %d stderr %q, want 2 with %q", code, s.stderr.String(), want)
			}
			r := runCLI(t, itestCtx(t), env, "config", "check", "--config", cfg, "--for", "serve")
			if r.code != 2 || !strings.Contains(r.stderr, want) {
				t.Errorf("config check: exit %d stderr %q, want 2 with %q", r.code, r.stderr, want)
			}
		})
	}
}

// TestServeKEKLog (T18 §9): serve logs whether the store is disabled, or the KEK ids.
func TestServeKEKLog(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			_, cfg, env := migratedDB(t, c, "")
			s := startServe(t, cfg, env)
			s.waitReady(t)
			s.stop(t)
			if !strings.Contains(s.stderr.String(), "secret store disabled: kek.key_ref is not set") {
				t.Errorf("no kek: stderr %q lacks the disabled warning", s.stderr.String())
			}

			dir := t.TempDir()
			pa, a := kekFile(t, dir, "a")
			pb, b := kekFile(t, dir, "b")
			db, _, _ := migratedDB(t, c, "")
			cfg, env = dbConfig(t, db, "kek:\n  provider: file\n  key_ref: file:"+pa+"\n  extra_key_refs: [\"file:"+pb+"\"]\n")
			s = startServe(t, cfg, env)
			s.waitReady(t)
			s.stop(t)
			ra, _ := secrets.NewKeyring(a, nil)
			rb, _ := secrets.NewKeyring(b, nil)
			if ra == nil || rb == nil {
				t.Fatal("NewKeyring returned nil")
			}
			want := "kek primary=" + ra.CurrentID() + " extra=[" + rb.CurrentID() + "]"
			if !strings.Contains(s.stderr.String(), want) {
				t.Errorf("stderr %q lacks %q", s.stderr.String(), want)
			}
			if strings.Contains(s.stderr.String(), base64.StdEncoding.EncodeToString(a)) {
				t.Error("the KEK appears in the log")
			}
		})
	}
}
