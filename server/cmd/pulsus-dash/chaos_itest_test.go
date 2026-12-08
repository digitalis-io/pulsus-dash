//go:build itest

package main

import (
	"os"
	"path/filepath"
	"strconv"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval/evaltest"
	"github.com/digitalis-io/pulsus-dash/server/internal/keyhash"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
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

// hbControl is a replica's worker hook for the heartbeat chaos: claims wait on gate; afterMark,
// when set, runs at HookAfterMark (it may block).
type hbControl struct {
	gate      claimGate
	mu        sync.Mutex
	afterMark func(info *notify.HookInfo)
}

func (c *hbControl) hook(p notify.HookPoint, info *notify.HookInfo) bool {
	switch p {
	case notify.HookClaimStart:
		c.gate.wait()
	case notify.HookAfterMark:
		c.mu.Lock()
		f := c.afterMark
		c.mu.Unlock()
		if f != nil {
			f(info)
		}
	}
	return true
}

func (c *hbControl) setAfterMark(f func(info *notify.HookInfo)) {
	c.mu.Lock()
	c.afterMark = f
	c.mu.Unlock()
}

// TestChaosHeartbeatStops is chaos:heartbeat-stops (ALR-070, #645 §4.5): two replicas, each on its
// own Postgres proxy, with the deployment heartbeat; 5 healthy minutes (gaps ≤ 60 s), then at F:
// (1) the leader cut off (dead to Postgres) with every acquire stalled; (2) the workers stopped;
// (3) ingest blocked; (4) Postgres gone; (4′) as (4), one send held after its mark from F − 1 s to
// F + 1 s and another past its expiry (a user heartbeat point with two integrations); (5) the
// heartbeat commits blocked; (6) the workers held after their marks. The last arrival is by
// F + 73.4 s for (1), (3), (5) and by F + W for (2), (4), (6); in (4′) the first send arrives in
// (F, F + E + 5 s] and the other never; nothing arrives in (F + 73.4 s, F + 120 s] and the receiver
// alarms; after the repair the heartbeat resumes by the repair + 30 s + 2 s + W.
func TestChaosHeartbeatStops(t *testing.T) {
	chaosOnly(t)
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			for _, fault := range []string{"1-leader", "2-workers", "3-ingest", "4-postgres", "4b-postgres-held", "5-commits", "6-after-mark"} {
				t.Run(fault, func(t *testing.T) {
					t.Parallel()
					p := newHBEnv(t, c, "")
					hbFaults(t, p.db.SuperURL)
					pa, pb := newPGProxy(t, p.db.AppURL), newPGProxy(t, p.db.AppURL)
					ca, cb := &hbControl{}, &hbControl{}
					stallA, stallB := stallFile(t, false), stallFile(t, false)
					var refs []string
					if fault != "4b-postgres-held" {
						refs = hbRefs(p.hb.URL+"/deploy", "tok-chaos-123456")
					}
					a := p.start(t, replicaOpts{env: refs, appURL: pa.url, stall: stallA, at: ca.hook})
					defer stopQuiet(a)
					holder, _ := waitLeader(t, p.db.SuperURL, "", 30*time.Second)
					b := p.start(t, replicaOpts{env: refs, appURL: pb.url, stall: stallB, at: cb.hook})
					defer stopQuiet(b)
					if fault == "4b-postgres-held" {
						p.hbPoint(t, a.addr, "w1", "w2")
					}
					first := p.hb.WaitArrival(t, time.Time{}, 2*time.Minute)
					time.Sleep(5 * time.Minute)
					checkGaps(t, "healthy", p.hb.Between(first.At.Add(-time.Millisecond), time.Now()), 0, 60*time.Second)
					// Which replica leads: the leader's proxy and the survivor's stall.
					leaderProxy, survivorStall := pa, stallB
					if storetest.QueryString(t, p.db.SuperURL, "SELECT holder::text FROM job_leases WHERE job_key = 'alerting/leader'") != holder {
						leaderProxy, survivorStall = pb, stallA
					}
					var repair func()
					var F time.Time
					short := false // the bound is F + W, not F + 73.4 s
					var lock func()
					var heldAt time.Time
					switch fault {
					case "1-leader":
						setStall(t, survivorStall, true)
						leaderProxy.setDown(true)
						F = time.Now()
						repair = func() { setStall(t, survivorStall, false) }
					case "2-workers":
						ca.gate.set(true)
						cb.gate.set(true)
						F, short = time.Now(), true
						repair = func() { ca.gate.set(false); cb.gate.set(false) }
					case "3-ingest":
						lock = storetest.InTx(t, p.db.SuperURL, "SELECT 1 FROM heartbeat_state FOR UPDATE")
						F = time.Now()
						repair = func() { lock() }
					case "4-postgres":
						pa.setDown(true)
						pb.setDown(true)
						F, short = time.Now(), true
						repair = func() { pa.setDown(false); pb.setDown(false) }
					case "4b-postgres-held":
						// The first target whose w1 send is marked within 1.2 s of it (the claim follows
						// the 2 s poll): F is that mark + 1 s, so the send is held after its mark from
						// F − 1 s to F + 1 s and starts before its expiry (target + 3.4 s). The w2 send of
						// the same target is held past its expiry. Earlier targets go through.
						type jobOf struct {
							uid    string
							target time.Time
						}
						var mu sync.Mutex
						var chosen time.Time
						fCh := make(chan time.Time, 1)
						lookup := func(id string) jobOf {
							r := storetest.QueryRows(t, p.db.SuperURL, `SELECT integration_uid, (extract(epoch FROM send_at) * 1e6)::bigint::text
								FROM delivery_jobs WHERE id = $1 AND send_at IS NOT NULL`, id)
							if len(r) != 1 {
								return jobOf{}
							}
							us, _ := strconv.ParseInt(r[0][1], 10, 64)
							return jobOf{uid: r[0][0], target: time.UnixMicro(us)}
						}
						hold := func(info *notify.HookInfo) {
							j := lookup(info.Job.String())
							now := time.Now()
							switch j.uid {
							case "w1":
								mu.Lock()
								take := chosen.IsZero() && now.Sub(j.target) < 1200*time.Millisecond
								if take {
									chosen = j.target
								}
								mu.Unlock()
								if take {
									f := now.Add(time.Second)
									fCh <- f
									time.Sleep(time.Until(f.Add(time.Second)))
								}
							case "w2":
								// Wait (to the target + 1.3 s) for w1 to choose this target.
								for time.Now().Before(j.target.Add(1300 * time.Millisecond)) {
									mu.Lock()
									c := chosen
									mu.Unlock()
									if c.Equal(j.target) {
										break
									}
									time.Sleep(20 * time.Millisecond)
								}
								mu.Lock()
								c := chosen
								mu.Unlock()
								if c.Equal(j.target) {
									time.Sleep(time.Until(j.target.Add(p.budget.E + time.Second)))
								}
							}
						}
						ca.setAfterMark(hold)
						cb.setAfterMark(hold)
						select {
						case F = <-fCh:
						case <-time.After(10 * time.Minute):
							t.Fatal("no w1 send was marked within 1.2 s of its target in 10 min")
						}
						time.Sleep(time.Until(F))
						pa.setDown(true)
						pb.setDown(true)
						short = true
						mu.Lock()
						heldAt = chosen
						mu.Unlock()
						repair = func() {
							ca.setAfterMark(nil)
							cb.setAfterMark(nil)
							pa.setDown(false)
							pb.setDown(false)
						}
					case "5-commits":
						holdCommits(t, p.db.SuperURL, time.Hour)
						F = time.Now()
						repair = func() { holdCommits(t, p.db.SuperURL, 0) }
					case "6-after-mark":
						release := make(chan struct{})
						hold := func(*notify.HookInfo) { <-release }
						ca.setAfterMark(hold)
						cb.setAfterMark(hold)
						F, short = time.Now(), true
						repair = func() { ca.setAfterMark(nil); cb.setAfterMark(nil); close(release) }
					}
					bound := F.Add(65*time.Second + p.budget.W)
					if short {
						bound = F.Add(p.budget.W)
					}
					time.Sleep(time.Until(F.Add(120 * time.Second)))
					last := p.hb.Last()
					if last.After(bound) {
						t.Errorf("last arrival %v after F, want ≤ %v", last.Sub(F), bound.Sub(F))
					}
					if as := p.hb.Between(F.Add(65*time.Second+p.budget.W), F.Add(120*time.Second)); len(as) != 0 {
						t.Errorf("%d arrivals in (F + 73.4 s, F + 120 s]", len(as))
					}
					if fault == "4b-postgres-held" {
						var w1, w2 int
						for _, x := range p.hb.Arrivals() {
							if x.Target.Equal(heldAt) {
								switch x.Path {
								case "/w1":
									w1++
									if !x.At.After(F) || x.At.After(F.Add(p.budget.E+5*time.Second)) {
										t.Errorf("the held send arrived %v after F, want in (0, E + 5 s]", x.At.Sub(F))
									}
								case "/w2":
									w2++
								}
							}
						}
						if w1 != 1 || w2 != 0 {
							t.Errorf("held target: w1 %d, w2 %d arrivals, want 1 and 0", w1, w2)
						}
					}
					time.Sleep(time.Until(last.Add(notifytest.AlarmAfter + time.Second)))
					if !p.hb.Alarmed(time.Now()) {
						t.Errorf("the receiver did not alarm")
					}
					repair()
					fixed := time.Now()
					back := p.hb.WaitArrival(t, fixed, 2*time.Minute)
					// With only the workers stopped or held, the leader kept the schedule going: the
					// next target is at most P away (as TestHeartbeatOldWorker's J + P + W). Otherwise
					// the schedule restarts at the next fresh tick.
					resume := 30*time.Second + 2*time.Second + p.budget.W
					if fault == "2-workers" || fault == "6-after-mark" {
						resume = p.budget.P + p.budget.W
					}
					if lim := fixed.Add(resume); back.At.After(lim) {
						t.Errorf("resumed %v after the repair, want ≤ %v", back.At.Sub(fixed), resume)
					}
					if back.Target.Before(fixed.Add(-p.budget.E)) {
						t.Errorf("stale work sent after the repair: target %v, %v before it", back.Target, fixed.Sub(back.Target))
					}
				})
			}
		})
	}
}
