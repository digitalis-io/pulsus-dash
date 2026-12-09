//go:build itest

package main

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/exec"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/retention"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// retentionMigration is the schema version that added the retention classes (#641).
const retentionMigration = 23

// startOldLogged starts the previous release's serve on db with the config text, as
// startOldStoppable does, and returns its address, its output and a stop function.
func startOldLogged(t *testing.T, bin string, db *storetest.TestDB, extra string) (string, *lockedBuffer, func()) {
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
	out := &lockedBuffer{}
	cmd.Stdout, cmd.Stderr = out, out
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
				return addr, out, stop
			}
		}
		if time.Now().After(deadline) {
			t.Fatalf("the previous release is not ready after 30 s; output %q", out.String())
		}
		time.Sleep(100 * time.Millisecond)
	}
}

// evalCounts is the evaluation part of an alerting status answer.
type evalCounts struct {
	Evals, Errors, Late, Missed int64
}

func statusEval(t *testing.T, addr string) evalCounts {
	t.Helper()
	code, _, b := doAt(t, addr, "GET", "/api/dash/v1/alerting/status", nil)
	var st struct {
		Evaluation evalCounts `json:"evaluation"`
	}
	if code != http.StatusOK || json.Unmarshal(b, &st) != nil {
		t.Fatalf("status at %s = %d %s", addr, code, b)
	}
	return st.Evaluation
}

// historyAts returns the transition times (ms) the rule history route of addr lists over the
// last 390 days.
func historyAts(t *testing.T, addr, uid string) []int64 {
	t.Helper()
	now := time.Now()
	path := fmt.Sprintf("/api/dash/v1/alerting/rules/%s/history?from=%d&to=%d&limit=1000", uid, now.AddDate(0, 0, -390).UnixMilli(), now.UnixMilli())
	code, _, b := doAt(t, addr, "GET", path, nil)
	var page struct {
		Items []struct {
			At int64 `json:"at"`
		} `json:"items"`
	}
	if code != http.StatusOK || json.Unmarshal(b, &page) != nil {
		t.Fatalf("history at %s = %d %s", addr, code, b)
	}
	out := make([]int64, 0, len(page.Items))
	for _, it := range page.Items {
		out = append(out, it.At)
	}
	return out
}

