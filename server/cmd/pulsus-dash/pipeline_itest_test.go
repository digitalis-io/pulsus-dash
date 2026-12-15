//go:build itest

package main

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval/evaltest"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/feed/feedtest"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/keyhash"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The pipeline watchdog's process-level tests (#577): serve runs in-process with an injected query
// source, the delivery worker on and a fallback contact point posting to a receiver. Bounds are
// measured from events recorded in Postgres (the last stamp S, the last completed tick L, the
// vacancy V) on the Postgres clock, plus G, the largest gap between two successive checked_at of
// the organisation seen during the test.

// pipelineEnv is one migrated database with delivery on, a KEK and loopback egress.
type pipelineEnv struct {
	db  *storetest.TestDB
	org string
	cfg string
	env []string
	rc  *notifytest.Receiver
	// holdGrouper, when set, skips the incident grouper's passes while it returns true (#694).
	holdGrouper func() bool
	// sweepHook, when set, is stage 1's sweep hook (#706 r1 #2).
	sweepHook func(ctx context.Context, org core.OrgID)
}

func newPipelineEnv(t *testing.T, c storetest.Cluster, extra string) *pipelineEnv {
	t.Helper()
	db, _, _ := migratedDB(t, c, "")
	org := storetest.QueryString(t, db.SuperURL, "SELECT bootstrap_org_id::text FROM install_state")
	kek, _ := kekFile(t, t.TempDir(), "kek")
	cfg, env := dbConfig(t, db, seedYAML+"kek:\n  provider: file\n  key_ref: file:"+kek+"\n"+
		"egress:\n  allow_http: true\n  exceptions: [{org: "+org+", cidr: 127.0.0.0/8}]\n"+extra)
	return &pipelineEnv{db: db, org: org, cfg: cfg, env: append(env, deliveryOn), rc: notifytest.NewReceiver(t)}
}

// serve runs serve in-process with src as the rules' query source.
func (p *pipelineEnv) serve(t *testing.T, src eval.QuerySource) *served {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	s := &served{cancel: cancel, ready: make(chan string, 1), done: make(chan int, 1), stdout: &lockedBuffer{}, stderr: &lockedBuffer{}}
	go func() {
		s.done <- run(ctx, runEnv{Args: []string{"serve", "--api-only", "--config", p.cfg}, Environ: p.env, Stdout: s.stdout, Stderr: s.stderr,
			Listener: ln, Ready: s.ready, QuerySource: src, HoldGrouper: p.holdGrouper,
			RCASweepHook: p.sweepHook})
	}()
	t.Cleanup(func() {
		cancel()
		_ = ln.Close()
	})
	s.waitReady(t)
	t.Cleanup(func() {
		if t.Failed() {
			t.Logf("serve output:\n%s", s.stderr.String())
		}
	})
	return s
}

// fallback creates the fallback contact point "fb" posting to the receiver, through the API.
func (p *pipelineEnv) fallback(t *testing.T, addr string) {
	t.Helper()
	body := []byte(`{"uid":"fb","name":"Fallback","isFallback":true,"delivery":{"retries":2,"timeoutSeconds":5,"sendResolved":true},
		"integrations":[{"uid":"hook","kind":"webhook","settings":{"url":{"value":"` + p.rc.URL + `/fb"}}}]}`)
	if code, _, b := doAt(t, addr, "POST", "/api/dash/v1/alerting/contact-points", body); code != 201 {
		t.Fatalf("create the fallback: %d %s", code, b)
	}
}

// createRule creates a 30 s threshold rule titled title through the API and returns its uid and
// ETag.
func createRule(t *testing.T, addr, title string) (string, string) {
	t.Helper()
	rule := []byte(`{"spec":{"title":"` + title + `","ownerTeam":"sre","kind":"threshold",
		"queries":[{"ref":"A","lang":"promql","text":"up"}],
		"condition":{"type":"threshold","ref":"A","op":"above","value":0.5},"interval":"30s","for":"0","severity":"SEV2"}}`)
	code, h, b := doAt(t, addr, "POST", "/api/dash/v1/alerting/rules", rule)
	if code != 201 {
		t.Fatalf("create rule: %d %s", code, b)
	}
	var out struct {
		UID string `json:"uid"`
	}
	if err := json.Unmarshal(b, &out); err != nil || out.UID == "" {
		t.Fatalf("create rule answer %s: %v", b, err)
	}
	return out.UID, h.Get("ETag")
}

