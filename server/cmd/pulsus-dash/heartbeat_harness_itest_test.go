//go:build itest

package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/lease"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The heartbeat's process-level itests (#645 §5): serve runs in-process (or as child processes
// where a kill is needed) with the delivery poll at 2 s (E 3.4 s, W 8.4 s, P 51.6 s) and the fake
// heartbeat receiver, whose transit delay is 0–4 s. Bounds are checked on the test's clock.

// hbPollEnv sets the delivery poll of the itests' budget.
const hbPollEnv = "PULSUS_DASH_ALERTING_DELIVERY_POLL=2s"

// hbEnv is a pipelineEnv with the heartbeat receiver.
type hbEnv struct {
	*pipelineEnv
	hb     *notifytest.HeartbeatReceiver
	budget core.HeartbeatBudget
	// replicas numbers the replicas started: replica n's pools carry application_name hb<n> and
	// hb<n>-lease, so pg_stat_activity attributes each connection (#739).
	replicas atomic.Int32
	// The connection budget (conns_itest_test.go): the cluster, the replicas reserved (0: the
	// test reserved none and is not admitted), the live replicas and the sampled peaks.
	cluster  string
	reserved int
	live     atomic.Int64
	conns    *connPeaks
}

func newHBEnv(t *testing.T, c storetest.Cluster, extra string) *hbEnv {
	t.Helper()
	p := newPipelineEnv(t, c, extra)
	p.env = append(p.env, hbPollEnv)
	return &hbEnv{pipelineEnv: p, hb: notifytest.NewHeartbeatReceiver(t, 4*time.Second), budget: core.NewHeartbeatBudget(2 * time.Second),
		cluster: c.Name}
}

// replicaOpts are one in-process replica's differences: extra environment, the app (and lease)
// URL (a proxy's), a stall file (every acquire stalls while it exists: the replica never leads),
// a worker hook and the deployment heartbeat's re-check interval.
type replicaOpts struct {
	env    []string
	appURL string
	stall  string
	at     func(notify.HookPoint, *notify.HookInfo) bool
	every  time.Duration
}

// start runs one replica in-process.
func (p *hbEnv) start(t *testing.T, o replicaOpts) *served {
	t.Helper()
	env := slices.Clone(p.env)
	appURL := o.appURL
	if appURL == "" {
		appURL = p.db.AppURL
	}
	env = slices.DeleteFunc(env, func(v string) bool { return strings.HasPrefix(v, "PG_APP=") })
	env = append(env, "PG_APP="+withAppName(t, appURL, fmt.Sprintf("hb%d", p.replicas.Add(1))))
	env = append(env, o.env...)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	s := &served{cancel: cancel, ready: make(chan string, 1), done: make(chan int, 1), stdout: &lockedBuffer{}, stderr: &lockedBuffer{}}
	re := runEnv{Args: []string{"serve", "--api-only", "--config", p.cfg}, Environ: env, Stdout: s.stdout, Stderr: s.stderr,
		Listener: ln, Ready: s.ready, QuerySource: firing(), HeartbeatEvery: o.every}
	if o.stall != "" {
		re.LeaseStore = func(st lease.Store) lease.Store { return &stallStore{Store: st, mode: "acquire-all", file: o.stall} }
	}
	if o.at != nil {
		re.NotifyHooks = func(n *notify.Options) { notify.SetHooks(n, o.at, nil) }
	}
	admitted := p.reserved > 0
	if admitted {
		p.admit(t)
	}
	go func() {
		code := run(ctx, re)
		if admitted {
			p.live.Add(-1)
		}
		s.done <- code
	}()
	t.Cleanup(func() {
		cancel()
		_ = ln.Close()
		select {
		case <-s.done:
		case <-time.After(20 * time.Second):
		}
	})
	s.waitReady(t)
	t.Cleanup(func() {
		if t.Failed() {
			t.Logf("replica %s output (last 8 KiB):\n%s", s.addr, tail(s.stderr.String(), 8<<10))
		}
	})
	return s
}

