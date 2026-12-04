//go:build itest

package main

import (
	"os"
	"path/filepath"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval/evaltest"
	"github.com/digitalis-io/pulsus-dash/server/internal/keyhash"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The pipeline watchdog's chaos gates (#577, T05): chaos:rule-not-evaluating and
// chaos:leader-paging. They take minutes of wall time and run once before a push, with
// DASH_ITEST_CHAOS=1; a plain itest run skips them.

func chaosOnly(t *testing.T) {
	t.Helper()
	if os.Getenv("DASH_ITEST_CHAOS") != "1" {
		t.Skip("chaos gate: set DASH_ITEST_CHAOS=1")
	}
}

// TestChaosRuleNotEvaluating is chaos:rule-not-evaluating (ALR-047, T16-011): two replicas; a
// 30 s rule's query stops returning and ignores cancellation. rule_not_evaluating is enqueued in
// (L + 60, L + 60 + G] of the rule's last completed tick L and received within 11 s.
func TestChaosRuleNotEvaluating(t *testing.T) {
	chaosOnly(t)
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			p := newPipelineEnv(t, c, "")
			stuck := make(chan struct{})
			t.Cleanup(func() { close(stuck) })
			var mu sync.Mutex
			calls := 0
			src := &evaltest.FakeSource{Fn: func(*eval.Rule, time.Time) (eval.Answer, error) {
				mu.Lock()
				calls++
				n := calls
				mu.Unlock()
				if n > 1 {
					<-stuck // never returns while the test runs, whatever its context says
				}
				return eval.Answer{Series: []eval.Series{{Labels: []keyhash.Label{{Name: "job", Value: "api"}}, Value: 0}}}, nil
			}}
			a := p.serve(t, src)
			defer a.stop(t)
			b := p.serve(t, src)
			defer b.stop(t)
			p.fallback(t, a.addr)
			v := watchVisits(t, p.db.SuperURL, p.org)
			uid, _ := createRule(t, a.addr, "stuck")
			enq := metaEnqueued(t, p.db.SuperURL, "rule_not_evaluating", 4*time.Minute)
			recv := metaReceived(t, p.rc, "rule_not_evaluating", 30*time.Second)
			last := pgTimeOf(t, p.db.SuperURL, "SELECT last_eval_at FROM alert_rules WHERE uid = $1", uid)
			within(t, "rule_not_evaluating enqueue", enq, last.Add(60*time.Second), v.gap())
			if lag := recv.Sub(enq); lag > 11*time.Second {
				t.Errorf("received %v after the enqueue, want ≤ 11 s", lag)
			}
		})
	}
}

// chaosLeaseDB is a lease database whose replicas deliver: a KEK, loopback egress and delivery on.
func chaosLeaseDB(t *testing.T, c storetest.Cluster) (*leaseDB, *pipelineEnv) {
	t.Helper()
	p := newPipelineEnv(t, c, "server:\n  listen: 127.0.0.1:0\n")
	storetest.Exec(t, p.db.SuperURL, "CREATE TABLE lease_probe (holder uuid NOT NULL, fencing bigint NOT NULL, seq bigint NOT NULL)")
	storetest.Exec(t, p.db.SuperURL, "GRANT SELECT, INSERT ON lease_probe TO pulsus_app")
	return &leaseDB{db: p.db, cfg: p.cfg, env: p.env, s: storetest.OpenSession(t, p.db.SuperURL)}, p
}

// TestChaosLeaderPaging is chaos:leader-paging (ENT-029, T19 §4.10): (a) a SIGTERM handover and
// then a kill -9 of the leader never page no_leader; (b) with every acquire stalled no replica can
// lead after the leader is killed: no_leader is enqueued in (V + 30, V + 30 + G] of the vacancy V
// and received within 11 s.
func TestChaosLeaderPaging(t *testing.T) {
	chaosOnly(t)
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Run("handovers", func(t *testing.T) {
				d, p := chaosLeaseDB(t, c)
				a, holderA, _ := d.leaderUp(t)
				b, instB := d.standbyUp(t, holderA)
				p.fallback(t, a.addr(t, "listening"))
				a.signal(t, syscall.SIGTERM)
				d.waitLease(t, time.Now(), 5*time.Second, func(h string, _ int64) bool { return h == instB })
				if code := a.exitCode(t, 15*time.Second); code != 0 {
					t.Fatalf("A exited %d after SIGTERM", code)
				}
				_, _ = d.standbyUp(t, instB) // a replacement replica
				b.signal(t, syscall.SIGKILL)
				d.waitLease(t, time.Now(), 25*time.Second, func(h string, _ int64) bool { return h != instB && h != nilHolder })
				time.Sleep(70 * time.Second)
				if n := metaCount(t, p.db.SuperURL, "no_leader"); n != 0 {
					t.Errorf("%d no_leader notifications across the handovers, want none", n)
				}
				if n := storetest.QueryInt(t, p.db.SuperURL, "SELECT count(*) FROM pipeline_alerts WHERE kind = 'no_leader'"); n != 0 {
					t.Errorf("no_leader recorded across the handovers")
				}
			})
			t.Run("vacant", func(t *testing.T) {
				d, p := chaosLeaseDB(t, c)
				stall := filepath.Join(t.TempDir(), "stall")
				extra := []string{"DASH_ITEST_LEASE_STALL=acquire-all", "DASH_ITEST_STALL_FILE=" + stall}
				a, holderA, _ := d.leaderUp(t, extra...)
				b, _ := d.standbyUp(t, holderA, extra...)
				p.fallback(t, b.addr(t, "listening"))
				v := watchVisits(t, p.db.SuperURL, p.org)
				if err := os.WriteFile(stall, nil, 0o600); err != nil {
					t.Fatal(err)
				}
				a.signal(t, syscall.SIGKILL)
				enq := metaEnqueued(t, p.db.SuperURL, "no_leader", 3*time.Minute)
				recv := metaReceived(t, p.rc, "no_leader", 30*time.Second)
				vacant := pgTimeOf(t, p.db.SuperURL, "SELECT vacant_since FROM job_leases WHERE job_key = 'alerting/leader'")
				if exp := pgTimeOf(t, p.db.SuperURL, "SELECT expires_at FROM job_leases WHERE job_key = 'alerting/leader'"); !vacant.Equal(exp) {
					t.Errorf("vacant_since %v, want the killed lease's expires_at %v", vacant, exp)
				}
				within(t, "no_leader enqueue", enq, vacant.Add(30*time.Second), v.gap())
				if lag := recv.Sub(enq); lag > 11*time.Second {
					t.Errorf("received %v after the enqueue, want ≤ 11 s", lag)
				}
			})
		})
	}
}
