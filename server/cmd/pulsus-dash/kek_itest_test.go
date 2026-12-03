//go:build itest

package main

import (
	"crypto/rand"
	"encoding/base64"
	"os"
	"path/filepath"
	"slices"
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

// TestServeRefusesDeliveryWithoutKEK (#617, T16-040): with alerting.delivery.enabled true (the
// default) and no KEK, serve and config check --for serve exit 2 naming both fixes; migrate needs
// no KEK; with delivery disabled serve starts, says so, and a test send answers 409
// delivery_disabled.
func TestServeRefusesDeliveryWithoutKEK(t *testing.T) {
	want := "config: kek.provider: is required when alerting.delivery.enabled is true (configure a KEK, or set alerting.delivery.enabled: false)"
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db, cfg, off := migratedDB(t, c, "")
			on := append(slices.Clone(off), deliveryOn)
			s := startServe(t, cfg, on)
			if code := s.exit(t); code != 2 || !strings.Contains(s.stderr.String(), want) {
				t.Errorf("serve: exit %d stderr %q, want 2 with %q", code, s.stderr.String(), want)
			}
			r := runCLI(t, itestCtx(t), on, "config", "check", "--config", cfg, "--for", "serve")
			if r.code != 2 || !strings.Contains(r.stderr, want) {
				t.Errorf("config check: exit %d stderr %q, want 2 with %q", r.code, r.stderr, want)
			}
			if r := migrateCLI(t, cfg, on); r.code != 0 {
				t.Errorf("migrate: exit %d stderr %q, want 0 without a KEK", r.code, r.stderr)
			}

			s = startServe(t, cfg, off)
			s.waitReady(t)
			defer s.stop(t)
			if !strings.Contains(s.stderr.String(), "alerting delivery disabled: no notification is enqueued or sent") {
				t.Errorf("stderr %q lacks the disabled line", s.stderr.String())
			}
			org := storetest.QueryString(t, db.SuperURL, "SELECT bootstrap_org_id::text FROM install_state")
			storetest.Exec(t, db.SuperURL, `INSERT INTO contact_points (org_id, id, uid, name, integrations, delivery, version, created_at, updated_at)
				VALUES ($1::uuid, gen_random_uuid(), 'cp-a', 'cp-a', '[{"uid":"hook","kind":"webhook","disabled":false,"settings":{}}]',
				'{"retries":5,"timeoutSeconds":10,"sendResolved":true}', 1, now(), now())`, org)
			code, _, b := do(t, s, "POST", "/api/dash/v1/alerting/contact-points/cp-a/integrations/hook/test", nil)
			e, _ := obj(t, b)["error"].(map[string]any)
			hint, _ := e["hint"].(map[string]any)
			if code != 409 || e["code"] != "conflict" || hint["reason"] != "delivery_disabled" {
				t.Errorf("test send = %d %s, want 409 conflict delivery_disabled", code, b)
			}
		})
	}
}