// childApp returns the PG_APP entry for a serve child process of this test: the next replica
// name hb<n>, so the connection sampler budget-checks the child like an in-process replica.
func (p *hbEnv) childApp(t *testing.T) string {
	t.Helper()
	return "PG_APP=" + withAppName(t, p.db.AppURL, fmt.Sprintf("hb%d", p.replicas.Add(1)))
}

// withAppName returns the Postgres URL u with application_name set to name.
func withAppName(t *testing.T, u, name string) string {
	t.Helper()
	pu, err := url.Parse(u)
	if err != nil {
		t.Fatalf("app URL does not parse")
	}
	q := pu.Query()
	q.Set("application_name", name)
	pu.RawQuery = q.Encode()
	return pu.String()
}

func tail(s string, n int) string {
	if len(s) > n {
		return s[len(s)-n:]
	}
	return s
}

// stopQuiet cancels a replica and waits up to 20 s, whatever its exit code.
func stopQuiet(s *served) {
	s.cancel()
	select {
	case code := <-s.done:
		s.done <- code
	case <-time.After(20 * time.Second):
	}
}

// stallFile returns a path whose existence stalls a replica's acquires; created now when on.
func stallFile(t *testing.T, on bool) string {
	t.Helper()
	f := filepath.Join(t.TempDir(), "stall")
	if on {
		if err := os.WriteFile(f, nil, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	return f
}

func setStall(t *testing.T, f string, on bool) {
	t.Helper()
	if on {
		if err := os.WriteFile(f, nil, 0o600); err != nil {
			t.Fatal(err)
		}
		return
	}
	if err := os.Remove(f); err != nil && !os.IsNotExist(err) {
		t.Fatal(err)
	}
}

// hbPoint creates the organisation's heartbeat contact point "hb" through the API: webhook
// integrations named uids posting to the receiver's path /<uid>, a 5 s timeout.
func (p *hbEnv) hbPoint(t *testing.T, addr string, uids ...string) {
	t.Helper()
	if len(uids) == 0 {
		uids = []string{"hook"}
	}
	var integs []string
	for _, u := range uids {
		integs = append(integs, `{"uid":"`+u+`","kind":"webhook","settings":{"url":{"value":"`+p.hb.URL+`/`+u+`"}}}`)
	}
	body := []byte(`{"uid":"hb","name":"Heartbeat","isHeartbeat":true,"delivery":{"retries":2,"timeoutSeconds":5,"sendResolved":true},
		"integrations":[` + strings.Join(integs, ",") + `]}`)
	if code, _, b := doAt(t, addr, "POST", "/api/dash/v1/alerting/contact-points", body); code != 201 {
		t.Fatalf("create the heartbeat point: %d %s", code, b)
	}
}

// heartbeatJSON is pipeline.heartbeat and pipeline.deploymentHeartbeat of the status route.
type heartbeatJSON struct {
	ContactPoint   string  `json:"contactPoint"`
	Usable         bool    `json:"usable"`
	LastTickAt     *int64  `json:"lastTickAt"`
	LastEnqueuedAt *int64  `json:"lastEnqueuedAt"`
	NextSendAt     *int64  `json:"nextSendAt"`
	Blocked        *string `json:"blocked"`
}

type deploymentJSON struct {
	State        string  `json:"state"`
	Reason       *string `json:"reason"`
	ReportedAt   int64   `json:"reportedAt"`
	ContactPoint *string `json:"contactPoint"`
}

// hbStatus reads the replica's pipeline.heartbeat and pipeline.deploymentHeartbeat.
func hbStatus(t *testing.T, addr string) (*heartbeatJSON, *deploymentJSON) {
	t.Helper()
	code, b := httpGet(t, "http://"+addr+"/api/dash/v1/alerting/status")
	var st struct {
		Pipeline struct {
			Heartbeat           *heartbeatJSON  `json:"heartbeat"`
			DeploymentHeartbeat *deploymentJSON `json:"deploymentHeartbeat"`
		} `json:"pipeline"`
	}
	if code != 200 || json.Unmarshal(b, &st) != nil {
		t.Fatalf("status %d %s", code, b)
	}
	return st.Pipeline.Heartbeat, st.Pipeline.DeploymentHeartbeat
}

// waitDeployment polls the replica's status until the deployment heartbeat is in state.
func waitDeployment(t *testing.T, addr, state string, within time.Duration) *deploymentJSON {
	t.Helper()
	deadline := time.Now().Add(within)
	for {
		_, d := hbStatus(t, addr)
		if d != nil && d.State == state {
			return d
		}
		if time.Now().After(deadline) {
			t.Fatalf("deployment heartbeat %+v after %v, want %s", d, within, state)
		}
		time.Sleep(500 * time.Millisecond)
	}
}

// checkGaps fails unless every gap between successive arrivals is in [lo, hi] and no target
// arrived twice.
func checkGaps(t *testing.T, what string, as []notifytest.Arrival, lo, hi time.Duration) {
	t.Helper()
	for i := 1; i < len(as); i++ {
		if g := as[i].At.Sub(as[i-1].At); g < lo || g > hi {
			t.Errorf("%s: gap %v between arrivals %d and %d (targets %v, %v), want in [%v, %v]", what, g, i-1, i,
				as[i-1].Target.Format("15:04:05.000"), as[i].Target.Format("15:04:05.000"), lo, hi)
		}
	}
	seen := map[string]int{}
	for _, a := range as {
		k := a.Path + " " + a.Target.String() // one arrival per target and integration
		if seen[k]++; seen[k] == 2 {
			t.Errorf("%s: target %v arrived twice at %s", what, a.Target, a.Path)
		}
	}
}

// pgProxy forwards TCP to Postgres for some replicas; down drops every connection and refuses new
// ones (Postgres gone, or a process cut off), up accepts again.
type pgProxy struct {
	url   string
	mu    sync.Mutex
	down  bool
	conns map[net.Conn]net.Conn
}

func newPGProxy(t *testing.T, target string) *pgProxy {
	t.Helper()
	u, err := url.Parse(target)
	if err != nil {
		t.Fatal(err)
	}
	upstream := u.Host
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	u.Host = ln.Addr().String()
	p := &pgProxy{url: u.String(), conns: map[net.Conn]net.Conn{}}
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			p.mu.Lock()
			down := p.down
			p.mu.Unlock()
			if down {
				_ = c.Close()
				continue
			}
			up, err := net.Dial("tcp", upstream)
			if err != nil {
				_ = c.Close()
				continue
			}
			p.mu.Lock()
			p.conns[c] = up
			p.mu.Unlock()
			go func() { _, _ = io.Copy(up, c); _ = up.Close(); _ = c.Close() }()
			go func() { _, _ = io.Copy(c, up); _ = up.Close(); _ = c.Close() }()
		}
	}()
	t.Cleanup(func() { _ = ln.Close(); p.setDown(true) })
	return p
}

