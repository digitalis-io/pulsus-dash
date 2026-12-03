//go:build itest

package main

import (
	"context"
	"encoding/json"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval/evaltest"
	"github.com/digitalis-io/pulsus-dash/server/internal/keyhash"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The process-level lease tests (plan #568 §5): each replica is this test binary re-executed as
// serve (child_itest_test.go). Takeover is measured on the test's monotonic clock by polling the
// committed job_leases row every 20 ms; commit order by row counts, never by timestamps.

const nilHolder = "00000000-0000-0000-0000-000000000000"

// replica is one serve child process.
type replica struct {
	cmd    *exec.Cmd
	stderr *lockedBuffer
	done   chan error
}

// leaseDB is a migrated database with lease_probe, the serve config and its environment.
type leaseDB struct {
	db  *storetest.TestDB
	cfg string
	env []string
	s   *storetest.Session
}

func newLeaseDB(t *testing.T, c storetest.Cluster) *leaseDB {
	t.Helper()
	db, cfg, env := migratedDB(t, c, "server:\n  listen: 127.0.0.1:0\n")
	storetest.Exec(t, db.SuperURL, "CREATE TABLE lease_probe (holder uuid NOT NULL, fencing bigint NOT NULL, seq bigint NOT NULL)")
	storetest.Exec(t, db.SuperURL, "GRANT SELECT, INSERT ON lease_probe TO pulsus_app")
	return &leaseDB{db: db, cfg: cfg, env: env, s: storetest.OpenSession(t, db.SuperURL)}
}

func (d *leaseDB) start(t *testing.T, extra ...string) *replica {
	t.Helper()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(exe) //nolint:gosec // this test binary, re-executed as serve
	cmd.Env = append(append(os.Environ(), d.env...), append([]string{"DASH_ITEST_CHILD=serve", "DASH_ITEST_CHILD_CONFIG=" + d.cfg}, extra...)...)
	r := &replica{cmd: cmd, stderr: &lockedBuffer{}, done: make(chan error, 1)}
	cmd.Stdout = r.stderr
	cmd.Stderr = r.stderr
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	go func() { r.done <- cmd.Wait() }()
	t.Cleanup(func() {
		_ = cmd.Process.Signal(syscall.SIGCONT)
		_ = cmd.Process.Kill()
		err := <-r.done
		r.done <- err
		if t.Failed() {
			t.Logf("replica %d output:\n%s", cmd.Process.Pid, r.stderr.String())
		}
	})
	return r
}

func (r *replica) signal(t *testing.T, s syscall.Signal) {
	t.Helper()
	if err := r.cmd.Process.Signal(s); err != nil {
		t.Fatal(err)
	}
}

// exitCode waits up to d for the process to exit.
func (r *replica) exitCode(t *testing.T, d time.Duration) int {
	t.Helper()
	select {
	case err := <-r.done:
		r.done <- err
		if err == nil {
			return 0
		}
		if ee, ok := err.(*exec.ExitError); ok {
			return ee.ExitCode()
		}
		t.Fatalf("wait: %v", err)
	case <-time.After(d):
		t.Fatalf("replica still running after %v", d)
	}
	return -1
}

// logged counts the replica's log lines with msg and every given substring.
func (r *replica) logged(msg string, subs ...string) int {
	n := 0
	for _, l := range strings.Split(r.stderr.String(), "\n") {
		if !strings.Contains(l, `"msg":"`+msg+`"`) {
			continue
		}
		ok := true
		for _, s := range subs {
			if !strings.Contains(l, s) {
				ok = false
			}
		}
		if ok {
			n++
		}
	}
	return n
}

func (r *replica) waitLog(t *testing.T, d time.Duration, msg string, subs ...string) {
	t.Helper()
	deadline := time.Now().Add(d)
	for r.logged(msg, subs...) == 0 {
		if time.Now().After(deadline) {
			t.Fatalf("no %s %v log after %v", msg, subs, d)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// lease reads the committed holder and token.
func (d *leaseDB) lease(t *testing.T) (string, int64) {
	t.Helper()
	rows, err := d.s.Rows("SELECT holder::text, fencing::text FROM job_leases WHERE job_key = 'alerting/leader'")
	if err != nil || len(rows) != 1 {
		t.Fatalf("lease row: %v %v", err, rows)
	}
	f, _ := strconv.ParseInt(rows[0][1], 10, 64)
	return rows[0][0], f
}

// waitLease polls the committed row every 20 ms until ok(holder, token), and returns the row and
// the time it took from since; it fails the test after limit.
func (d *leaseDB) waitLease(t *testing.T, since time.Time, limit time.Duration, ok func(string, int64) bool) (string, int64, time.Duration) {
	t.Helper()
	for {
		h, f := d.lease(t)
		el := time.Since(since)
		if ok(h, f) {
			return h, f, el
		}
		if el > limit {
			t.Fatalf("lease still held by %s (token %d) after %v", h, f, el)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func (d *leaseDB) count(t *testing.T, where string, args ...any) int {
	t.Helper()
	n, _ := strconv.Atoi(d.s.String("SELECT count(*)::text FROM lease_probe WHERE "+where, args...))
	return n
}

func (d *leaseDB) members(t *testing.T) []string {
	t.Helper()
	rows, err := d.s.Rows("SELECT instance::text FROM members ORDER BY started_at")
	if err != nil {
		t.Fatal(err)
	}
	var out []string
	for _, r := range rows {
		out = append(out, r[0])
	}
	return out
}

// leaderUp starts A and waits until it leads and has written a probe row; it returns A's holder
// id and token.
func (d *leaseDB) leaderUp(t *testing.T, extra ...string) (*replica, string, int64) {
	t.Helper()
	a := d.start(t, extra...)
	h, f, _ := d.waitLease(t, time.Now(), 10*time.Second, func(h string, _ int64) bool { return h != nilHolder })
	deadline := time.Now().Add(10 * time.Second)
	for d.count(t, "fencing = $1", f) == 0 {
		if time.Now().After(deadline) {
			t.Fatal("the leader wrote no probe row")
		}
		time.Sleep(20 * time.Millisecond)
	}
	return a, h, f
}

// standbyUp starts B and waits for its members row; it returns B's instance id.
func (d *leaseDB) standbyUp(t *testing.T, leader string, extra ...string) (*replica, string) {
	t.Helper()
	b := d.start(t, extra...)
	deadline := time.Now().Add(10 * time.Second)
	for {
		for _, m := range d.members(t) {
			if m != leader {
				time.Sleep(300 * time.Millisecond) // its lease loop and LISTEN are up
				return b, m
			}
		}
		if time.Now().After(deadline) {
			t.Fatal("the standby never wrote its members row")
		}
		time.Sleep(20 * time.Millisecond)
	}
}

// TestLeaseFencingPaused is itest:lease-fencing (ENT-029, T16-006): A paused 20 s; B leads with
// f + 1 within 17 s; A, resumed, commits nothing more and stops leading.
func TestLeaseFencingPaused(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			d := newLeaseDB(t, c)
			a, ha, f := d.leaderUp(t)
			_, hb := d.standbyUp(t, ha)
			t0 := time.Now()
			a.signal(t, syscall.SIGSTOP)
			_, _, el := d.waitLease(t, t0, 17*time.Second, func(h string, tok int64) bool { return h == hb && tok == f+1 })
			nf := d.count(t, "fencing = $1", f)
			t.Logf("B led after %v; %d rows with token %d", el, nf, f)
			time.Sleep(time.Until(t0.Add(20 * time.Second)))
			a.signal(t, syscall.SIGCONT)
			deadline := time.Now().Add(5 * time.Second)
			for a.logged("alerting_leadership", `"reason":"lost"`)+a.logged("alerting_leadership", `"reason":"fenced"`) == 0 {
				if time.Now().After(deadline) {
					t.Fatal("A did not step down (lost or fenced) within 5 s of SIGCONT")
				}
				time.Sleep(20 * time.Millisecond)
			}
			nb := d.count(t, "fencing = $1", f+1)
			time.Sleep(5 * time.Second)
			if n := d.count(t, "fencing = $1", f); n != nf {
				t.Errorf("%d rows with A's token after its resume, want %d", n, nf)
			}
			if n := d.count(t, "fencing = $1", f+1); n <= nb {
				t.Errorf("B's rows did not grow (%d then %d)", nb, n)
			}
		})
	}
}

// TestLeaseGracefulHandover is itest:lease-graceful-handover (T19-008, ADR-0073 §9): SIGTERM while
// A's pass holds a fenced transaction; B leads within 2 s; the held transaction rolls back.
func TestLeaseGracefulHandover(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			d := newLeaseDB(t, c)
			a, ha, f := d.leaderUp(t, "DASH_ITEST_PROBE_HOLD=1500ms")
			_, hb := d.standbyUp(t, ha)
			deadline := time.Now().Add(10 * time.Second)
			for d.s.String(`SELECT count(*)::text FROM pg_locks l JOIN pg_stat_activity s ON s.pid = l.pid
				WHERE l.relation = 'job_leases'::regclass AND l.mode = 'RowShareLock' AND l.granted
				AND s.datname = $1 AND now() - s.xact_start < interval '300 milliseconds'`, d.db.Name) == "0" {
				if time.Now().After(deadline) {
					t.Fatal("A never held the guard's share lock")
				}
				time.Sleep(5 * time.Millisecond)
			}
			nf := d.count(t, "fencing = $1", f)
			t0 := time.Now()
			a.signal(t, syscall.SIGTERM)
			_, _, el := d.waitLease(t, t0, 2*time.Second, func(h string, _ int64) bool { return h == hb })
			t.Logf("B led %v after SIGTERM", el)
			if code := a.exitCode(t, 20*time.Second); code != 0 {
				t.Errorf("A exit %d, want 0", code)
			}
			if n := d.count(t, "fencing = $1", f); n != nf {
				t.Errorf("%d rows with A's token, want %d (the held transaction rolled back)", n, nf)
			}
			if a.logged("alerting_leadership", `"reason":"released"`) != 1 {
				t.Error("A did not log reason released")
			}
			for _, m := range d.members(t) {
				if m == ha {
					t.Error("A's members row is still there")
				}
			}
		})
	}
}

// TestSingleReplicaCrashRestart (ADR-0073 §10): after a crash the restarted process leads within
// ttl + 1 s of the last renewal it can see, at worst-case jitter.
func TestSingleReplicaCrashRestart(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			d := newLeaseDB(t, c)
			start := time.Now()
			a, ha, f := d.leaderUp(t)
			if el := time.Since(start); el > 5*time.Second {
				t.Errorf("A led after %v, want ≤ 5s", el)
			}
			first := d.s.String("SELECT renewed_at::text FROM job_leases WHERE job_key = 'alerting/leader'")
			deadline := time.Now().Add(10 * time.Second)
			for d.s.String("SELECT renewed_at::text FROM job_leases WHERE job_key = 'alerting/leader'") == first {
				if time.Now().After(deadline) {
					t.Fatal("A never renewed")
				}
				time.Sleep(20 * time.Millisecond)
			}
			t1 := time.Now()
			a.signal(t, syscall.SIGKILL)
			d.start(t, "DASH_ITEST_LEASE_RAND_MAX=1")
			h, tok, el := d.waitLease(t, t1, 16*time.Second, func(h string, _ int64) bool { return h != ha && h != nilHolder })
			if tok != f+1 {
				t.Errorf("A′ token %d, want %d", tok, f+1)
			}
			t.Logf("A′ (%s) led %v after the kill", h, el)
		})
	}
}

