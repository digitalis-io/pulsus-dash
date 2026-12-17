//go:build itest

package main

import (
	"net/http"
	"os"
	"os/exec"
	"strconv"
	"syscall"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// TestHeartbeatHealth (T19-013, #645 §4.3): (1) a heartbeat point answering 400 three times is an
// integration failing like any other: the fallback B gets integration_failing; (2) heartbeat jobs
// that expire unsent (the workers held for three targets) count nothing against the integration,
// and the receiver alarms.
func TestHeartbeatHealth(t *testing.T) {
	t.Parallel()
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			p := newHBEnv(t, c, "")
			p.reserve(t, 1)
			gate := &claimGate{}
			s := p.start(t, replicaOpts{at: func(pt notify.HookPoint, _ *notify.HookInfo) bool {
				if pt == notify.HookClaimStart {
					gate.wait()
				}
				return true
			}})
			defer stopQuiet(s)
			p.fallback(t, s.addr)
			p.hbPoint(t, s.addr)
			p.hb.WaitArrival(t, time.Time{}, 90*time.Second)
			// (1) three failed sends.
			p.hb.SetStatus(http.StatusBadRequest)
			metaReceived(t, p.rc, "integration_failing", 5*time.Minute)
			p.hb.SetStatus(http.StatusOK)
			back := time.Now()
			p.hb.WaitArrival(t, back, 2*time.Minute)
			deadline := time.Now().Add(time.Minute)
			for storetest.QueryInt(t, p.db.SuperURL, `SELECT consecutive_failures FROM pipeline_integration_health h
				JOIN contact_points c ON c.id = h.contact_point_id WHERE c.uid = 'hb'`) != 0 {
				if time.Now().After(deadline) {
					t.Fatal("the run of failures did not reset after a delivery")
				}
				time.Sleep(time.Second)
			}
			// (2) the workers held for three targets: they expire unsent.
			gate.set(true)
			held := time.Now()
			time.Sleep(3*p.budget.P + 10*time.Second)
			if !p.hb.Alarmed(time.Now()) {
				t.Errorf("the receiver did not alarm (last arrival %v before)", time.Since(p.hb.Last()))
			}
			gate.set(false)
			deadline = time.Now().Add(time.Minute)
			for storetest.QueryInt(t, p.db.SuperURL, "SELECT count(*) FROM delivery_jobs WHERE send_at IS NOT NULL AND done_at IS NULL AND send_at < now()") != 0 {
				if time.Now().After(deadline) {
					t.Fatal("the overdue heartbeat jobs were not expired after the workers resumed")
				}
				time.Sleep(500 * time.Millisecond)
			}
			expired := storetest.QueryInt(t, p.db.SuperURL, `SELECT count(*) FROM delivery_jobs WHERE send_at IS NOT NULL AND status = 'expired'
				AND attempt = 0 AND send_at > $1`, held)
			if expired < 3 {
				t.Errorf("%d heartbeat jobs expired unsent, want at least 3", expired)
			}
			if n := storetest.QueryInt(t, p.db.SuperURL, `SELECT consecutive_failures FROM pipeline_integration_health h
				JOIN contact_points c ON c.id = h.contact_point_id WHERE c.uid = 'hb'`); n != 0 {
				t.Errorf("consecutive failures %d after unsent expiries, want 0 (unchanged)", n)
			}
		})
	}
}

