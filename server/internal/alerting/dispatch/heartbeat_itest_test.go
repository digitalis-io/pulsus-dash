//go:build itest

package dispatch

import (
	"context"
	"encoding/json"
	"slices"
	"strconv"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The heartbeat's dispatcher itests (#645 §4.2): the schedule a fresh tick turns into, its
// freshness decided at the enqueue statement's own clock, and its independence from the groups.
// The schedule is decided on the Postgres clock, so the tests age the stored schedule instead of
// waiting (warp): every stored heartbeat time moves back by d, which is d passing.

// hbPoll is the itests' delivery poll: E 3.4 s, W 8.4 s, P 51.6 s.
const hbPoll = 2 * time.Second

var hbBudget = core.NewHeartbeatBudget(hbPoll)

// hbDispatcher is a dispatcher with the itests' poll.
func (e *henv) hbDispatcher(t *testing.T) (*Dispatcher, *prometheus.Registry) {
	t.Helper()
	reg := prometheus.NewRegistry()
	d, err := New(Options{DB: e.db, Clock: e.clock.Now, PublicURL: "https://dash.example.test", JobLifetime: 24 * time.Hour, Timing: DefaultTiming,
		Logger: e.logger, Registerer: reg, DeliveryPoll: hbPoll, Budget: passBudget})
	if err != nil {
		t.Fatal(err)
	}
	e.clock.Real()
	return d, reg
}

// hbPoint seeds org's heartbeat contact point H (one webhook integration to the receiver).
func (e *henv) hbPoint(t *testing.T, org core.OrgID, uid string) uuid.UUID {
	t.Helper()
	return notifytest.SeedContactPoint(t, e.db, e.sec, org, notifytest.ContactPoint{Name: uid, UID: uid, Retries: 2, TimeoutSeconds: 10,
		Heartbeat: true, Hook: notifytest.Hook{URL: e.rc.URL + "/" + uid}})
}

// pgNow is Postgres's clock_timestamp().
func (e *henv) pgNow(t *testing.T) time.Time {
	t.Helper()
	us, err := strconv.ParseInt(e.q("SELECT (extract(epoch FROM clock_timestamp()) * 1e6)::bigint::text"), 10, 64)
	if err != nil {
		t.Fatal(err)
	}
	return time.UnixMicro(us).UTC()
}

// emitHB writes the evaluator's heartbeat event of org for tick (visible now) and returns its id.
func (e *henv) emitHB(t *testing.T, org core.OrgID, tick time.Time) int64 {
	t.Helper()
	k := core.HeartbeatEventKey(org, tick)
	body, _ := json.Marshal(map[string]any{"v": 1, "t": tick.UTC().Format(time.RFC3339Nano)})
	id := e.q(`INSERT INTO alert_events (org_id, kind, idem_key, fencing, body, visible_at) VALUES ($1, 'heartbeat', $2, 1, $3::jsonb, clock_timestamp())
		ON CONFLICT (org_id, idem_key) DO NOTHING RETURNING id::text`, uuid.UUID(org), k[:], string(body))
	n, _ := strconv.ParseInt(id, 10, 64)
	return n
}

// warp ages every stored heartbeat time of org by d.
func (e *henv) warp(t *testing.T, org core.OrgID, d time.Duration) {
	t.Helper()
	iv := strconv.FormatInt(d.Milliseconds(), 10) + " milliseconds"
	storetest.Exec(t, e.tdb.SuperURL, `UPDATE heartbeat_state SET routed_tick_at = routed_tick_at - $2::interval, sched_at = sched_at - $2::interval,
		sched_tick_at = sched_tick_at - $2::interval, enqueued_at = enqueued_at - $2::interval, stale_at = stale_at - $2::interval WHERE org_id = $1`,
		uuid.UUID(org), iv)
	storetest.Exec(t, e.tdb.SuperURL, `UPDATE delivery_jobs SET send_at = send_at - $2::interval, expires_at = expires_at - $2::interval,
		due_at = due_at - $2::interval, created_at = created_at - $2::interval WHERE org_id = $1 AND send_at IS NOT NULL`, uuid.UUID(org), iv)
}

// hbAge returns a warp by d since the last call (or this one), whatever time the steps between them took:
// real time that has passed counts towards d, or is taken back when it is more (#816). It keeps whole
// milliseconds, as the targets are. A pass still takes real time, so the next target must be due well
// after the pass.
func (e *henv) hbAge(t *testing.T, org core.OrgID) func(d time.Duration) {
	t.Helper()
	last := e.pgNow(t)
	return func(d time.Duration) {
		t.Helper()
		took := e.pgNow(t).Sub(last).Truncate(time.Millisecond)
		last = last.Add(took)
		e.warp(t, org, d-took)
	}
}

// hbJob is one heartbeat job row.
type hbJob struct {
	Target, Expires, Due time.Time
	CP, UID, Kind        string
	Fencing, Timeout     int64
	MaxAttempts          int64
	Key                  string
	Payload              notify.Notification
}

// hbJobs returns org's heartbeat jobs by target.
func (e *henv) hbJobs(t *testing.T, org core.OrgID) []hbJob {
	t.Helper()
	rows, err := e.super.Rows(`SELECT (extract(epoch FROM send_at) * 1e6)::bigint::text, (extract(epoch FROM expires_at) * 1e6)::bigint::text,
		(extract(epoch FROM due_at) * 1e6)::bigint::text, contact_point_id::text, integration_uid, kind, fencing::text, timeout_ms::text,
		max_attempts::text, encode(idem_key, 'hex'), payload::text
		FROM delivery_jobs WHERE org_id = $1 AND send_at IS NOT NULL ORDER BY send_at, integration_uid`, uuid.UUID(org))
	if err != nil {
		t.Fatal(err)
	}
	us := func(s string) time.Time { v, _ := strconv.ParseInt(s, 10, 64); return time.UnixMicro(v).UTC() }
	out := make([]hbJob, 0, len(rows))
	for _, r := range rows {
		j := hbJob{Target: us(r[0]), Expires: us(r[1]), Due: us(r[2]), CP: r[3], UID: r[4], Kind: r[5], Key: r[9]}
		j.Fencing, _ = strconv.ParseInt(r[6], 10, 64)
		j.Timeout, _ = strconv.ParseInt(r[7], 10, 64)
		j.MaxAttempts, _ = strconv.ParseInt(r[8], 10, 64)
		if err := json.Unmarshal([]byte(r[10]), &j.Payload); err != nil {
			t.Fatal(err)
		}
		out = append(out, j)
	}
	return out
}

// hbState is org's heartbeat_state as text (sched_at, blocked, stale_at set).
func (e *henv) hbState(t *testing.T, org core.OrgID) (schedAt, blocked string, stale bool) {
	t.Helper()
	rows, err := e.super.Rows(`SELECT coalesce((extract(epoch FROM sched_at) * 1e6)::bigint::text, ''), coalesce(blocked, ''), (stale_at IS NOT NULL)::text
		FROM heartbeat_state WHERE org_id = $1`, uuid.UUID(org))
	if err != nil {
		t.Fatal(err)
	}
	if len(rows) == 0 {
		return "", "", false
	}
	return rows[0][0], rows[0][1], rows[0][2] == "true"
}

// hbMetric is dash_alerting_heartbeat_enqueued_total{outcome}.
func hbMetric(t *testing.T, reg *prometheus.Registry, outcome string) float64 {
	t.Helper()
	mfs, err := reg.Gather()
	if err != nil {
		t.Fatal(err)
	}
	for _, mf := range mfs {
		if mf.GetName() != "dash_alerting_heartbeat_enqueued_total" {
			continue
		}
		for _, m := range mf.GetMetric() {
			for _, l := range m.GetLabel() {
				if l.GetName() == "outcome" && l.GetValue() == outcome {
					return m.GetCounter().GetValue()
				}
			}
		}
	}
	return 0
}

// checkSchedule checks the targets of jobs: P apart (no target missing), one job per target and
// integration.
func checkSchedule(t *testing.T, jobs []hbJob) {
	t.Helper()
	var prev time.Time
	seen := map[string]bool{}
	for _, j := range jobs {
		k := j.Target.String() + "/" + j.UID
		if seen[k] {
			t.Errorf("two jobs for target %v integration %s", j.Target, j.UID)
		}
		seen[k] = true
		if !prev.IsZero() && !j.Target.Equal(prev) {
			if gap := j.Target.Sub(prev); gap != hbBudget.P {
				t.Errorf("targets %v and %v are %v apart, want P %v", prev, j.Target, gap, hbBudget.P)
			}
		}
		prev = j.Target
	}
}

// TestHeartbeatSchedule (#645 §4.2, timing budget): a fresh tick schedules targets P apart up to
// tick + 65 s, continuing the schedule without a gap through a dropped tick and a tick 25 s late;
// a tick 41 s old schedules nothing; of a backlog only the newest tick counts; a replayed tick
// does nothing; after 3 min without a tick the schedule restarts now; a point without an enabled
// integration is no_destination. Every job carries §3.3's fields.
func TestHeartbeatSchedule(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			h := e.hbPoint(t, e.org, "hb")
			d, reg := e.hbDispatcher(t)
			w := e.leader(t)
			step := func(age time.Duration) time.Time {
				t.Helper()
				time.Sleep(150 * time.Millisecond) // a busy machine: the schedule must not depend on it (#816)
				tick := e.pgNow(t).Add(-age).Truncate(time.Millisecond)
				e.emitHB(t, e.org, tick)
				e.pass(t, d, w)
				return tick
			}
			age := e.hbAge(t, e.org)
			// Steady: a tick every 30 s.
			ticks := []time.Time{step(500 * time.Millisecond)}
			if n := hbMetric(t, reg, "restarted"); n != 1 {
				t.Errorf("first tick: restarted %v, want 1", n)
			}
			if js := e.hbJobs(t, e.org); len(js) == 0 || js[0].Key != hexOf(core.HeartbeatJobKey(e.org, h, "hook", js[0].Target)) {
				t.Errorf("first job's key is not HeartbeatJobKey(org, H, hook, target)")
			}
			for range 5 {
				age(30 * time.Second)
				for i := range ticks {
					ticks[i] = ticks[i].Add(-30 * time.Second)
				}
				ticks = append(ticks, step(500*time.Millisecond))
			}
			jobs := e.hbJobs(t, e.org)
			if len(jobs) < 4 {
				t.Fatalf("%d jobs after 6 steady ticks, want at least 4", len(jobs))
			}
			checkSchedule(t, jobs)
			last := ticks[len(ticks)-1]
			if end := jobs[len(jobs)-1].Target; end.After(last.Add(core.HeartbeatHorizon)) {
				t.Errorf("last target %v is past tick + 65 s (%v)", end, last.Add(core.HeartbeatHorizon))
			}
			j := jobs[0]
			cpTimeout := int64(5000) // min(10 s, 5 s)
			if j.Kind != "notification" || j.Fencing != w.fence.Token || !j.Expires.Equal(j.Target.Add(hbBudget.E)) ||
				!j.Due.Equal(j.Expires.Add(time.Second)) || j.Timeout != cpTimeout || j.MaxAttempts != 3 || j.CP != h.String() || j.UID != "hook" {
				t.Errorf("job fields %+v", j)
			}
			p := j.Payload
			if p.GroupKey != "@heartbeat" || p.RouteID != "@heartbeat" || p.Reason != "heartbeat" || p.PauseCheckRules != nil || len(p.Alerts) != 1 ||
				p.Alerts[0].Labels["alertname"] != "Watchdog" || p.Alerts[0].Key != "" {
				t.Errorf("payload %+v", p)
			}

			// One dropped tick (60 s between two), then one 25 s late.
			age(60 * time.Second)
			step(500 * time.Millisecond)
			age(55 * time.Second)
			step(25 * time.Second)
			age(5 * time.Second)
			step(500 * time.Millisecond)
			checkSchedule(t, e.hbJobs(t, e.org))

			// A tick 41 s old (newer than the last one routed): stale, nothing enqueued, sched_at
			// unchanged.
			age(60 * time.Second)
			before, _, _ := e.hbState(t, e.org)
			n0 := len(e.hbJobs(t, e.org))
			step(41 * time.Second)
			after, _, stale := e.hbState(t, e.org)
			if len(e.hbJobs(t, e.org)) != n0 || after != before || !stale || hbMetric(t, reg, "stale") < 1 {
				t.Errorf("41 s old tick: jobs %d → %d, sched_at %s → %s, stale %v", n0, len(e.hbJobs(t, e.org)), before, after, stale)
			}

			// A backlog of 6: only the newest schedules. The next target is 21 s away, so that a slow pass
			// does not find it due, which would restart the schedule.
			age(10 * time.Second)
			now := e.pgNow(t).Truncate(time.Millisecond)
			for i := 5; i >= 0; i-- {
				e.emitHB(t, e.org, now.Add(-time.Duration(i)*30*time.Second-time.Duration(i)*time.Millisecond))
			}
			e.pass(t, d, w)
			if got := e.q("SELECT (extract(epoch FROM routed_tick_at) * 1e3)::bigint::text FROM heartbeat_state WHERE org_id = $1", uuid.UUID(e.org)); got != strconv.FormatInt(now.UnixMilli(), 10) {
				t.Errorf("routed tick %s, want the newest %d", got, now.UnixMilli())
			}
			if n := e.n(t, "SELECT count(*) FROM alert_events WHERE kind = 'heartbeat' AND consumed_at IS NULL"); n != 0 {
				t.Errorf("%d heartbeat events left unconsumed", n)
			}
			checkSchedule(t, e.hbJobs(t, e.org))

			// A replayed (older) tick: nothing.
			n1 := len(e.hbJobs(t, e.org))
			e.emitHB(t, e.org, now.Add(-10*time.Second))
			e.pass(t, d, w)
			if len(e.hbJobs(t, e.org)) != n1 {
				t.Errorf("a replayed tick enqueued jobs")
			}

			// 3 min without a tick: the schedule restarts at the tick's enqueue.
			age(3 * time.Minute)
			r0 := hbMetric(t, reg, "restarted")
			at := e.pgNow(t)
			step(500 * time.Millisecond)
			if hbMetric(t, reg, "restarted") != r0+1 {
				t.Errorf("no restart after 3 min without a tick")
			}
			end := e.pgNow(t)
			js := e.hbJobs(t, e.org)
			first := slices.IndexFunc(js, func(j hbJob) bool { return !j.Target.Before(at.Truncate(time.Millisecond)) })
			if first < 0 || js[first].Target.After(end) {
				t.Errorf("no job due between %v and %v, where the schedule restarted", at, end)
			}

			// H's only integration disabled: no_destination, nothing enqueued.
			e.setDisabled(t, e.org, h, true)
			age(30 * time.Second)
			n2 := len(e.hbJobs(t, e.org))
			step(500 * time.Millisecond)
			if _, blocked, _ := e.hbState(t, e.org); blocked != "no_destination" || len(e.hbJobs(t, e.org)) != n2 || hbMetric(t, reg, "no_destination") < 1 {
				t.Errorf("disabled H: blocked %q, jobs %d → %d", blocked, n2, len(e.hbJobs(t, e.org)))
			}
		})
	}
}