// firing is a query source whose every series is above the threshold.
func firing() *evaltest.FakeSource {
	return &evaltest.FakeSource{Fn: func(*eval.Rule, time.Time) (eval.Answer, error) {
		return eval.Answer{Series: []eval.Series{{Labels: []keyhash.Label{{Name: "job", Value: "api"}}, Value: 1}}}, nil
	}}
}

// visits records the organisation's successive checked_at (Postgres clock) every 100 ms.
type visits struct {
	mu   sync.Mutex
	seen []time.Time
	stop chan struct{}
	done chan struct{}
}

func watchVisits(t *testing.T, superURL, org string) *visits {
	t.Helper()
	s := storetest.OpenSession(t, superURL)
	v := &visits{stop: make(chan struct{}), done: make(chan struct{})}
	go func() {
		defer close(v.done)
		for {
			rows, err := s.Rows("SELECT (extract(epoch FROM checked_at) * 1e6)::bigint::text FROM pipeline_notify_state WHERE org_id = $1 AND checked_at IS NOT NULL", org)
			if err == nil && len(rows) == 1 {
				var us int64
				_, _ = fmtSscan(rows[0][0], &us)
				at := time.UnixMicro(us)
				v.mu.Lock()
				if n := len(v.seen); n == 0 || !v.seen[n-1].Equal(at) {
					v.seen = append(v.seen, at)
				}
				v.mu.Unlock()
			}
			select {
			case <-v.stop:
				return
			case <-time.After(100 * time.Millisecond):
			}
		}
	}()
	t.Cleanup(v.close)
	return v
}

func (v *visits) close() {
	select {
	case <-v.stop:
	default:
		close(v.stop)
	}
	<-v.done
}

// gap is G: the largest gap between two successive visits seen so far.
func (v *visits) gap() time.Duration {
	v.mu.Lock()
	defer v.mu.Unlock()
	var g time.Duration
	for i := 1; i < len(v.seen); i++ {
		g = max(g, v.seen[i].Sub(v.seen[i-1]))
	}
	return g
}

// metaEnqueued waits up to d for the first meta job carrying kind and returns its enqueue time
// (created_at, the Postgres clock).
func metaEnqueued(t *testing.T, superURL, kind string, d time.Duration) time.Time {
	t.Helper()
	deadline := time.Now().Add(d)
	for {
		rows := storetest.QueryRows(t, superURL, `SELECT (extract(epoch FROM created_at) * 1e6)::bigint::text FROM delivery_jobs
			WHERE payload->>'groupKey' = '@meta' AND EXISTS (SELECT 1 FROM jsonb_array_elements(payload->'alerts') a
			  WHERE a->'labels'->>'pulsus_meta' = $1 AND a->>'status' = 'firing') ORDER BY created_at LIMIT 1`, kind)
		if len(rows) == 1 {
			var us int64
			_, _ = fmtSscan(rows[0][0], &us)
			return time.UnixMicro(us)
		}
		if time.Now().After(deadline) {
			t.Fatalf("no meta job for %s after %v", kind, d)
		}
		time.Sleep(200 * time.Millisecond)
	}
}

// metaReceived waits up to d for the receiver's first post carrying kind firing and returns when it
// arrived.
func metaReceived(t *testing.T, rc *notifytest.Receiver, kind string, d time.Duration) time.Time {
	t.Helper()
	deadline := time.Now().Add(d)
	for {
		for _, p := range rc.Posts() {
			var b struct {
				Alerts []struct {
					Status string            `json:"status"`
					Labels map[string]string `json:"labels"`
				} `json:"alerts"`
			}
			_ = json.Unmarshal(p.Body, &b)
			for _, a := range b.Alerts {
				if a.Labels["pulsus_meta"] == kind && a.Status == "firing" {
					return p.At
				}
			}
		}
		if time.Now().After(deadline) {
			t.Fatalf("the receiver got no %s notification after %v", kind, d)
		}
		time.Sleep(100 * time.Millisecond)
	}
}

