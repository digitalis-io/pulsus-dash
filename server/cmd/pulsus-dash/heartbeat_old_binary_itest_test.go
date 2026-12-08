//go:build itest

package main

import (
	"context"
	"math/rand/v2"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// heartbeatMigration is the schema version that added the heartbeat (#645).
const heartbeatMigration = 20

// startOldHB runs the previous release's serve on the env's configuration, its pool on appURL
// ("" = the database's), and returns its address and a stop.
func startOldHB(t *testing.T, bin string, p *hbEnv, appURL string) (string, func()) {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := ln.Addr().String()
	_ = ln.Close()
	env := slices.DeleteFunc(slices.Clone(p.env), func(v string) bool { return v == deliveryOff || v == hbPollEnv })
	if appURL != "" {
		env = slices.DeleteFunc(env, func(v string) bool { return strings.HasPrefix(v, "PG_APP=") })
		env = append(env, "PG_APP="+appURL)
	}
	env = append(env, "PULSUS_DASH_SERVER_LISTEN="+addr, "PULSUS_DASH_ALERTING_DELIVERY_POLL=200ms")
	ctx, cancel := context.WithCancel(context.Background())
	cmd := exec.CommandContext(ctx, bin, "serve", "--api-only", "--config", p.cfg) //nolint:gosec // the test's own build of the previous release
	cmd.Env = env
	var out lockedBuffer
	cmd.Stdout, cmd.Stderr = &out, &out
	if err := cmd.Start(); err != nil {
		cancel()
		t.Fatalf("start the previous release: %v", err)
	}
	var once sync.Once
	stop := func() {
		once.Do(func() {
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
		})
	}
	t.Cleanup(stop)
	t.Cleanup(func() {
		if t.Failed() {
			t.Logf("previous release output (last 8 KiB):\n%s", tail(out.String(), 8<<10))
		}
	})
	c := http.Client{Timeout: 2 * time.Second}
	deadline := time.Now().Add(60 * time.Second)
	for {
		resp, err := c.Get("http://" + addr + "/readyz")
		if err == nil {
			_ = resp.Body.Close()
			if resp.StatusCode == http.StatusOK {
				return addr, stop
			}
		}
		if time.Now().After(deadline) {
			t.Fatalf("the previous release is not ready after 60 s; output %q", tail(out.String(), 4<<10))
		}
		time.Sleep(100 * time.Millisecond)
	}
}

// watchdogPosts counts the receiver's posts carrying the Watchdog alert.
func watchdogPosts(p *pipelineEnv) int {
	n := 0
	for _, x := range p.rc.Posts() {
		if strings.Contains(string(x.Body), `"Watchdog"`) {
			n++
		}
	}
	return n
}

// TestHeartbeatOldBinaryRoll (#645 §4.4, mixed-version roll): with a live, due schedule the
// previous release leads for 3 min (this release's workers running), first under the default
// route (D), then routed to P. Neither D nor P gets a heartbeat, the state row is unchanged and no
// group is made. With L the last tick before and R the first fresh tick after the hand-back: the
// targets up to L + 65 s arrive once, none in (L + 65 s + W, R), the schedule resumes by R + 2 s +
// W with gaps ≤ 60 s and no target twice.
func TestHeartbeatOldBinaryRoll(t *testing.T) {
	bin := oldBinary(t)
	if oldSchema(t) >= heartbeatMigration {
		t.Skip("the heartbeat roll needs a previous release before migration 20")
	}
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			p := newHBEnv(t, c, "")
			n1 := p.start(t, replicaOpts{})
			stall := stallFile(t, true)
			n2 := p.start(t, replicaOpts{stall: stall})
			defer stopQuiet(n2)
			_, tokN := waitLeader(t, p.db.SuperURL, "", 30*time.Second)
			// D: the default contact point (version 0's receiver), P: the routed one.
			for _, cp := range []string{"d", "p"} {
				def := "false"
				if cp == "d" {
					def = "true"
				}
				body := []byte(`{"uid":"` + cp + `","name":"` + cp + `","isDefault":` + def + `,"delivery":{"retries":2,"timeoutSeconds":5,"sendResolved":true},
					"integrations":[{"uid":"hook","kind":"webhook","settings":{"url":{"value":"` + p.rc.URL + `/` + cp + `"}}}]}`)
				if code, _, b := doAt(t, n1.addr, "POST", "/api/dash/v1/alerting/contact-points", body); code != 201 {
					t.Fatalf("create %s: %d %s", cp, code, b)
				}
			}
			p.hbPoint(t, n1.addr)
			for len(p.hb.Arrivals()) < 2 {
				time.Sleep(time.Second)
			}
			stopQuiet(n1)
			oldAddr, stopOld := startOldHB(t, bin, p, "")
			_, tokOld := waitLeader(t, p.db.SuperURL, "", 40*time.Second)
			if tokOld <= tokN {
				t.Fatalf("the previous release is not leading (token %d after %d)", tokOld, tokN)
			}
			lMs := storetest.QueryString(t, p.db.SuperURL, "SELECT max(body->>'t') FROM alert_events WHERE kind = 'heartbeat' AND fencing <= $1", tokN)
			L, _ := time.Parse(time.RFC3339Nano, lMs)
			state0 := storetest.QueryString(t, p.db.SuperURL, "SELECT row_to_json(s)::text FROM heartbeat_state s")
			time.Sleep(90 * time.Second)
			if code, _, b := doAt(t, oldAddr, "PUT", "/api/dash/v1/alerting/notification-policy", []byte(`{"receiver":"p","routes":[]}`), "If-Match", `"0"`); code != 200 {
				t.Fatalf("route to P on the previous release: %d %s", code, b)
			}
			time.Sleep(90 * time.Second)
			if n := watchdogPosts(p.pipelineEnv); n != 0 {
				t.Errorf("D or P got %d heartbeat notifications", n)
			}
			if s := storetest.QueryString(t, p.db.SuperURL, "SELECT row_to_json(s)::text FROM heartbeat_state s"); s != state0 {
				t.Errorf("heartbeat_state changed while the previous release led:\n%s\n%s", state0, s)
			}
			if n := storetest.QueryInt(t, p.db.SuperURL, "SELECT count(*) FROM notify_groups WHERE route_id = '@heartbeat' OR group_key = '@heartbeat'"); n != 0 {
				t.Errorf("%d @heartbeat groups", n)
			}
			// The hand-back.
			setStall(t, stall, false)
			stopOld()
			_, tokBack := waitLeader(t, p.db.SuperURL, "", 40*time.Second)
			deadline := time.Now().Add(90 * time.Second)
			var R time.Time
			for R.IsZero() {
				if s := storetest.QueryString(t, p.db.SuperURL, "SELECT coalesce(min(body->>'t'), '') FROM alert_events WHERE kind = 'heartbeat' AND fencing = $1", tokBack); s != "" {
					R, _ = time.Parse(time.RFC3339Nano, s)
				}
				if time.Now().After(deadline) {
					t.Fatal("no heartbeat tick after the hand-back")
				}
				time.Sleep(200 * time.Millisecond)
			}
			resumed := p.hb.WaitArrival(t, R, time.Minute)
			if lim := R.Add(2*time.Second + p.budget.W); resumed.At.After(lim) {
				t.Errorf("resumed %v after R, want ≤ 2 s + W", resumed.At.Sub(R))
			}
			time.Sleep(3 * time.Minute)
			as := p.hb.Arrivals()
			for _, a := range as {
				if a.At.After(L.Add(65*time.Second+p.budget.W)) && a.At.Before(R) {
					t.Errorf("an arrival at %v in (L + 65 s + W, R)", a.At)
				}
			}
			for tg, n := range notifytest.Targets(as) {
				if n > 1 {
					t.Errorf("target %v arrived %d times", tg, n)
				}
			}
			var after []time.Time
			for _, a := range as {
				if !a.At.Before(resumed.At) {
					after = append(after, a.At)
				}
			}
			for i := 1; i < len(after); i++ {
				if g := after[i].Sub(after[i-1]); g > 60*time.Second {
					t.Errorf("gap %v after the resume, want ≤ 60 s", g)
				}
			}
		})
	}
}