// TestHeartbeatHealthyGaps (ALR-070): two replicas for 15 minutes, the first tick held 20 s, one
// tick dropped and one held 20 s: the first arrival comes by tick + 20 s + 2 s + W, then every gap
// is in [P − W, 60 s] and every target arrives once.
func TestHeartbeatHealthyGaps(t *testing.T) {
	t.Parallel()
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			p := newHBEnv(t, c, "")
			p.reserve(t, 2)
			hbFaults(t, p.db.SuperURL)
			a := p.start(t, replicaOpts{})
			defer stopQuiet(a)
			b := p.start(t, replicaOpts{})
			defer stopQuiet(b)
			holdCommits(t, p.db.SuperURL, 20*time.Second)
			created := time.Now()
			p.hbPoint(t, a.addr)
			first := p.hb.WaitArrival(t, time.Time{}, 2*time.Minute)
			// The first tick is dispatched as the point is discovered, held 20 s, then committed (a
			// failed commit is retried after 1 s, on a 500 ms pass).
			committed := firstCommit(t, p.db.SuperURL, 0, time.Minute)
			if lim := created.Add(20*time.Second + 2*time.Second); committed.After(lim) {
				t.Errorf("first commit %v after the point's creation, want ≤ the 20 s hold + 2 s", committed.Sub(created))
			}
			if lim := committed.Add(2*time.Second + p.budget.W); first.At.After(lim) {
				t.Errorf("first arrival %v after the first committed tick, want ≤ 2 s + W", first.At.Sub(committed))
			}
			start := time.Now()
			time.Sleep(5 * time.Minute)
			dropTick(t, p.db.SuperURL)
			time.Sleep(5 * time.Minute)
			holdCommits(t, p.db.SuperURL, 20*time.Second)
			time.Sleep(time.Until(start.Add(15 * time.Minute)))
			as := p.hb.Arrivals()
			checkGaps(t, "15 min", as, p.budget.P-p.budget.W, 60*time.Second)
			if len(as) < 15 {
				t.Errorf("%d arrivals in 15 min, want at least 15", len(as))
			}
			if n := storetest.QueryInt(t, p.db.SuperURL, `SELECT count(*) FROM (SELECT send_at, integration_uid FROM delivery_jobs
				WHERE send_at IS NOT NULL GROUP BY 1, 2 HAVING count(*) > 1) x`); n != 0 {
				t.Errorf("%d targets with more than one job", n)
			}
		})
	}
}

// TestHeartbeatOnlyOrgTakeover (heartbeat-only organisation): a cold start whose organisation has
// only the heartbeat point beats within tick + 2 s + W; after the leader is killed (SIGKILL) the
// first arrival after the new term answers the next scheduled target (at most P after the term's
// start) within that target + 2 s + W, and the heartbeat goes on (#645); no target and integration
// ever has two jobs.
func TestHeartbeatOnlyOrgTakeover(t *testing.T) {
	t.Parallel()
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			p := newHBEnv(t, c, "server:\n  listen: 127.0.0.1:0\n")
			p.reserve(t, 2)
			d := &leaseDB{db: p.db, cfg: p.cfg, env: p.env, s: storetest.OpenSession(t, p.db.SuperURL)}
			a := d.startPlain(t, p.childApp(t))
			holderA, _ := waitLeader(t, p.db.SuperURL, "", 30*time.Second)
			b := d.startPlain(t, p.childApp(t))
			p.hbPoint(t, a.addr(t, "listening"))
			first := p.hb.WaitArrival(t, time.Time{}, 90*time.Second)
			committed := firstCommit(t, p.db.SuperURL, 0, time.Minute)
			if lim := committed.Add(2*time.Second + p.budget.W); first.At.After(lim) {
				t.Errorf("first arrival %v after the first committed tick, want ≤ 2 s + W", first.At.Sub(committed))
			}
			for len(p.hb.Arrivals()) < 3 {
				time.Sleep(time.Second)
			}
			a.signal(t, syscall.SIGKILL)
			_, tokB := waitLeader(t, p.db.SuperURL, holderA, 40*time.Second)
			term := leaseStart(t, p.db.SuperURL)
			// The new leader continues the schedule (its first tick finds sched_at + P ahead): the
			// heartbeat goes on from its term start, whichever leader scheduled the target.
			firstCommit(t, p.db.SuperURL, tokB, time.Minute)
			own := p.hb.WaitArrival(t, term, 2*time.Minute)
			// The first arrival after the takeover answers the next target of the schedule the old
			// leader wrote (targets P apart, #645, ADR-0079): the test kills it just after an arrival, so
			// that target falls about P − 16 s ≈ 36 s after the new term's start, not within 30 s. The
			// bound is therefore that target + 2 s + W (the delivery poll's phase and the receiver's
			// transit, W), and the target itself is at most P after the term's start, so a stalled
			// schedule still fails. The target is the earliest job send_at after the last arrival
			// before the term.
			var before time.Time
			for _, a := range p.hb.Arrivals() {
				if a.At.Before(term) && a.At.After(before) {
					before = a.At
				}
			}
			target := pgTimeOf(t, p.db.SuperURL, "SELECT min(send_at) FROM delivery_jobs WHERE send_at > $1", before)
			if lim := term.Add(p.budget.P); target.After(lim) {
				t.Errorf("the next heartbeat target %v after the new term's start, want ≤ P (%v)", target.Sub(term), p.budget.P)
			}
			if lim := target.Add(2*time.Second + p.budget.W); own.At.After(lim) {
				t.Errorf("the first arrival after the new term %v after its target, want ≤ 2 s + W", own.At.Sub(target))
			}
			time.Sleep(2 * time.Minute)
			if as := p.hb.Between(own.At.Add(-time.Millisecond), time.Now()); notifytest.MaxGap(as) > 60*time.Second || len(as) < 2 {
				t.Errorf("after the takeover: %d arrivals, largest gap %v; want the heartbeat to go on, gaps ≤ 60 s", len(as), notifytest.MaxGap(as))
			}
			if n := storetest.QueryInt(t, p.db.SuperURL, `SELECT count(*) FROM (SELECT send_at, integration_uid FROM delivery_jobs
				WHERE send_at IS NOT NULL GROUP BY 1, 2 HAVING count(*) > 1) x`); n != 0 {
				t.Errorf("%d targets with more than one job", n)
			}
			_ = b
		})
	}
}