// metaCount counts the meta jobs carrying kind firing.
func metaCount(t *testing.T, superURL, kind string) int64 {
	t.Helper()
	return storetest.QueryInt(t, superURL, `SELECT count(*) FROM delivery_jobs WHERE payload->>'groupKey' = '@meta'
		AND EXISTS (SELECT 1 FROM jsonb_array_elements(payload->'alerts') a WHERE a->'labels'->>'pulsus_meta' = $1 AND a->>'status' = 'firing')`, kind)
}

// pgTimeOf reads a single timestamptz expression as a time.
func pgTimeOf(t *testing.T, superURL, sql string, args ...any) time.Time {
	t.Helper()
	var us int64
	_, _ = fmtSscan(storetest.QueryString(t, superURL, "SELECT (extract(epoch FROM ("+sql+")) * 1e6)::bigint::text", args...), &us)
	return time.UnixMicro(us)
}

// within fails unless at is in (from, from + g].
func within(t *testing.T, what string, at, from time.Time, g time.Duration) {
	t.Helper()
	if !at.After(from) || at.After(from.Add(g)) {
		t.Errorf("%s at %v: want in (%v, %v] (G %v)", what, at, from, from.Add(g), g)
	} else {
		t.Logf("%s %v after its earliest bound (G %v)", what, at.Sub(from), g)
	}
}

// lockGroups holds the notify_groups table in EXCLUSIVE mode (plain reads go on; a flush's row
// lock waits): the flush is blocked while ingestion has nothing to insert. The returned function
// releases it.
func lockGroups(t *testing.T, superURL string) func() {
	t.Helper()
	commit := storetest.InTx(t, superURL, "LOCK TABLE notify_groups IN EXCLUSIVE MODE")
	var once sync.Once
	release := func() { once.Do(commit) }
	t.Cleanup(release)
	return release
}

// waitGroup waits for the organisation's first aggregation group and returns its first deadline.
func waitGroup(t *testing.T, superURL string, d time.Duration) time.Time {
	t.Helper()
	deadline := time.Now().Add(d)
	for storetest.QueryInt(t, superURL, "SELECT count(*) FROM notify_groups") == 0 {
		if time.Now().After(deadline) {
			t.Fatalf("no aggregation group after %v", d)
		}
		time.Sleep(50 * time.Millisecond)
	}
	return pgTimeOf(t, superURL, "SELECT min(next_flush_at) FROM notify_groups")
}

// TestDispatchStalledItest (plan #577 review r3 #3): (a) with ordinary groups due and their flush
// blocked while the outbox drains, dispatch_stalled is enqueued within (S + 120, S + 120 + G] of
// the last progress stamp S, received within 11 s, and clears once the flush is released; (b)
// with only pause-held groups due nothing pages for 5 minutes.
func TestDispatchStalledItest(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Run("blocked", func(t *testing.T) {
				p := newPipelineEnv(t, c, "")
				s := p.serve(t, firing())
				defer s.stop(t)
				p.fallback(t, s.addr)
				v := watchVisits(t, p.db.SuperURL, p.org)
				createRule(t, s.addr, "busy")
				due := waitGroup(t, p.db.SuperURL, 60*time.Second)
				if time.Until(due) < time.Second {
					t.Fatalf("the group is due %v from now, too soon to block it first", time.Until(due))
				}
				release := lockGroups(t, p.db.SuperURL)
				enq := metaEnqueued(t, p.db.SuperURL, "dispatch_stalled", 4*time.Minute)
				recv := metaReceived(t, p.rc, "dispatch_stalled", 30*time.Second)
				stamp := pgTimeOf(t, p.db.SuperURL, "SELECT flush_progress_at FROM dispatch_state WHERE org_id = $1", p.org)
				within(t, "dispatch_stalled enqueue", enq, stamp.Add(120*time.Second), v.gap())
				if lag := recv.Sub(enq); lag > 11*time.Second {
					t.Errorf("received %v after the enqueue, want ≤ 11 s", lag)
				}
				if n := storetest.QueryInt(t, p.db.SuperURL, "SELECT count(*) FROM alert_events WHERE consumed_at IS NULL"); n != 0 {
					t.Errorf("%d outbox events pending, want the outbox drained", n)
				}
				release()
				deadline := time.Now().Add(2 * time.Minute)
				for storetest.QueryString(t, p.db.SuperURL, "SELECT state FROM pipeline_alerts WHERE kind = 'dispatch_stalled'") != "resolved" {
					if time.Now().After(deadline) {
						t.Fatal("dispatch_stalled did not clear after the flush was released")
					}
					time.Sleep(500 * time.Millisecond)
				}
			})
			t.Run("paused", func(t *testing.T) {
				p := newPipelineEnv(t, c, "")
				s := p.serve(t, firing())
				defer s.stop(t)
				p.fallback(t, s.addr)
				uid, etag := createRule(t, s.addr, "held")
				waitGroup(t, p.db.SuperURL, 60*time.Second)
				if code, _, b := doAt(t, s.addr, "POST", "/api/dash/v1/alerting/rules/"+uid+"/pause", nil, "If-Match", etag); code != 200 {
					t.Fatalf("pause: %d %s", code, b)
				}
				end := time.Now().Add(5 * time.Minute)
				for time.Now().Before(end) {
					if n := storetest.QueryInt(t, p.db.SuperURL, "SELECT count(*) FROM pipeline_alerts WHERE kind = 'dispatch_stalled'"); n != 0 {
						t.Fatal("dispatch_stalled raised with only pause-held groups due")
					}
					time.Sleep(time.Second)
				}
				if storetest.QueryString(t, p.db.SuperURL, "SELECT coalesce(flush_stamp_capable::text, 'null') FROM dispatch_state WHERE org_id = $1", p.org) != "true" {
					t.Error("the dispatcher never wrote its capability")
				}
			})
		})
	}
}