// pauser makes a TCP proxy for a previous-release worker that pauses its replies for 0–30 s at
// random moments.
type pauser struct {
	url   string
	mu    sync.Mutex
	until time.Time
}

func newPauser(t *testing.T, target string) *pauser {
	t.Helper()
	u, _ := url.Parse(target)
	upstream := u.Host
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	u.Host = ln.Addr().String()
	p := &pauser{url: u.String()}
	stop := make(chan struct{})
	go func() {
		for {
			select {
			case <-stop:
				return
			case <-time.After(time.Duration(rand.Int64N(int64(10 * time.Second)))): // #nosec G404 -- a test schedule
			}
			p.mu.Lock()
			p.until = time.Now().Add(time.Duration(rand.Int64N(int64(30 * time.Second)))) // #nosec G404 -- a test schedule
			p.mu.Unlock()
		}
	}()
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			up, err := net.Dial("tcp", upstream)
			if err != nil {
				_ = c.Close()
				continue
			}
			go p.pipe(up, c, false)
			go p.pipe(c, up, true)
		}
	}()
	t.Cleanup(func() { close(stop); _ = ln.Close() })
	return p
}

func (p *pauser) pipe(dst, src net.Conn, reply bool) {
	defer func() { _ = dst.Close(); _ = src.Close() }()
	buf := make([]byte, 32<<10)
	for {
		n, err := src.Read(buf)
		if n > 0 {
			if reply {
				p.mu.Lock()
				until := p.until
				p.mu.Unlock()
				time.Sleep(time.Until(until))
			}
			if _, werr := dst.Write(buf[:n]); werr != nil {
				return
			}
		}
		if err != nil {
			return
		}
	}
}

