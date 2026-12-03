//go:build itest

package main

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"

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

// TestRetentionWithDeliveryDisabled (#601 code review r1 #4): with alerting.delivery.enabled
// false after notifications were sent, the daily maintenance still prunes the expired history
// (a finished job, a consumed event older than 7 days, a closed lineage past the cut) and keeps
// the pending outbox event for a later enablement.
func TestRetentionWithDeliveryDisabled(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db, cfg, env := migratedDB(t, c, "")
			org := storetest.QueryString(t, db.SuperURL, "SELECT bootstrap_org_id::text FROM install_state")
			storetest.Exec(t, db.SuperURL, `INSERT INTO contact_points (org_id, id, uid, name, integrations, delivery, version, created_at, updated_at)
				VALUES ($1::uuid, gen_random_uuid(), 'cp-a', 'cp-a', '[]', '{}', 1, now(), now())`, org)
			storetest.Exec(t, db.SuperURL, `INSERT INTO delivery_jobs (org_id, id, idem_key, contact_point_id, integration_uid, integration_idx, kind,
				due_at, max_attempts, timeout_ms, expires_at, fencing, payload, status, done_at)
				SELECT $1::uuid, gen_random_uuid(), sha256('job'::bytea), c.id, 'hook', 0, 'notification', now() - interval '3 days', 6, 10000,
				now() - interval '2 days', 1, '{}', 'delivered', now() - interval '2 days' FROM contact_points c`, org)
			event := func(key string, consumed string) {
				storetest.Exec(t, db.SuperURL, `INSERT INTO alert_events (org_id, rule_id, labels_hash, kind, idem_key, fencing, body, consumed_at)
					VALUES ($1::uuid, gen_random_uuid(), '\x0000000000000001', 'transition', sha256(convert_to($2, 'UTF8')), 1, '{}', `+consumed+`)`, org, key)
			}
			event("old", "now() - interval '8 days'")
			event("pending", "NULL")
			storetest.Exec(t, db.SuperURL, `INSERT INTO nflog_lineages (org_id, id, receiver, group_hash, last_seq, closed_at)
				VALUES ($1::uuid, gen_random_uuid(), gen_random_uuid(), sha256('g'::bytea), 1, now() - interval '2 days')`, org)
			storetest.Exec(t, db.SuperURL, `INSERT INTO nflog (org_id, lineage_id, seq, idem_key, route_id, group_key, firing, resolved, firing_set_hash,
				resolved_set_hash, reason, jobs, window_start, sent_at, fence)
				SELECT $1::uuid, l.id, 1, sha256('n'::bytea), 'default', 'g', '[]', '[]', '\x00', '\x00', 'all_resolved', 1,
				now() - interval '2 days', now() - interval '2 days', 1 FROM nflog_lineages l`, org)

			ran := make(chan struct{}, 4)
			ln, err := net.Listen("tcp", "127.0.0.1:0")
			if err != nil {
				t.Fatal(err)
			}
			ctx, cancel := context.WithCancel(context.Background())
			s := &served{cancel: cancel, ready: make(chan string, 1), done: make(chan int, 1), stdout: &lockedBuffer{}, stderr: &lockedBuffer{}}
			go func() {
				s.done <- run(ctx, runEnv{Args: []string{"serve", "--api-only", "--config", cfg}, Environ: env, Stdout: s.stdout, Stderr: s.stderr,
					Listener: ln, Ready: s.ready, AuditRan: func(error) {
						select {
						case ran <- struct{}{}:
						default:
						}
					}})
			}()
			t.Cleanup(func() {
				cancel()
				_ = ln.Close()
			})
			s.waitReady(t)
			defer s.stop(t)
			select {
			case <-ran:
			case <-time.After(30 * time.Second):
				t.Fatal("the maintenance run did not finish")
			}
			if !strings.Contains(s.stderr.String(), "alerting delivery disabled") {
				t.Fatalf("delivery is not disabled: %q", s.stderr.String())
			}
			for _, q := range []struct{ sql, what string }{
				{"SELECT count(*) FROM delivery_jobs", "finished jobs"},
				{"SELECT count(*) FROM alert_events WHERE consumed_at IS NOT NULL", "consumed events older than 7 days"},
				{"SELECT count(*) FROM nflog_lineages", "dead lineages"},
				{"SELECT count(*) FROM nflog", "their rows"},
			} {
				if n := storetest.QueryInt(t, db.SuperURL, q.sql); n != 0 {
					t.Errorf("%d %s left, want them pruned", n, q.what)
				}
			}
			if n := storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM alert_events WHERE consumed_at IS NULL"); n != 1 {
				t.Errorf("%d pending events, want the one kept for a later enablement", n)
			}
		})
	}
}