// TestDispatchCapability (plan #577 review r4 #6, #7): an older leader (same version string)
// never stamps progress: while it leads, neither a stale capable row of an earlier term nor an
// organisation never stamped is judged. Once this release leads and its flush is blocked,
// dispatch_stalled is enqueued within (S + 120, S + 120 + G].
func TestDispatchCapability(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			p := newPipelineEnv(t, c, "")
			org2 := uuid.New()
			storetest.Exec(t, p.db.SuperURL, "INSERT INTO orgs (id, slug, name) VALUES ($1, 'org-2', 'Org 2')", org2)
			// An earlier term of this release stamped org 1 five minutes ago (token 1); org 2's row
			// was created by the older leader and never stamped.
			storetest.Exec(t, p.db.SuperURL, `INSERT INTO dispatch_state (org_id, enabled_at, flush_stamp_capable, flush_progress_token, flush_progress_at)
				VALUES ($1, now() - interval '1 hour', true, 1, now() - interval '5 minutes')`, p.org)
			storetest.Exec(t, p.db.SuperURL, "INSERT INTO dispatch_state (org_id, enabled_at) VALUES ($1, now() - interval '1 hour')", org2)
			// The older leader holds the lease (token 2) and has led for five minutes.
			older := uuid.New()
			storetest.Exec(t, p.db.SuperURL, `UPDATE job_leases SET holder = $1, fencing = 2, acquired_at = now() - interval '5 minutes',
				renewed_at = now(), expires_at = now() + interval '1 hour' WHERE job_key = 'alerting/leader'`, older)
			storetest.Exec(t, p.db.SuperURL, `INSERT INTO members (instance, name, roles, version, started_at, heartbeat)
				VALUES ($1, 'older', '{all}', '0.1.0-dev', now() - interval '10 minutes', now())`, older)
			s := p.serve(t, firing())
			defer s.stop(t)
			p.fallback(t, s.addr)
			v := watchVisits(t, p.db.SuperURL, p.org)
			// Two passes under the older leader.
			deadline := time.Now().Add(45 * time.Second)
			for v.count() < 2 && time.Now().Before(deadline) {
				time.Sleep(200 * time.Millisecond)
			}
			if n := storetest.QueryInt(t, p.db.SuperURL, "SELECT count(*) FROM pipeline_alerts WHERE kind = 'dispatch_stalled'"); n != 0 {
				t.Fatalf("dispatch_stalled under the older leader: %d rows", n)
			}
			// The older leader releases (no vacancy stamp: it predates the column); this release leads.
			storetest.Exec(t, p.db.SuperURL, "UPDATE job_leases SET expires_at = '-infinity' WHERE job_key = 'alerting/leader'")
			createRule(t, s.addr, "busy")
			due := waitGroup(t, p.db.SuperURL, 90*time.Second)
			if time.Until(due) < time.Second {
				t.Fatalf("the group is due %v from now, too soon to block it first", time.Until(due))
			}
			release := lockGroups(t, p.db.SuperURL)
			defer release()
			enq := metaEnqueued(t, p.db.SuperURL, "dispatch_stalled", 4*time.Minute)
			stamp := pgTimeOf(t, p.db.SuperURL, "SELECT flush_progress_at FROM dispatch_state WHERE org_id = $1", p.org)
			if tok := storetest.QueryString(t, p.db.SuperURL, "SELECT flush_progress_token::text FROM dispatch_state WHERE org_id = $1", p.org); tok != "3" {
				t.Errorf("progress token %s, want this release's term 3", tok)
			}
			within(t, "dispatch_stalled enqueue", enq, stamp.Add(120*time.Second), v.gap())
			if n := storetest.QueryInt(t, p.db.SuperURL, "SELECT count(*) FROM pipeline_alerts WHERE kind = 'dispatch_stalled' AND org_id = $1", org2); n != 0 {
				t.Errorf("org 2 judged: %d dispatch_stalled rows", n)
			}
		})
	}
}