// TestHeartbeatOldWorker (#645 §4.3): previous-release workers (poll 0.2 s, behind a proxy that
// pauses 0–30 s) beside this release's. Before F every heartbeat job is claimed by this release.
// This release's workers stop at F: no send starts after F + E, the jobs expire unsent (attempt 0),
// the last arrival is by F + W and the receiver alarms. Back at J: the first arrival by J + P + W,
// gaps ≤ 60 s.
func TestHeartbeatOldWorker(t *testing.T) {
	bin := oldBinary(t)
	if oldSchema(t) >= heartbeatMigration {
		t.Skip("the parked heartbeat jobs need a previous release before migration 20")
	}
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			p := newHBEnv(t, c, "")
			gate := &claimGate{}
			n := p.start(t, replicaOpts{at: func(pt notify.HookPoint, _ *notify.HookInfo) bool {
				if pt == notify.HookClaimStart {
					gate.wait()
				}
				return true
			}})
			defer stopQuiet(n)
			_, _ = waitLeader(t, p.db.SuperURL, "", 30*time.Second)
			p.hbPoint(t, n.addr)
			p.hb.WaitArrival(t, time.Time{}, 90*time.Second)
			deadline := time.Now().Add(30 * time.Second)
			var mine string
			for mine == "" {
				mine = storetest.QueryString(t, p.db.SuperURL, "SELECT coalesce(min(claimed_by::text), '') FROM delivery_jobs WHERE send_at IS NOT NULL AND status = 'delivered'")
				if time.Now().After(deadline) {
					t.Fatal("no delivered heartbeat job")
				}
				time.Sleep(200 * time.Millisecond)
			}
			px := newPauser(t, p.db.AppURL)
			_, stopOld := startOldHB(t, bin, p, px.url)
			defer stopOld()
			time.Sleep(3 * time.Minute)
			F := time.Now()
			if n := storetest.QueryInt(t, p.db.SuperURL, "SELECT count(*) FROM delivery_jobs WHERE send_at IS NOT NULL AND status = 'delivered' AND claimed_by <> $1", mine); n != 0 {
				t.Errorf("%d heartbeat jobs delivered by another worker before F", n)
			}
			gate.set(true)
			time.Sleep(3 * time.Minute)
			if started := storetest.QueryInt(t, p.db.SuperURL, `SELECT count(*) FROM notification_deliveries d JOIN delivery_jobs j ON j.id = d.job_id
				WHERE j.send_at IS NOT NULL AND d.attempt >= 1 AND d.at > $1`, F.Add(3400*time.Millisecond)); started != 0 {
				t.Errorf("%d heartbeat sends started after F + E", started)
			}
			if last := p.hb.Last(); last.After(F.Add(p.budget.W)) {
				t.Errorf("last arrival %v after F, want ≤ W", last.Sub(F))
			}
			if !p.hb.Alarmed(time.Now()) {
				t.Errorf("the receiver did not alarm")
			}
			if bad := storetest.QueryInt(t, p.db.SuperURL, `SELECT count(*) FROM delivery_jobs WHERE send_at > $1 AND done_at IS NOT NULL
				AND NOT (status = 'expired' AND attempt = 0)`, F.Add(3400*time.Millisecond)); bad != 0 {
				t.Errorf("%d heartbeat jobs after F ended other than expired unsent", bad)
			}
			gate.set(false)
			J := time.Now()
			first := p.hb.WaitArrival(t, J, 2*time.Minute)
			if lim := J.Add(p.budget.P + p.budget.W); first.At.After(lim) {
				t.Errorf("first arrival %v after J, want ≤ P + W", first.At.Sub(J))
			}
			time.Sleep(2 * time.Minute)
			checkGaps(t, "after J", p.hb.Between(first.At.Add(-time.Millisecond), time.Now()), 0, 60*time.Second)
		})
	}
}