// startPlain starts a serve child process as a release runs (the real evaluator, no test work).
func (d *leaseDB) startPlain(t *testing.T, extra ...string) *replica {
	t.Helper()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(exe) //nolint:gosec // this test binary, re-executed as serve
	cmd.Env = append(append(os.Environ(), d.env...), append([]string{"DASH_ITEST_CHILD=serve-plain", "DASH_ITEST_CHILD_CONFIG=" + d.cfg}, extra...)...)
	r := &replica{cmd: cmd, stderr: &lockedBuffer{}, done: make(chan error, 1)}
	cmd.Stdout = r.stderr
	cmd.Stderr = r.stderr
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	go func() { r.done <- cmd.Wait() }()
	t.Cleanup(func() {
		_ = cmd.Process.Kill()
		err := <-r.done
		r.done <- err
		if t.Failed() {
			t.Logf("replica %d output (last 8 KiB):\n%s", cmd.Process.Pid, tail(r.stderr.String(), 8<<10))
		}
	})
	return r
}

// The deployment heartbeat's refs on the evaluators (Helm's heartbeat.receiverSecret, T19 §4.4).
func hbRefs(url, token string) []string {
	return []string{"PULSUS_DASH_ALERTING_HEARTBEAT_RECEIVER_URL_REF=env:DASH_HB_URL", "PULSUS_DASH_ALERTING_HEARTBEAT_RECEIVER_TOKEN_REF=env:DASH_HB_TOKEN",
		"DASH_HB_URL=" + url, "DASH_HB_TOKEN=" + token}
}