// itest:retention-old-binary (TestRetentionOldBinary, plan #641 §5, acceptance 1–3): the previous
// release serves beside this one on schema 23 while the organisation's alert history changes
// from 13 to 6 months. This release's PUT answers 200; the previous release's next history read
// omits the month −8 transition, also when it starts after the PUT; its maintenance still
// succeeds; the staged eval_health 90 is refused (422); with eval_health at 30 and rule ticks
// written by both releases, both answer the same evaluation counts; with the notification jobs
// stopped after 2 of 4 one-job batches, the previous release lists all 4 notifications with their
// log fields; and its class-13 writes are moved by the converge job.
func TestRetentionOldBinary(t *testing.T) {
	bin := oldBinary(t)
	if oldSchema(t) >= retentionMigration {
		t.Skip("the retention classes need a previous release before migration 23")
	}
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db, _, _ := migratedDB(t, c, "")
			orgS := storetest.QueryString(t, db.SuperURL, "SELECT bootstrap_org_id::text FROM install_state")
			org := core.OrgID(uuid.MustParse(orgS))
			kek, _ := kekFile(t, t.TempDir(), "kek")
			extra := "kek:\n  provider: file\n  key_ref: file:" + kek + "\negress:\n  allow_http: true\n  exceptions: [{org: " + orgS + ", cidr: 127.0.0.0/8}]\n"
			cfg, env := dbConfig(t, db, seedYAML+extra)
			p := &pipelineEnv{db: db, org: orgS, cfg: cfg, env: env}

			// The previous release leads: its ticks (the binding answers nothing: errors) are
			// written at class 30 and its transitions at class 13.
			old, oldOut, stopOld := startOldLogged(t, bin, db, extra)
			uid, _ := createRule(t, old, "Retention")
			rule := storetest.QueryString(t, db.SuperURL, "SELECT id::text FROM alert_rules WHERE uid = $1", uid)
			for _, k := range []int{-8, -2} {
				at := monthStart(k).Add(48 * time.Hour)
				storetest.Exec(t, db.SuperURL, `INSERT INTO alert_transitions (org_id, rclass, at, id, rule_id, rule_version, labels_hash, kind,
					from_state, to_state, from_since, flags_before, flags_after, severity, tenant_binding_id, labels, fencing, data_status)
					VALUES ($1, 13, $2, gen_random_uuid(), $3, 1, '\x0102030405060708', 'state', 'normal', 'firing', $2, 0, 0, 'SEV2',
					gen_random_uuid(), '{}', 1, 'ok')`, orgS, at, rule)
			}
			old8 := monthStart(-8).Add(48 * time.Hour).UnixMilli()
			if ats := historyAts(t, old, uid); !slices.Contains(ats, old8) {
				t.Fatalf("before the change the previous release lists %v, want month −8 among them", ats)
			}
			waitUntil(t, 90*time.Second, "a tick of the previous release", func() bool {
				return storetest.QueryInt(t, db.SuperURL, "SELECT coalesce(sum(evals), 0) FROM rule_eval_stats WHERE rclass = 30") > 0
			})

			// This release joins and changes the class.
			n := p.serve(t, firing())
			if code, _, b := doAt(t, n.addr, "PUT", "/api/dash/v1/retention/alert_history", []byte(`{"class":6}`)); code != http.StatusOK {
				t.Fatalf("PUT alert_history 6 = %d %s", code, b)
			}
			if ats := historyAts(t, old, uid); slices.Contains(ats, old8) || !slices.Contains(ats, monthStart(-2).Add(48*time.Hour).UnixMilli()) {
				t.Errorf("after the change the previous release lists %v, want month −2 and not month −8", ats)
			}
			if code, _, b := doAt(t, n.addr, "PUT", "/api/dash/v1/retention/eval_health", []byte(`{"class":90}`)); code != http.StatusUnprocessableEntity ||
				!strings.Contains(string(b), "retention.class.unavailable") {
				t.Errorf("PUT eval_health 90 = %d %s, want 422 retention.class.unavailable", code, b)
			}

			// The previous release stops; this release leads and ticks; the previous release
			// starts after the change: floored too, and its maintenance runs.
			stopOld()
			before := storetest.QueryInt(t, db.SuperURL, "SELECT coalesce(sum(evals), 0) FROM rule_eval_stats")
			waitUntil(t, 90*time.Second, "a tick of this release", func() bool {
				return storetest.QueryInt(t, db.SuperURL, "SELECT coalesce(sum(evals), 0) FROM rule_eval_stats") > before
			})
			if s := oldOut.String(); !strings.Contains(s, `"msg":"alerting partitions"`) || strings.Contains(s, "alerting_partitions_failed") {
				t.Errorf("the previous release's maintenance did not succeed: %s", s)
			}
			old, oldOut, stopOld = startOldLogged(t, bin, db, extra)
			if ats := historyAts(t, old, uid); slices.Contains(ats, old8) {
				t.Errorf("the previous release started after the change lists month −8: %v", ats)
			}
			waitUntil(t, 30*time.Second, "the restarted release's maintenance", func() bool {
				return strings.Contains(oldOut.String(), `"msg":"alerting partitions"`)
			})
			if strings.Contains(oldOut.String(), "alerting_partitions_failed") {
				t.Errorf("the restarted release's maintenance failed: %s", oldOut.String())
			}
			var same bool
			var a, b, a2 evalCounts
			for deadline := time.Now().Add(30 * time.Second); time.Now().Before(deadline); time.Sleep(200 * time.Millisecond) {
				a, b, a2 = statusEval(t, n.addr), statusEval(t, old), statusEval(t, n.addr)
				if a == b && a == a2 {
					same = true
					break
				}
			}
			if !same || a.Evals == 0 {
				t.Errorf("evaluation counts: this release %+v, the previous %+v; want equal and ticked", a, b)
			}

			// Four notification jobs in class 13; the jobs unit stops after two one-job batches.
			app, err := store.Open(itestCtx(t), db.AppURL, 4)
			if err != nil {
				t.Fatal(err)
			}
			defer app.Close()
			for i := range 4 {
				job, at := uuid.New(), time.Now().UTC().Add(-time.Duration(i+1)*time.Hour)
				storetest.Exec(t, db.SuperURL, `INSERT INTO notification_job_log (org_id, rclass, at, job_id, contact_point_id, integration_uid,
					integration_kind, route_id, reason, alerts, truncated, outcome, attempts, frozen_at)
					VALUES ($1, 13, $2, $3, gen_random_uuid(), 'hook', 'webhook', 'default', 'first', 1, 0, 'delivered', 1, $2)`, orgS, at, job)
				storetest.Exec(t, db.SuperURL, `INSERT INTO alert_notifications (org_id, rclass, at, job_id, rule_id, labels_hash, starts_at, sent_as, alert_state)
					VALUES ($1, 13, $2, $3, $4, '\x0102030405060708', $2, 'firing', 'firing')`, orgS, at, job, rule)
			}
			for range 2 {
				if err := app.Tx(itestCtx(t), org, func(ctx context.Context, tx *store.OrgTx) error {
					_, _, _, err := tx.ConvergeRetention(ctx, "notification_jobs", 1)
					return err
				}); err != nil {
					t.Fatal(err)
				}
			}
			if n6 := storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM notification_job_log WHERE rclass = 6"); n6 != 2 {
				t.Fatalf("%d jobs moved, want 2", n6)
			}
			now := time.Now()
			code, _, body := doAt(t, old, "GET", fmt.Sprintf("/api/dash/v1/alerting/rules/%s/notifications?from=%d&to=%d&limit=200", uid,
				now.AddDate(0, 0, -1).UnixMilli(), now.UnixMilli()), nil)
			var page struct {
				Items []struct {
					Job    string `json:"job"`
					Reason string `json:"reason"`
				} `json:"items"`
			}
			if code != http.StatusOK || json.Unmarshal(body, &page) != nil {
				t.Fatalf("the previous release's notifications = %d %s", code, body)
			}
			if len(page.Items) != 4 {
				t.Errorf("the previous release lists %d notifications mid-convergence, want 4: %s", len(page.Items), body)
			}
			for _, it := range page.Items {
				if it.Reason != "first" {
					t.Errorf("notification of job %s without its log fields: %s", it.Job, body)
				}
			}

			// The previous release's class-13 writes are moved.
			stopOld()
			svc := retention.New(app, slog.New(slog.DiscardHandler), nil)
			if _, err := svc.Converge(itestCtx(t)); err != nil {
				t.Fatal(err)
			}
			for _, tbl := range []string{"alert_transitions", "notification_deliveries", "notification_job_log", "alert_notifications"} {
				if k := storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM "+tbl+" WHERE rclass = 13"); k != 0 {
					t.Errorf("%d class-13 rows left in %s", k, tbl)
				}
			}
			n.stop(t)
		})
	}
}

// monthStart is the first instant of month k from now (UTC).
func monthStart(k int) time.Time {
	now := time.Now().UTC()
	return time.Date(now.Year(), now.Month()+time.Month(k), 1, 0, 0, 0, 0, time.UTC)
}