// TestContactOldBinaryPut (#645 §3.1): the previous release's PUT of the heartbeat point, which
// knows no isHeartbeat, keeps the flag; its PUT making it the fallback is refused by the CHECK (a
// 500 there) and leaves the row unchanged.
func TestContactOldBinaryPut(t *testing.T) {
	bin := oldBinary(t)
	if oldSchema(t) >= heartbeatMigration {
		t.Skip("the heartbeat flag needs a previous release before migration 20")
	}
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			p := newHBEnv(t, c, "")
			s := p.start(t, replicaOpts{})
			defer stopQuiet(s)
			p.hbPoint(t, s.addr)
			old, stop := startOldHB(t, bin, p, "")
			defer stop()
			body := []byte(`{"uid":"hb","name":"Heartbeat renamed","delivery":{"retries":2,"timeoutSeconds":5,"sendResolved":true},
				"integrations":[{"uid":"hook","kind":"webhook","settings":{"url":{"value":"` + p.hb.URL + `/hook"}}}]}`)
			if code, _, b := doAt(t, old, "PUT", "/api/dash/v1/alerting/contact-points/hb", body, "If-Match", `"1"`); code != 200 {
				t.Fatalf("old PUT: %d %s", code, b)
			}
			if f := storetest.QueryString(t, p.db.SuperURL, "SELECT is_heartbeat::text FROM contact_points WHERE uid = 'hb'"); f != "true" {
				t.Errorf("is_heartbeat after the old PUT = %s, want true", f)
			}
			row := storetest.QueryString(t, p.db.SuperURL, "SELECT row_to_json(c)::text FROM contact_points c WHERE uid = 'hb'")
			fb := []byte(strings.Replace(string(body), `"name":"Heartbeat renamed"`, `"name":"Heartbeat renamed","isFallback":true`, 1))
			if code, _, b := doAt(t, old, "PUT", "/api/dash/v1/alerting/contact-points/hb", fb, "If-Match", `"2"`); code != 500 {
				t.Errorf("old PUT making the heartbeat point the fallback: %d %s, want 500", code, b)
			}
			if now := storetest.QueryString(t, p.db.SuperURL, "SELECT row_to_json(c)::text FROM contact_points c WHERE uid = 'hb'"); now != row {
				t.Errorf("the refused PUT changed the row:\n%s\n%s", row, now)
			}
		})
	}
}