// TestHeartbeatFreshAtEnqueue (#645 §3.4, §4.2): a tick routed after a long wait (H's row held
// FOR UPDATE, or heartbeat_state held) or enqueued late (the enqueue statement's clock past
// tick + 40 s) schedules nothing: stale, sched_at unchanged; the next fresh tick enqueues. The
// fenced transaction's 2 s budget bounds what a hook may hold inside it, so (c) starts from a tick
// 39 s old and holds 1.5 s between the clock read and the enqueue.
func TestHeartbeatFreshAtEnqueue(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			for _, tc := range []struct {
				name string
				hold string // a superuser statement holding a lock for 45 s; "" for the hook
			}{{"contact point held", "SELECT 1 FROM contact_points WHERE uid = 'hb' FOR UPDATE"},
				{"state held", "SELECT 1 FROM heartbeat_state FOR UPDATE"}, {"late enqueue", ""}} {
				t.Run(tc.name, func(t *testing.T) {
					t.Parallel()
					e := newEnv(t, c)
					e.hbPoint(t, e.org, "hb")
					d, _ := e.hbDispatcher(t)
					w := e.leader(t)
					// A first tick establishes the state row and a schedule.
					e.emitHB(t, e.org, e.pgNow(t).Add(-time.Second).Truncate(time.Millisecond))
					e.pass(t, d, w)
					e.warp(t, e.org, 90*time.Second) // the last target 38.4 s ago: the next is due within the horizon
					sched0, _, _ := e.hbState(t, e.org)
					n0 := len(e.hbJobs(t, e.org))
					var fresh []bool
					var mu sync.Mutex
					if tc.hold != "" {
						release := storetest.InTx(t, e.tdb.SuperURL, tc.hold)
						e.emitHB(t, e.org, e.pgNow(t).Add(-time.Second).Truncate(time.Millisecond))
						end := time.Now().Add(45 * time.Second)
						for time.Now().Before(end) {
							_ = d.work(itestCtx(t), w)
							time.Sleep(time.Second)
						}
						release()
					} else {
						d.hooks.at = func(ctx context.Context, p hookPoint, _ string) error {
							if p == hookBeforeEnqueue {
								time.Sleep(1500 * time.Millisecond)
							}
							return nil
						}
						e.emitHB(t, e.org, e.pgNow(t).Add(-39*time.Second).Truncate(time.Millisecond))
					}
					d.hooks.enqueued = func(f bool) { mu.Lock(); fresh = append(fresh, f); mu.Unlock() }
					e.pass(t, d, w)
					sched1, _, stale := e.hbState(t, e.org)
					if len(e.hbJobs(t, e.org)) != n0 || sched1 != sched0 || !stale {
						t.Errorf("late tick: jobs %d → %d, sched_at %s → %s, stale %v", n0, len(e.hbJobs(t, e.org)), sched0, sched1, stale)
					}
					if tc.hold == "" {
						mu.Lock()
						got := append([]bool(nil), fresh...)
						mu.Unlock()
						if len(got) != 1 || got[0] {
							t.Errorf("enqueue results %v, want one fresh=false", got)
						}
						d.hooks.at = nil
					}
					e.emitHB(t, e.org, e.pgNow(t).Add(-time.Second).Truncate(time.Millisecond))
					e.pass(t, d, w)
					if _, _, stale := e.hbState(t, e.org); len(e.hbJobs(t, e.org)) <= n0 || stale {
						t.Errorf("the next fresh tick enqueued nothing (stale %v)", stale)
					}
				})
			}
		})
	}
}