// TestDeploymentHeartbeatLifecycle (T19 §4.6, ALR-070): an API replica without refs (it never
// leads), two evaluator replicas with the refs, a worker replica. Configured: arrivals carry
// Bearer <token>, the first by the provisioning + 30 s + 2 s + W, gaps ≤ 60 s. Restarted without
// refs: arrivals continue, unconfigured. The operator's DELETE: none past DELETE + 65 s + W, the
// receiver alarms, the point stays deleted. Restarted with refs and a new token: restored, the new
// token, the first by the term start + 30 s + 2 s + W. The API replica reports every state from the
// leader's row.
func TestDeploymentHeartbeatLifecycle(t *testing.T) {
	t.Parallel()
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			p := newHBEnv(t, c, "")
			p.reserve(t, 4)
			api := p.start(t, replicaOpts{stall: stallFile(t, true)})
			defer stopQuiet(api)
			worker := p.start(t, replicaOpts{stall: stallFile(t, true)})
			defer stopQuiet(worker)
			url := p.hb.URL + "/deploy"
			e1 := p.start(t, replicaOpts{env: hbRefs(url, "tok-one-123456")})
			e2 := p.start(t, replicaOpts{env: hbRefs(url, "tok-one-123456")})
			d := waitDeployment(t, api.addr, "provisioned", time.Minute)
			if d.ContactPoint == nil || *d.ContactPoint != "dash-deployment-heartbeat" {
				t.Errorf("provisioned: contactPoint %v", d.ContactPoint)
			}
			prov := pgTimeOf(t, p.db.SuperURL, "SELECT max(at) FROM audit_events WHERE action = 'contact_point.create' AND resource_id = 'dash-deployment-heartbeat'")
			first := p.hb.WaitArrival(t, time.Time{}, 2*time.Minute)
			if first.Auth != "Bearer tok-one-123456" {
				t.Errorf("Authorization %q, want the configured token", first.Auth)
			}
			if lim := prov.Add(30*time.Second + 2*time.Second + p.budget.W); first.At.After(lim) {
				t.Errorf("first arrival %v after the provisioning, want ≤ 30 s + 2 s + W", first.At.Sub(prov))
			}
			time.Sleep(3 * time.Minute)
			checkGaps(t, "configured", p.hb.Arrivals(), 0, 60*time.Second)

			// Restarted without refs.
			stopQuiet(e1)
			stopQuiet(e2)
			restart := time.Now()
			e3 := p.start(t, replicaOpts{})
			e4 := p.start(t, replicaOpts{})
			d = waitDeployment(t, api.addr, "unconfigured", time.Minute)
			if d.ContactPoint == nil {
				t.Errorf("unconfigured with the point live: contactPoint null")
			}
			time.Sleep(2 * time.Minute)
			if as := p.hb.Between(restart, time.Now()); len(as) < 2 {
				t.Errorf("%d arrivals after the restart without refs, want the heartbeat to go on", len(as))
			}
			checkGaps(t, "unconfigured", p.hb.Arrivals(), 0, 60*time.Second)

			// The operator's DELETE.
			code, _, b := doAt(t, api.addr, "GET", "/api/dash/v1/alerting/contact-points/dash-deployment-heartbeat", nil)
			if code != 200 {
				t.Fatalf("GET the managed point: %d %s", code, b)
			}
			v := storetest.QueryString(t, p.db.SuperURL, "SELECT version::text FROM contact_points WHERE uid = 'dash-deployment-heartbeat'")
			deleted := time.Now()
			if code, _, b := doAt(t, api.addr, "DELETE", "/api/dash/v1/alerting/contact-points/dash-deployment-heartbeat", nil, "If-Match", `"`+v+`"`); code != 204 {
				t.Fatalf("DELETE the managed point: %d %s", code, b)
			}
			time.Sleep(65*time.Second + p.budget.W + 60*time.Second)
			if as := p.hb.Between(deleted.Add(65*time.Second+p.budget.W), time.Now()); len(as) != 0 {
				t.Errorf("%d arrivals past DELETE + 65 s + W", len(as))
			}
			if !p.hb.Alarmed(time.Now()) {
				t.Errorf("the receiver did not alarm after the DELETE")
			}
			if d := storetest.QueryString(t, p.db.SuperURL, "SELECT (deleted_at IS NOT NULL)::text FROM contact_points WHERE uid = 'dash-deployment-heartbeat'"); d != "true" {
				t.Errorf("the deleted point came back while unconfigured")
			}

			// Restarted with refs and a new token.
			stopQuiet(e3)
			stopQuiet(e4)
			e5 := p.start(t, replicaOpts{env: hbRefs(url, "tok-two-654321")})
			defer stopQuiet(e5)
			e6 := p.start(t, replicaOpts{env: hbRefs(url, "tok-two-654321")})
			defer stopQuiet(e6)
			_, _ = waitLeader(t, p.db.SuperURL, "", 40*time.Second)
			term := leaseStart(t, p.db.SuperURL)
			waitDeployment(t, api.addr, "provisioned", time.Minute)
			again := p.hb.WaitArrival(t, term, 2*time.Minute)
			if again.Auth != "Bearer tok-two-654321" {
				t.Errorf("Authorization %q after the restore, want the new token", again.Auth)
			}
			if lim := term.Add(30*time.Second + 2*time.Second + p.budget.W); again.At.After(lim) {
				t.Errorf("first arrival %v after the term start, want ≤ 30 s + 2 s + W", again.At.Sub(term))
			}
			if n := storetest.QueryInt(t, p.db.SuperURL, "SELECT count(*) FROM audit_events WHERE action = 'contact_point.restore' AND resource_id = 'dash-deployment-heartbeat'"); n != 1 {
				t.Errorf("%d restore audits, want 1", n)
			}
		})
	}
}