// TestHandoverWithStalledLeaseLoop (§4.3): a stalled clock sampler does not hold the release back.
func TestHandoverWithStalledLeaseLoop(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			d := newLeaseDB(t, c)
			a, ha, _ := d.leaderUp(t, "DASH_ITEST_LEASE_STALL=sample")
			a.waitLog(t, 10*time.Second, "itest_stalled")
			_, hb := d.standbyUp(t, ha)
			t0 := time.Now()
			a.signal(t, syscall.SIGTERM)
			d.waitLease(t, t0, 2*time.Second, func(h string, _ int64) bool { return h == hb })
			if code := a.exitCode(t, 20*time.Second); code != 0 {
				t.Errorf("A exit %d, want 0", code)
			}
			if a.logged("alerting_leadership", `"reason":"released"`) != 1 {
				t.Error("A did not log reason released")
			}
		})
	}
}

// TestHandoverWithStandbyAcquireBlocked (§4.3): the NOTIFY preempts a standby attempt in flight.
func TestHandoverWithStandbyAcquireBlocked(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			d := newLeaseDB(t, c)
			a, ha, _ := d.leaderUp(t)
			file := filepath.Join(t.TempDir(), "stall")
			b, hb := d.standbyUp(t, ha, "DASH_ITEST_LEASE_STALL=acquire", "DASH_ITEST_STALL_FILE="+file)
			if err := os.WriteFile(file, nil, 0o600); err != nil {
				t.Fatal(err)
			}
			b.waitLog(t, 10*time.Second, "itest_stalled")
			t0 := time.Now()
			a.signal(t, syscall.SIGTERM)
			d.waitLease(t, t0, 2*time.Second, func(h string, _ int64) bool { return h == hb })
			b.waitLog(t, 2*time.Second, "itest_stall_ended")
			for _, l := range strings.Split(b.stderr.String(), "\n") {
				if !strings.Contains(l, `"msg":"itest_stall_ended"`) {
					continue
				}
				i := strings.Index(l, `"elapsed_ms":`)
				ms, _ := strconv.Atoi(strings.TrimRight(l[i+len(`"elapsed_ms":`):], "}"))
				if ms >= 500 {
					t.Errorf("the stalled attempt ended after %d ms, want < 500 (preempted by the NOTIFY)", ms)
				}
			}
		})
	}
}

