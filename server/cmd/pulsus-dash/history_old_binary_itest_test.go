//go:build itest

package main

import (
	"context"
	"encoding/hex"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/config"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/egress"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/templates"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/webhook"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// historyMigration is the schema version that added the alert history tables (#576).
const historyMigration = 18

// startOldStoppable starts the previous release's serve on db with the config text and returns its
// address and a stop function (also run at the test's end).
func startOldStoppable(t *testing.T, bin string, db *storetest.TestDB, extra string) (string, func()) {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := ln.Addr().String()
	if err := ln.Close(); err != nil {
		t.Fatal(err)
	}
	cfg, env := dbConfig(t, db, seedYAML+"server:\n  listen: "+addr+"\n  admin_listen: \"\"\n"+extra)
	ctx, cancel := context.WithCancel(context.Background())
	cmd := exec.CommandContext(ctx, bin, "serve", "--api-only", "--config", cfg) //nolint:gosec // the test's own build of the previous release
	cmd.Env = slices.DeleteFunc(env, func(v string) bool { return v == deliveryOff || v == adminOff })
	var out lockedBuffer
	cmd.Stdout, cmd.Stderr = &out, &out
	if err := cmd.Start(); err != nil {
		cancel()
		t.Fatalf("start the previous release: %v", err)
	}
	var stopped atomic.Bool
	stop := func() {
		if stopped.Swap(true) {
			return
		}
		_ = cmd.Process.Signal(os.Interrupt)
		done := make(chan struct{})
		go func() { _ = cmd.Wait(); close(done) }()
		select {
		case <-done:
		case <-time.After(20 * time.Second):
			cancel()
			<-done
		}
		cancel()
	}
	t.Cleanup(stop)
	c := http.Client{Timeout: 2 * time.Second}
	deadline := time.Now().Add(30 * time.Second)
	for {
		resp, err := c.Get("http://" + addr + "/readyz")
		if err == nil {
			_ = resp.Body.Close()
			if resp.StatusCode == http.StatusOK {
				return addr, stop
			}
		}
		if time.Now().After(deadline) {
			t.Fatalf("the previous release is not ready after 30 s; output %q", out.String())
		}
		time.Sleep(100 * time.Millisecond)
	}
}

// itest:history-old-binary (TestHistoryOldBinary, T11-015, #576 review r2 #2): this release
// migrates and its worker freezes job J (its log row and members) and stops after a failed
// attempt; the previous release, serving and leading on the same database (/readyz 200), retries
// J to delivered and later prunes it. J's log row reads delivered with the previous release's
// attempts and finish time, before and after the prune.
func TestHistoryOldBinary(t *testing.T) {
	bin := oldBinary(t)
	if oldSchema(t) >= historyMigration {
		t.Skip("the history tables need a previous release before migration 18")
	}
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := storetest.NewDB(t, c)
			if _, err := store.Migrate(itestCtx(t), db.OwnerURL, store.MigrateOptions{Seed: staticSeed}); err != nil {
				t.Fatalf("migrate: %v", err)
			}
			orgID := uuid.MustParse(storetest.QueryString(t, db.SuperURL, "SELECT bootstrap_org_id::text FROM install_state"))
			org := core.OrgID(orgID)
			kek, _ := kekFile(t, t.TempDir(), "kek")
			var fail atomic.Bool
			fail.Store(true)
			var sends atomic.Int64
			rcv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				sends.Add(1)
				if fail.Load() {
					// Retried no sooner than in 10 min: this release's worker sends once.
					w.Header().Set("Retry-After", "600")
					w.WriteHeader(http.StatusTooManyRequests)
					return
				}
				w.WriteHeader(http.StatusOK)
			}))
			t.Cleanup(rcv.Close)
			app, err := store.Open(itestCtx(t), db.AppURL, 4)
			if err != nil {
				t.Fatal(err)
			}
			defer app.Close()
			sec := newSecretStore(t, app, kek)
			cp := notifytest.SeedContactPoint(t, app, sec, org, notifytest.ContactPoint{Retries: 5, Hook: notifytest.Hook{URL: rcv.URL + "/hook"}})
			n := notifytest.Fixture(1)
			rule := uuid.New()
			fp, _ := hex.DecodeString(n.Alerts[0].Fingerprint)
			n.Alerts[0].RuleID = rule
			n.Alerts[0].Key = hex.EncodeToString(append(append([]byte{}, rule[:]...), fp...))
			n.Alerts[0].Labels["pulsus_state"] = "firing"
			job, _ := notifytest.Enqueue(t, app, org, cp, notifytest.Job{Notification: n})

			// This release's worker freezes J and fails its first attempt, then stops.
			notify.Register(webhook.New(webhook.Options{AllowHTTP: true}))
			eg := egress.New(egress.Policy{Mode: egress.ModeOpen, AllowHTTP: true,
				Exceptions: map[core.OrgID][]netip.Prefix{org: {netip.MustParsePrefix("127.0.0.0/8")}}}, egress.Options{})
			w, err := notify.NewWorker(notify.Options{DB: app, Secrets: sec, Egress: eg, Templates: templates.New(), Workers: 1,
				Poll: 200 * time.Millisecond, PublicURL: "https://dash.example.test", Version: "test", Rand: func() float64 { return 1 }})
			if err != nil {
				t.Fatal(err)
			}
			wctx, wcancel := context.WithCancel(context.Background())
			wdone := make(chan struct{})
			go func() { defer close(wdone); w.Run(wctx) }()
			waitUntil(t, 30*time.Second, "the first attempt", func() bool { return sends.Load() >= 1 })
			sctx, scancel := context.WithTimeout(context.Background(), 5*time.Second)
			_ = w.Shutdown(sctx)
			scancel()
			wcancel()
			<-wdone
			members := storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM alert_notifications WHERE job_id = $1", job)
			if l := storetest.QueryString(t, db.SuperURL, "SELECT outcome || ' ' || attempts FROM notification_job_log WHERE job_id = $1", job); l != "retrying 1" || members != 1 {
				t.Fatalf("after this release's worker: log %q, %d members; want retrying 1 and 1 member", l, members)
			}
			// The previous release retries J (due now) to delivered.
			fail.Store(false)
			storetest.Exec(t, db.SuperURL, "UPDATE delivery_jobs SET due_at = now() WHERE id = $1", job)
			cfg := "kek:\n  provider: file\n  key_ref: file:" + kek + "\negress:\n  allow_http: true\n  exceptions: [{org: " + orgID.String() +
				", cidr: 127.0.0.0/8}]\nalerting:\n  delivery:\n    keep_done: 1h\n"
			_, stop := startOldStoppable(t, bin, db, cfg)
			waitUntil(t, 60*time.Second, "J delivered by the previous release", func() bool {
				return storetest.QueryString(t, db.SuperURL, "SELECT status FROM delivery_jobs WHERE id = $1", job) == "delivered"
			})
			stop()
			want := storetest.QueryString(t, db.SuperURL, "SELECT 'delivered ' || attempt || ' ' || extract(epoch FROM done_at)::text FROM delivery_jobs WHERE id = $1", job)
			logOf := func() string {
				return storetest.QueryString(t, db.SuperURL, "SELECT outcome || ' ' || attempts || ' ' || coalesce(extract(epoch FROM finished_at)::text, 'NULL') FROM notification_job_log WHERE job_id = $1", job)
			}
			if got := logOf(); got != want {
				t.Fatalf("log %q before the prune, want the previous release's %q", got, want)
			}
			// Two hours pass (the job's done_at moves back without firing the trigger, as time
			// passing would), and the previous release's start-up maintenance prunes J.
			storetest.Exec(t, db.SuperURL, `DO $$ BEGIN PERFORM set_config('session_replication_role', 'replica', true);
				UPDATE delivery_jobs SET done_at = done_at - interval '2 hours'; END $$`)
			_, stop = startOldStoppable(t, bin, db, cfg)
			waitUntil(t, 30*time.Second, "the previous release's prune", func() bool {
				return storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM delivery_jobs WHERE id = $1", job) == 0
			})
			stop()
			if got := logOf(); got != want {
				t.Errorf("log %q after the prune, want %q", got, want)
			}
		})
	}
}

// newSecretStore is a secret store over db with the KEK file at kek, as serve builds it.
func newSecretStore(t *testing.T, db *store.Db, kek string) *secrets.Store {
	t.Helper()
	p := filepath.Join(t.TempDir(), "sec.yaml")
	if err := os.WriteFile(p, []byte("kek:\n  provider: file\n  key_ref: file:"+kek+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg, err := config.Load(config.Sources{ConfigPath: p})
	if err != nil {
		t.Fatal(err)
	}
	cur, extra, err := cfg.KEKKeys()
	if err != nil {
		t.Fatal(err)
	}
	ring, err := secrets.NewKeyring(cur, extra)
	if err != nil {
		t.Fatal(err)
	}
	return secrets.New(db, ring, nil)
}

func waitUntil(t *testing.T, d time.Duration, what string, cond func() bool) {
	t.Helper()
	end := time.Now().Add(d)
	for !cond() {
		if time.Now().After(end) {
			t.Fatalf("timed out after %v waiting for %s", d, what)
		}
		time.Sleep(100 * time.Millisecond)
	}
}