func (p *pgProxy) setDown(on bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.down = on
	if on {
		for c, u := range p.conns {
			_ = c.Close()
			_ = u.Close()
			delete(p.conns, c)
		}
	}
}

// claimGate blocks a worker's claims while closed (a stopped worker): its hook at HookClaimStart.
type claimGate struct {
	mu     sync.Mutex
	closed bool
}

func (g *claimGate) set(closed bool) {
	g.mu.Lock()
	g.closed = closed
	g.mu.Unlock()
}

func (g *claimGate) wait() {
	for {
		g.mu.Lock()
		c := g.closed
		g.mu.Unlock()
		if !c {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
}

// hbFaults installs the DB-level faults of a heartbeat commit (superuser SQL): while hold_until is
// ahead every heartbeat event insert fails (a held or blocked commit, retried by the evaluator);
// while drops > 0 one insert is silently skipped (a lost tick).
func hbFaults(t *testing.T, superURL string) {
	t.Helper()
	storetest.Exec(t, superURL, "CREATE TABLE hb_fault (hold_until timestamptz, drops int NOT NULL DEFAULT 0)")
	storetest.Exec(t, superURL, "INSERT INTO hb_fault VALUES (NULL, 0)")
	storetest.Exec(t, superURL, `CREATE FUNCTION hb_fault_fn() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$
		DECLARE f hb_fault;
		BEGIN
		  SELECT * INTO f FROM hb_fault;
		  IF f.hold_until IS NOT NULL AND f.hold_until > clock_timestamp() THEN
		    RAISE EXCEPTION 'itest: heartbeat commit held';
		  END IF;
		  IF f.drops > 0 THEN
		    UPDATE hb_fault SET drops = drops - 1;
		    RETURN NULL;
		  END IF;
		  RETURN NEW;
		END $$`)
	storetest.Exec(t, superURL, "CREATE TRIGGER hb_fault BEFORE INSERT ON alert_events FOR EACH ROW WHEN (NEW.kind = 'heartbeat') EXECUTE FUNCTION hb_fault_fn()")
}

// holdCommits makes every heartbeat commit fail for d (0: until released with 0 again... use a
// negative d to release).
func holdCommits(t *testing.T, superURL string, d time.Duration) {
	t.Helper()
	if d <= 0 {
		storetest.Exec(t, superURL, "UPDATE hb_fault SET hold_until = NULL")
		return
	}
	storetest.Exec(t, superURL, "UPDATE hb_fault SET hold_until = clock_timestamp() + $1::interval", strconv.FormatInt(d.Milliseconds(), 10)+" milliseconds")
}

// dropTick makes the next heartbeat commit insert nothing.
func dropTick(t *testing.T, superURL string) {
	t.Helper()
	storetest.Exec(t, superURL, "UPDATE hb_fault SET drops = 1")
}

// firstCommit is when the first heartbeat event fenced by a token of at least minToken was
// committed (its visible_at, stamped just before COMMIT), waiting up to within.
func firstCommit(t *testing.T, superURL string, minToken int64, within time.Duration) time.Time {
	t.Helper()
	deadline := time.Now().Add(within)
	for storetest.QueryInt(t, superURL, "SELECT count(*) FROM alert_events WHERE kind = 'heartbeat' AND fencing >= $1 AND visible_at IS NOT NULL", minToken) == 0 {
		if time.Now().After(deadline) {
			t.Fatalf("no heartbeat event of token ≥ %d within %v", minToken, within)
		}
		time.Sleep(100 * time.Millisecond)
	}
	return pgTimeOf(t, superURL, "SELECT min(visible_at) FROM alert_events WHERE kind = 'heartbeat' AND fencing >= $1", minToken)
}

// leaseStart is the current term's acquired_at on the test's clock (Postgres's, same host).
func leaseStart(t *testing.T, superURL string) time.Time {
	t.Helper()
	return pgTimeOf(t, superURL, "SELECT acquired_at FROM job_leases WHERE job_key = 'alerting/leader'")
}

// waitLeader waits until the lease is held by a holder other than not (any when "") and returns
// its token.
func waitLeader(t *testing.T, superURL, not string, within time.Duration) (string, int64) {
	t.Helper()
	deadline := time.Now().Add(within)
	for {
		r := storetest.QueryRows(t, superURL, "SELECT holder::text, fencing::text, (expires_at > now())::text FROM job_leases WHERE job_key = 'alerting/leader'")
		if len(r) == 1 && r[0][2] == "true" && r[0][0] != nilHolder && r[0][0] != not {
			n, _ := strconv.ParseInt(r[0][1], 10, 64)
			return r[0][0], n
		}
		if time.Now().After(deadline) {
			t.Fatalf("no new leader after %v", within)
		}
		time.Sleep(100 * time.Millisecond)
	}
}

var _ = eval.QuerySource(nil)