// TestDeploymentHeartbeatSplitConfig (#645 §3.8 authority): candidates A (URL 1), B (no refs) and
// C (URL 2) and an API replica without refs; A leads, then B, then C, each for 2.5 min with the
// re-check every 30 s. Only the leader writes (its token on the row and the audits): A creates
// once and stays stable, API provisioned; B writes nothing, the heartbeat goes on, API
// unconfigured with the point; C updates once at its term start, then stays stable.
func TestDeploymentHeartbeatSplitConfig(t *testing.T) {
	t.Parallel()
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			p := newHBEnv(t, c, "")
			p.reserve(t, 4)
			const every = 30 * time.Second
			const phase = 150 * time.Second
			api := p.start(t, replicaOpts{stall: stallFile(t, true)})
			defer stopQuiet(api)
			stallB, stallC := stallFile(t, true), stallFile(t, true)
			a := p.start(t, replicaOpts{env: hbRefs(p.hb.URL+"/one", "tok-a-1234567"), every: every})
			_, tokA := waitLeader(t, p.db.SuperURL, "", 30*time.Second)
			b := p.start(t, replicaOpts{stall: stallB, every: every})
			cc := p.start(t, replicaOpts{env: hbRefs(p.hb.URL+"/two", "tok-c-7654321"), stall: stallC, every: every})
			defer stopQuiet(cc)
			waitDeployment(t, api.addr, "provisioned", time.Minute)
			time.Sleep(phase)
			audits := func(action string) int64 {
				return storetest.QueryInt(t, p.db.SuperURL, "SELECT count(*) FROM audit_events WHERE action = $1 AND resource_id = 'dash-deployment-heartbeat'", action)
			}
			rowToken := func() int64 {
				n, _ := strconv.ParseInt(storetest.QueryString(t, p.db.SuperURL, "SELECT fencing::text FROM deployment_heartbeat"), 10, 64)
				return n
			}
			if audits("contact_point.create") != 1 || audits("contact_point.update") != 0 || rowToken() != tokA {
				t.Errorf("A: creates %d updates %d row token %d (A's %d), want one create by A", audits("contact_point.create"),
					audits("contact_point.update"), rowToken(), tokA)
			}
			if _, d := hbStatus(t, api.addr); d == nil || d.State != "provisioned" {
				t.Errorf("A: API reports %+v, want provisioned", d)
			}
			// B leads.
			setStall(t, stallB, false)
			stopQuiet(a)
			_, tokB := waitLeader(t, p.db.SuperURL, "", 40*time.Second)
			bStart := time.Now()
			d := waitDeployment(t, api.addr, "unconfigured", time.Minute)
			if d.ContactPoint == nil {
				t.Errorf("B: unconfigured without the point")
			}
			time.Sleep(phase)
			if audits("contact_point.create") != 1 || audits("contact_point.update") != 0 || rowToken() != tokB {
				t.Errorf("B: creates %d updates %d row token %d (B's %d), want no point write and B's report", audits("contact_point.create"),
					audits("contact_point.update"), rowToken(), tokB)
			}
			if as := p.hb.Between(bStart, time.Now()); len(as) < 2 {
				t.Errorf("B: %d arrivals, want the heartbeat to go on", len(as))
			}
			// C leads.
			setStall(t, stallC, false)
			stopQuiet(b)
			_, tokC := waitLeader(t, p.db.SuperURL, "", 40*time.Second)
			waitDeployment(t, api.addr, "provisioned", time.Minute)
			time.Sleep(phase)
			if audits("contact_point.update") != 1 || audits("contact_point.create") != 1 || rowToken() != tokC {
				t.Errorf("C: creates %d updates %d row token %d (C's %d), want one update by C, then stable", audits("contact_point.create"),
					audits("contact_point.update"), rowToken(), tokC)
			}
			if as := p.hb.Arrivals(); len(as) == 0 || as[len(as)-1].Path != "/two" || as[len(as)-1].Auth != "Bearer tok-c-7654321" {
				t.Errorf("C: the last arrival is not to C's receiver with C's token")
			}
		})
	}
}