// TestHeartbeatBypassesRouting (T16-018, §3.1): under the default route (D) and under a policy
// sending everything to P with a 10 min groupWait, the heartbeat's jobs go only to H, and no
// @heartbeat group or nflog row is written; the groups refuse a @heartbeat row (23514).
func TestHeartbeatBypassesRouting(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			dID := e.cp(t, e.org, "cp-d", true)
			pID := e.cp(t, e.org, "cp-p", false)
			h := e.hbPoint(t, e.org, "hb")
			d, _ := e.hbDispatcher(t)
			w := e.leader(t)
			rule := e.rule(t, e.org, "r1", nil)
			check := func(phase string) {
				t.Helper()
				for _, j := range e.hbJobs(t, e.org) {
					if j.CP != h.String() {
						t.Errorf("%s: a heartbeat job for %s, want only H", phase, j.CP)
					}
				}
				if len(e.hbJobs(t, e.org)) == 0 {
					t.Errorf("%s: no heartbeat job", phase)
				}
				if n := e.n(t, "SELECT count(*) FROM notify_groups WHERE route_id = '@heartbeat' OR group_key = '@heartbeat'"); n != 0 {
					t.Errorf("%s: %d @heartbeat groups", phase, n)
				}
				if n := e.n(t, "SELECT count(*) FROM delivery_jobs WHERE send_at IS NULL AND payload->>'groupKey' = '@heartbeat'"); n != 0 {
					t.Errorf("%s: %d heartbeat payloads outside the schedule", phase, n)
				}
				if n := e.n(t, "SELECT count(*) FROM delivery_jobs WHERE send_at IS NOT NULL AND contact_point_id <> $1", h); n != 0 {
					t.Errorf("%s: %d scheduled jobs to another contact point", phase, n)
				}
			}
			now := e.pgNow(t)
			e.emit(t, e.org, rule, 1, "firing", now, now)
			e.emitHB(t, e.org, now.Add(-time.Second).Truncate(time.Millisecond))
			e.pass(t, d, w)
			check("version 0")
			if n := e.n(t, "SELECT count(*) FROM notify_groups"); n != 1 {
				t.Errorf("version 0: %d groups, want the rule's one", n)
			}
			e.route(t, d, w, e.org, `{"receiver":"cp-p","groupWait":"10m","routes":[]}`)
			e.warp(t, e.org, 30*time.Second)
			now = e.pgNow(t)
			e.emit(t, e.org, rule, 2, "firing", now, now)
			e.emitHB(t, e.org, now.Add(-time.Second).Truncate(time.Millisecond))
			e.pass(t, d, w)
			check("routed")
			if n := e.n(t, "SELECT count(*) FROM delivery_jobs WHERE contact_point_id IN ($1, $2) AND send_at IS NOT NULL", dID, pID); n != 0 {
				t.Errorf("routed: heartbeat jobs to D or P")
			}
			if n := e.n(t, "SELECT count(*) FROM nflog WHERE lineage_id IN (SELECT id FROM nflog_lineages WHERE receiver = $1)", h); n != 0 {
				t.Errorf("%d nflog rows for H", n)
			}
			err := e.db.Tx(itestCtx(t), e.org, func(ctx context.Context, tx *store.OrgTx) error {
				if err := tx.MarkDispatcher(ctx); err != nil { // as this release's dispatcher: past the routing guard
					return err
				}
				return tx.ExecForTest(ctx, `INSERT INTO notify_groups (org_id, group_hash, route_id, group_key, next_flush_at, created_at, fencing)
					VALUES (pulsus_org(), $1, '@heartbeat', '@heartbeat', now(), now(), 1)`, make([]byte, 32))
			})
			if store.SQLState(err) != "23514" {
				t.Errorf("a @heartbeat group insert: %v, want 23514", err)
			}
		})
	}
}

func hexOf(k [32]byte) string {
	const digits = "0123456789abcdef"
	b := make([]byte, 64)
	for i, x := range k {
		b[2*i], b[2*i+1] = digits[x>>4], digits[x&15]
	}
	return string(b)
}