// TestDisabledDeliveryManagesWebhooks (#601 code review r2 #1): a fresh process with delivery
// disabled and a KEK still registers the webhook integration: a webhook contact point is created,
// read with its settings and updated through the API; only the test send answers 409.
func TestDisabledDeliveryManagesWebhooks(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db, _, _ := migratedDB(t, c, "")
			kek, _ := kekFile(t, t.TempDir(), "kek")
			ln, err := net.Listen("tcp", "127.0.0.1:0")
			if err != nil {
				t.Fatal(err)
			}
			addr := ln.Addr().String()
			_ = ln.Close()
			cfg, env := dbConfig(t, db, seedYAML+"server:\n  listen: "+addr+"\nkek:\n  provider: file\n  key_ref: file:"+kek+"\n")
			exe, err := os.Executable()
			if err != nil {
				t.Fatal(err)
			}
			cmd := exec.Command(exe) //nolint:gosec // this test binary, re-executed as serve
			cmd.Env = append(append(os.Environ(), env...), "DASH_ITEST_CHILD=serve-plain", "DASH_ITEST_CHILD_CONFIG="+cfg)
			var out lockedBuffer
			cmd.Stdout, cmd.Stderr = &out, &out
			if err := cmd.Start(); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() {
				_ = cmd.Process.Signal(syscall.SIGTERM)
				_ = cmd.Wait()
				if t.Failed() {
					t.Logf("serve output:\n%s", out.String())
				}
			})
			deadline := time.Now().Add(30 * time.Second)
			for {
				if code, _, _ := tryGet(addr, "/readyz"); code == 200 {
					break
				}
				if time.Now().After(deadline) {
					t.Fatalf("serve not ready; output %q", out.String())
				}
				time.Sleep(100 * time.Millisecond)
			}
			if !strings.Contains(out.String(), "alerting delivery disabled") {
				t.Fatalf("delivery is not disabled: %q", out.String())
			}
			const path = "/api/dash/v1/alerting/contact-points"
			body := []byte(`{"uid":"cp-a","name":"cp-a","delivery":{"retries":2,"timeoutSeconds":5,"sendResolved":true},
				"integrations":[{"uid":"hook","kind":"webhook","settings":{"url":{"value":"https://hooks.example.test/a"}}}]}`)
			code, _, b := doAt(t, addr, "POST", path, body)
			if code != 201 {
				t.Fatalf("create = %d %s, want 201", code, b)
			}
			code, h, b := doAt(t, addr, "GET", path+"/cp-a", nil)
			integ, _ := obj(t, b)["integrations"].([]any)
			if code != 200 || len(integ) != 1 {
				t.Fatalf("GET = %d %s", code, b)
			}
			i0 := integ[0].(map[string]any)
			settings, _ := i0["settings"].(map[string]any)
			url, _ := settings["url"].(map[string]any)
			if i0["unsupported"] == true || url["set"] != true {
				t.Errorf("GET shows the webhook as %v, want its settings with the url set", i0)
			}
			update := []byte(`{"uid":"cp-a","name":"cp-a renamed","delivery":{"retries":3,"timeoutSeconds":5,"sendResolved":true},
				"integrations":[{"uid":"hook","kind":"webhook","settings":{"url":{"keep":true}}}]}`)
			if code, _, b := doAt(t, addr, "PUT", path+"/cp-a", update, "If-Match", h.Get("ETag")); code != 200 {
				t.Errorf("update = %d %s, want 200", code, b)
			}
			code, _, b = doAt(t, addr, "POST", path+"/cp-a/integrations/hook/test", nil)
			e, _ := obj(t, b)["error"].(map[string]any)
			hint, _ := e["hint"].(map[string]any)
			if code != 409 || hint["reason"] != "delivery_disabled" {
				t.Errorf("test send = %d %s, want 409 delivery_disabled", code, b)
			}
		})
	}
}

// tryGet is one GET without failing the test (a readiness poll).
func tryGet(addr, path string) (int, http.Header, error) {
	c := http.Client{Timeout: 2 * time.Second}
	resp, err := c.Get("http://" + addr + path)
	if err != nil {
		return 0, nil, err
	}
	defer func() { _ = resp.Body.Close() }()
	return resp.StatusCode, resp.Header, nil
}