// fmtSscan parses a decimal integer.
func fmtSscan(s string, out *int64) (int, error) {
	n, err := strconv.ParseInt(strings.TrimSpace(s), 10, 64)
	*out = n
	return 1, err
}

// count is the number of visits seen so far.
func (v *visits) count() int {
	v.mu.Lock()
	defer v.mu.Unlock()
	return len(v.seen)
}

// TestServeGroupsWithoutDelivery (#678, T16-006, #706): with delivery off the leader still groups: a
// rule firing on {entity_id: e1} opens incident 1 within L + 10 s of its transition, stage 1 sets
// its origin within 10 s more, and no delivery job is made.
func TestServeGroupsWithoutDelivery(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db, _, _ := migratedDB(t, c, "")
			cfg, env := dbConfig(t, db, seedYAML)
			p := &pipelineEnv{db: db, cfg: cfg, env: append(env, "PULSUS_DASH_SERVER_ADMIN_LISTEN=127.0.0.1:0")}
			src := &evaltest.FakeSource{Fn: func(*eval.Rule, time.Time) (eval.Answer, error) {
				return eval.Answer{Series: []eval.Series{{Labels: []keyhash.Label{{Name: "entity_id", Value: "e1"}}, Value: 1}}}, nil
			}}
			s := p.serve(t, src)
			defer s.stop(t)
			admin := ""
			for _, l := range strings.Split(s.stderr.String(), "\n") {
				if m := addrPattern.FindStringSubmatch(l); m != nil && strings.Contains(l, `"msg":"admin listening"`) {
					admin = m[1]
				}
			}
			if admin == "" {
				t.Fatal("no admin listener address in the log")
			}
			createRule(t, s.addr, "Grouped")
			waitUntil(t, 90*time.Second, "the firing transition", func() bool {
				return storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM alert_events WHERE kind = 'transition' AND body->>'to' = 'firing'") == 1
			})
			fired := pgTimeOf(t, db.SuperURL, "SELECT (body->>'t')::timestamptz FROM alert_events WHERE kind = 'transition' AND body->>'to' = 'firing'")
			waitUntil(t, 3*time.Minute, "incident 1", func() bool {
				return storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM incidents WHERE number = 1 AND status = 'open'") == 1
			})
			now := pgTimeOf(t, db.SuperURL, "SELECT now()")
			if late := now.Sub(fired); late > 2*time.Minute+10*time.Second+5*time.Second {
				t.Errorf("incident 1 seen %v after its transition, want within L + 10 s", late)
			}
			// Stage 1 (#706, AI-001) runs on the new incident and the grouper folds its origin.
			waitUntil(t, 10*time.Second, "incident 1's origin", func() bool {
				return storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM incidents WHERE number = 1 AND origin_unit LIKE 'e2:e1@%'") == 1
			})
			// T06 §4.8, T19-018 (#721): serve registers dash_job_lag_seconds on the admin registry and
			// the runner observes its runs into it.
			code, b := httpGet(t, "http://"+admin+"/metrics")
			m := regexp.MustCompile(`(?m)^dash_job_lag_seconds_count\{job="rca1"\} (\d+)$`).FindSubmatch(b)
			if code != http.StatusOK || m == nil || string(m[1]) == "0" {
				t.Errorf("admin /metrics %d: dash_job_lag_seconds_count{job=\"rca1\"} %q, want at least one run observed", code, m)
			}
			if n := storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM delivery_jobs"); n != 0 {
				t.Errorf("%d delivery jobs with delivery off, want 0", n)
			}
		})
	}
}