// TestServeFiringReachesWebhook (#601 acceptance): serve with a KEK and a query source whose every
// rule fires; a default contact point and a rule created through the API: the evaluator, the
// dispatcher on the leader and the delivery worker bring one POST to the webhook within 30 s.
func TestServeFiringReachesWebhook(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db, _, _ := migratedDB(t, c, "")
			org := storetest.QueryString(t, db.SuperURL, "SELECT bootstrap_org_id::text FROM install_state")
			kek, _ := kekFile(t, t.TempDir(), "kek")
			rc := notifytest.NewReceiver(t)
			cfg, env := dbConfig(t, db, seedYAML+"kek:\n  provider: file\n  key_ref: file:"+kek+"\n"+
				"egress:\n  allow_http: true\n  exceptions: [{org: "+org+", cidr: 127.0.0.0/8}]\n")
			env = append(env, deliveryOn)
			src := &evaltest.FakeSource{Fn: func(*eval.Rule, time.Time) (eval.Answer, error) {
				return eval.Answer{Series: []eval.Series{{Labels: []keyhash.Label{{Name: "job", Value: "api"}}, Value: 1}}}, nil
			}}
			ln, err := net.Listen("tcp", "127.0.0.1:0")
			if err != nil {
				t.Fatal(err)
			}
			ctx, cancel := context.WithCancel(context.Background())
			s := &served{cancel: cancel, ready: make(chan string, 1), done: make(chan int, 1), stdout: &lockedBuffer{}, stderr: &lockedBuffer{}}
			go func() {
				s.done <- run(ctx, runEnv{Args: []string{"serve", "--api-only", "--config", cfg}, Environ: env, Stdout: s.stdout, Stderr: s.stderr,
					Listener: ln, Ready: s.ready, QuerySource: src})
			}()
			t.Cleanup(func() {
				cancel()
				_ = ln.Close()
			})
			s.waitReady(t)
			defer s.stop(t)
			cp := []byte(`{"name":"cp-a","isDefault":true,"delivery":{"retries":2,"timeoutSeconds":5,"sendResolved":true},
				"integrations":[{"uid":"hook","kind":"webhook","settings":{"url":{"value":"` + rc.URL + `/hook"}}}]}`)
			if code, _, b := do(t, s, "POST", "/api/dash/v1/alerting/contact-points", cp); code != 201 {
				t.Fatalf("create contact point = %d %s", code, b)
			}
			rule := []byte(`{"spec":{"title":"API up","ownerTeam":"sre","kind":"threshold",
				"queries":[{"ref":"A","lang":"promql","text":"up"}],
				"condition":{"type":"threshold","ref":"A","op":"above","value":0.5},"interval":"30s","for":"0","severity":"SEV2"}}`)
			start := time.Now()
			if code, _, b := do(t, s, "POST", "/api/dash/v1/alerting/rules", rule); code != 201 {
				t.Fatalf("create rule = %d %s", code, b)
			}
			ps := rc.Wait(t, 1, 30*time.Second)
			t.Logf("first POST %v after the rule was created", ps[0].At.Sub(start))
			var body map[string]any
			if err := json.Unmarshal(ps[0].Body, &body); err != nil || body["notificationReason"] != "first" || body["status"] != "firing" {
				t.Errorf("POST %s (%v), want a first firing notification", ps[0].Body, err)
			}
		})
	}
}