// TestNocQueueOneIncident (AI-039 data, #695 §5): fourteen rules firing on {entity_id: e1} in one
// tick are one incident within L + 10 s of the last onset: the incident feed shows one row of
// fourteen alerts and every alert row names INC-1.
func TestNocQueueOneIncident(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			// A KEK: the feed reads under the organisation's instance key.
			p := newPipelineEnv(t, c, "")
			db := p.db
			src := &evaltest.FakeSource{Fn: func(*eval.Rule, time.Time) (eval.Answer, error) {
				return eval.Answer{Series: []eval.Series{{Labels: []keyhash.Label{{Name: "entity_id", Value: "e1"}}, Value: 1}}}, nil
			}}
			s := p.serve(t, src)
			defer s.stop(t)
			for i := range 14 {
				createRule(t, s.addr, "noc "+strconv.Itoa(i))
			}
			waitUntil(t, 2*time.Minute, "fourteen firing transitions", func() bool {
				return storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM alert_events WHERE kind = 'transition' AND body->>'to' = 'firing'") == 14
			})
			fired := pgTimeOf(t, db.SuperURL, "SELECT max((body->>'t')::timestamptz) FROM alert_events WHERE kind = 'transition' AND body->>'to' = 'firing'")
			waitUntil(t, 3*time.Minute, "one incident of fourteen alerts", func() bool {
				return storetest.QueryInt(t, db.SuperURL, `SELECT count(*) FROM incident_alerts a JOIN incidents i ON i.org_id = a.org_id
					AND i.id = a.incident_id WHERE i.number = 1 AND a.active`) == 14
			})
			if late := pgTimeOf(t, db.SuperURL, "SELECT now()").Sub(fired); late > 2*time.Minute+10*time.Second+5*time.Second {
				t.Errorf("the incident of fourteen alerts seen %v after the last onset, want within L + 10 s", late)
			}
			if n := storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM incidents"); n != 1 {
				t.Errorf("%d incidents, want 1", n)
			}
			conn, err := feedtest.Dial("ws://"+s.addr+"/api/dash/v1/alerting/feed", "http://"+s.addr)
			if err != nil {
				t.Fatalf("dial: %v", err)
			}
			defer func() { _ = conn.Close() }()
			for _, m := range []string{`{"type":"incidents.subscribe","id":"i"}`, `{"type":"alerts.subscribe","id":"a","filter":{}}`} {
				if err := conn.Send([]byte(m)); err != nil {
					t.Fatal(err)
				}
			}
			var incRows, alertRows []map[string]any
			incDone, alertDone := false, false
			end := time.Now().Add(30 * time.Second)
			for !incDone || !alertDone {
				b, err := conn.Read(time.Until(end))
				if err != nil {
					t.Fatalf("read: %v (incidents done %v, alerts done %v)", err, incDone, alertDone)
				}
				var f struct {
					Type string           `json:"type"`
					ID   string           `json:"id"`
					Rows []map[string]any `json:"rows"`
					Last bool             `json:"last"`
				}
				_ = json.Unmarshal(b, &f)
				switch f.Type {
				case "incidents.snapshot":
					incRows = append(incRows, f.Rows...)
					incDone = incDone || f.Last
				case "alerts.snapshot":
					alertRows = append(alertRows, f.Rows...)
					alertDone = alertDone || f.Last
				}
			}
			if len(incRows) != 1 || incRows[0]["id"] != "INC-1" || incRows[0]["alertCount"] != float64(14) {
				t.Errorf("incident rows %v, want INC-1 of 14 alerts", incRows)
			}
			named := 0
			for _, r := range alertRows {
				if r["incident"] == "INC-1" {
					named++
				}
			}
			if len(alertRows) != 14 || named != 14 {
				t.Errorf("%d alert rows, %d naming INC-1; want 14 and 14", len(alertRows), named)
			}
		})
	}
}
