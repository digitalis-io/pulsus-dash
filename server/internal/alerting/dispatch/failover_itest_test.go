//go:build itest

package dispatch

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"math"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval/evaltest"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/leader"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/policy"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/rules"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/keyhash"
	"github.com/digitalis-io/pulsus-dash/server/internal/lease"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// TestOverdueGroupSurvivesTakeover (r2 #1): the group was ingested, its leader went down past its
// deadline W, and the series resolved and fired again; the successor sends first with the
// original start, then new_alerts with the re-fire and the original resolved.
func TestOverdueGroupSurvivesTakeover(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-a", true)
			r := e.rule(t, e.org, "r", nil)
			d1, _ := e.dispatcher(t, tt)
			t0 := e.clock.Now()
			e.emit(t, e.org, r, 1, "firing", t0, time.Time{})
			e.passAt(t, d1, e.leader(t), t0)
			e.emit(t, e.org, r, 1, "resolved", t0.Add(ms2(500)), time.Time{})
			e.emit(t, e.org, r, 1, "firing", t0.Add(ms2(800)), time.Time{})
			d2, _ := e.dispatcher(t, tt)
			e.passAt(t, d2, e.leader(t), t0.Add(3*time.Second))
			js := e.jobs(t, e.org)
			if jobReasons(js) != "first,new_alerts" {
				t.Fatalf("jobs %s\n%s", jobReasons(js), fmtRows(e.nflog(t, e.org)))
			}
			if a := js[0].Payload.Alerts; len(a) != 1 || !a[0].StartsAt.Equal(t0) {
				t.Errorf("first %+v, want the original start", a)
			}
			a := js[1].Payload.Alerts
			if len(a) != 2 || a[0].Status != "firing" || !a[0].StartsAt.Equal(t0.Add(ms2(800))) || a[1].Status != "resolved" ||
				!a[1].StartsAt.Equal(t0) || a[1].EndsAt == nil || !a[1].EndsAt.Equal(t0.Add(ms2(500))) {
				t.Errorf("new_alerts %+v, want the re-fire and the original resolved", a)
			}
			e.rc.Wait(t, 2, 15*time.Second)
		})
	}
}

// TestCrashBeforeFirstIngest (r3 #3): the dispatcher is enabled; R fires (committed at C) and the
// leader crashes before ingesting it; R resolves at C+30 s; the successor sends exactly first,
// then all_resolved: the deadline comes from the event, not the takeover.
func TestCrashBeforeFirstIngest(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-a", true)
			r := e.rule(t, e.org, "r", nil)
			d1, _ := e.dispatcher(t, tt)
			c0 := e.clock.Now()
			e.passAt(t, d1, e.leader(t), c0.Add(-10*time.Second))
			if e.n(t, "SELECT count(*) FROM dispatch_state WHERE org_id = $1", uuid.UUID(e.org)) != 1 {
				t.Fatal("no dispatch_state after the first pass")
			}
			e.emit(t, e.org, r, 1, "firing", c0, time.Time{})
			e.emit(t, e.org, r, 1, "resolved", c0.Add(30*time.Second), time.Time{})
			d2, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			for range 6 {
				e.passAt(t, d2, w, c0.Add(31*time.Second))
			}
			if got := reasons(e.nflog(t, e.org), false); got != "first,all_resolved" {
				t.Fatalf("nflog %s", got)
			}
			e.rc.Wait(t, 2, 15*time.Second)
		})
	}
}

// TestCatchUpTwoMembers (r4 #1): A is active at W; B is active from W+0.3 s to W+1.5 s; the leader
// is down from W−0.1 s to W+5 s. The successor decides each deadline at its own W: first [A] at
// W, new_alerts [A, B] at W+1 s, some_resolved [B] at W+2 s; exactly one new_alerts job, with B.
func TestCatchUpTwoMembers(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-a", true)
			r := e.rule(t, e.org, "r", nil)
			d1, _ := e.dispatcher(t, tt)
			t0 := e.clock.Now()
			wd := t0.Add(ms2(200))
			e.emit(t, e.org, r, 1, "firing", t0, time.Time{})
			e.passAt(t, d1, e.leader(t), wd.Add(-ms2(100)))
			e.emit(t, e.org, r, 2, "firing", wd.Add(ms2(300)), time.Time{})
			e.emit(t, e.org, r, 2, "resolved", wd.Add(ms2(1500)), time.Time{})
			d2, _ := e.dispatcher(t, tt)
			e.passAt(t, d2, e.leader(t), wd.Add(5*time.Second))
			rows := e.nflog(t, e.org)
			if got := reasons(rows, true); got != "first,new_alerts,some_resolved" {
				t.Fatalf("nflog %s\n%s", got, fmtRows(rows))
			}
			for i, want := range []time.Time{wd, wd.Add(time.Second), wd.Add(2 * time.Second)} {
				if !rows[i].WindowStart.Equal(want) {
					t.Errorf("row %d at %v, want %v", i, rows[i].WindowStart, want)
				}
			}
			if len(rows[0].Firing) != 1 || len(rows[1].Firing) != 2 || len(rows[2].Firing) != 1 || len(rows[2].Resolved) != 1 ||
				rows[2].Resolved[0].K != keyHex(r, 2) {
				t.Errorf("rows\n%s", fmtRows(rows))
			}
			var news []job
			for _, j := range e.jobs(t, e.org) {
				if j.Payload.Reason == "new_alerts" {
					news = append(news, j)
				}
			}
			if len(news) != 1 || len(news[0].Payload.Alerts) != 2 || news[0].Payload.Alerts[1].Fingerprint != "0000000000000002" {
				t.Errorf("new_alerts jobs %+v, want one carrying B", news)
			}
		})
	}
}

// TestEmptyGroupRestartsFromFutureEpisode (r5 #2): A was sent and resolved by W; B fires at W+30 s
// and resolves at W+90 s. Uninterrupted, and with the leader down from W−1 s to W+120 s, B gets
// exactly one first job at B's origin + GroupWait, and A's lineage closed at W.
func TestEmptyGroupRestartsFromFutureEpisode(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		for _, down := range []bool{false, true} {
			name := map[bool]string{false: "uninterrupted", true: "takeover"}[down]
			t.Run(c.Name+"/"+name, func(t *testing.T) {
				e := newEnv(t, c)
				e.cp(t, e.org, "cp-a", true)
				r := e.rule(t, e.org, "r", nil)
				d, _ := e.dispatcher(t, tt)
				w := e.leader(t)
				t0 := e.clock.Now()
				e.emit(t, e.org, r, 1, "firing", t0, time.Time{})
				e.passAt(t, d, w, t0.Add(ms2(200)))
				wd := t0.Add(ms2(1200))
				e.emit(t, e.org, r, 1, "resolved", t0.Add(ms2(500)), time.Time{})
				b0 := wd.Add(30 * time.Second)
				if down {
					e.emit(t, e.org, r, 2, "firing", b0, time.Time{})
					e.emit(t, e.org, r, 2, "resolved", wd.Add(90*time.Second), time.Time{})
					d, _ = e.dispatcher(t, tt)
					w = e.leader(t)
					for range 4 {
						e.passAt(t, d, w, wd.Add(120*time.Second))
					}
				} else {
					e.passAt(t, d, w, wd)
					e.emit(t, e.org, r, 2, "firing", b0, time.Time{})
					e.passAt(t, d, w, b0)
					e.passAt(t, d, w, b0.Add(ms2(200)))
					e.emit(t, e.org, r, 2, "resolved", wd.Add(90*time.Second), time.Time{})
					for range 8 {
						e.passAt(t, d, w, wd.Add(120*time.Second))
					}
				}
				rows := e.nflog(t, e.org)
				var bFirsts []nrow
				for _, row := range rows {
					if row.Reason == "first" && len(row.Firing) == 1 && row.Firing[0].K == keyHex(r, 2) {
						bFirsts = append(bFirsts, row)
					}
				}
				if len(bFirsts) != 1 || !bFirsts[0].WindowStart.Equal(b0.Add(ms2(200))) || bFirsts[0].Jobs != 1 {
					t.Fatalf("B's first rows %+v, want one at B's origin + GroupWait\n%s", bFirsts, fmtRows(rows))
				}
				if rows[0].Closed == nil || !rows[0].Closed.Equal(wd) {
					t.Errorf("A's lineage closed at %v, want %v", rows[0].Closed, wd)
				}
			})
		}
	}
}

// TestBacklogOnFirstStart: the first enablement skips the ended backlog and pages the one series
// still firing, once.
func TestBacklogOnFirstStart(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-a", true)
			r := e.rule(t, e.org, "r", nil)
			t0 := e.clock.Now()
			old := t0.Add(-time.Hour)
			storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO alert_events (org_id, rule_id, labels_hash, kind, idem_key, fencing, body, visible_at)
				SELECT $1, $2::uuid, int8send(1000 + g / 2), 'transition', sha256(int4send(g)), 1,
				  jsonb_build_object('v', 1, 'rule', 'r', 'ruleId', $2::uuid::text, 'version', 1, 'placeholder', false, 'labels', jsonb_build_object('series', g / 2),
				    'from', 'pending', 'to', CASE WHEN g % 2 = 0 THEN 'firing' ELSE 'resolved' END, 'flags', '[]'::jsonb, 'data', 'ok',
				    't', to_char(($3::timestamptz + g * interval '1 second') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), 'value', 1,
				    'severity', 'SEV2', 'notify', true),
				  $3::timestamptz + g * interval '1 second'
				FROM generate_series(0, 499) g`, uuid.UUID(e.org), r, old)
			e.emit(t, e.org, r, 1, "firing", t0.Add(-30*time.Minute), time.Time{})
			d, _ := e.dispatcher(t, tt)
			e.passAt(t, d, e.leader(t), t0)
			if got := e.q("SELECT (enabled_at = $1)::text FROM dispatch_state WHERE org_id = $2", t0, uuid.UUID(e.org)); got != "true" {
				t.Errorf("enabled_at is not the first pass's time")
			}
			ps := e.rc.Wait(t, 1, 15*time.Second)
			e.quiet(t, 1, time.Second)
			if b := posted(t, ps)[0]; b["notificationReason"] != "first" || len(alertsOf(b)) != 1 {
				t.Errorf("POST %v", b)
			}
		})
	}
}

// TestSplitBatchNoStalePage (r2 #3): on first enablement X fires at event 1, 999 events of another
// rule follow, and X's resolution before the deadline is event 1001. The flush waits for X's
// events up to its cutoff: X gets no job.
func TestSplitBatchNoStalePage(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-a", true)
			x := e.rule(t, e.org, "x", nil)
			y := uuid.New()
			c0 := e.clock.Now()
			e.emit(t, e.org, x, 1, "firing", c0, time.Time{})
			storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO alert_events (org_id, rule_id, labels_hash, kind, idem_key, fencing, body, visible_at)
				SELECT $1, $2::uuid, int8send(g), 'transition', sha256(int4send(g)), 1,
				  jsonb_build_object('v', 1, 'rule', 'y', 'ruleId', $2::uuid::text, 'version', 1, 'placeholder', false, 'labels', '{}'::jsonb,
				    'from', 'pending', 'to', 'normal', 'flags', '[]'::jsonb, 'data', 'ok', 't', '2026-12-03T12:00:00.000Z', 'value', 0,
				    'severity', 'SEV2', 'notify', true), $3
				FROM generate_series(2, 1000) g`, uuid.UUID(e.org), y, c0)
			e.emit(t, e.org, x, 1, "resolved", c0.Add(time.Second), time.Time{})
			d, reg := e.dispatcher(t, tt)
			w := e.leader(t)
			e.passAt(t, d, w, c0.Add(10*time.Second))
			e.passAt(t, d, w, c0.Add(10*time.Second))
			e.passAt(t, d, w, c0.Add(12*time.Second))
			if n := len(e.jobs(t, e.org)); n != 0 {
				t.Errorf("%d jobs, want 0\n%s", n, fmtRows(e.nflog(t, e.org)))
			}
			if got := counterOf(t, reg, "dash_alerting_dispatch_deferred_total", ""); got < 1 {
				t.Errorf("deferred_total %v, want ≥ 1", got)
			}
			e.quiet(t, 0, 500*time.Millisecond)
		})
	}
}

// burst inserts n inactive events of rule's series 2..n+1 (a busy rule's flood).
func (e *henv) burst(t *testing.T, org core.OrgID, rule uuid.UUID, n int) {
	t.Helper()
	storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO alert_events (org_id, rule_id, labels_hash, kind, idem_key, fencing, body, visible_at)
		SELECT $1, $2::uuid, int8send(100000 + g), 'transition', sha256(convert_to(gen_random_uuid()::text, 'UTF8')), 1,
		  jsonb_build_object('v', 1, 'rule', 'r', 'ruleId', $2::uuid::text, 'version', 1, 'placeholder', false, 'labels', '{}'::jsonb,
		    'from', 'normal', 'to', 'normal', 'flags', '["stale"]'::jsonb, 'data', 'ok', 't', '2026-12-03T12:00:00.000Z', 'value', 0,
		    'severity', 'SEV2', 'notify', true), now()
		FROM generate_series(1, $3::int) g`, uuid.UUID(org), rule, n)
}

// TestBusyRuleStillFlushes (r3 #4): R is due at W while 1,500 of its own inactive events arrive
// every pass: its first is sent within 3 passes, with R still backlogged.
func TestBusyRuleStillFlushes(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-a", true)
			r := e.rule(t, e.org, "r", nil)
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.emit(t, e.org, r, 1, "firing", t0, time.Time{})
			e.passAt(t, d, w, t0)
			passes := 0
			for len(e.jobs(t, e.org)) == 0 && passes < 3 {
				e.burst(t, e.org, r, 1500)
				e.passAt(t, d, w, t0.Add(ms2(200)))
				passes++
			}
			if js := e.jobs(t, e.org); len(js) != 1 || js[0].Payload.Reason != "first" {
				t.Fatalf("after %d passes: jobs %s", passes, jobReasons(js))
			}
			if n := e.n(t, "SELECT count(*) FROM alert_events WHERE consumed_at IS NULL AND rule_id = $1", r); n == 0 {
				t.Error("R is no longer backlogged; the test did not exercise the cutoff")
			}
		})
	}
}

// TestEpisodeInsideGroupWait: a firing resolved within 100 ms never pages.
func TestEpisodeInsideGroupWait(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-a", true)
			r := e.rule(t, e.org, "r", nil)
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.emit(t, e.org, r, 1, "firing", t0, time.Time{})
			e.emit(t, e.org, r, 1, "resolved", t0.Add(ms2(100)), time.Time{})
			e.passAt(t, d, w, t0.Add(ms2(200)))
			e.passAt(t, d, w, t0.Add(2*time.Second))
			if n := len(e.jobs(t, e.org)); n != 0 {
				t.Errorf("%d jobs, want 0", n)
			}
			if n := e.n(t, "SELECT count(*) FROM notify_groups"); n != 0 {
				t.Errorf("%d groups left, want 0", n)
			}
			e.quiet(t, 0, 500*time.Millisecond)
		})
	}
}

// TestOutboxToJobOnce (itest:outbox-idempotency, T16-013): every dispatcher transaction committed
// twice still writes one nflog row and one job, and the receiver gets one POST.
func TestOutboxToJobOnce(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-a", true)
			r := e.rule(t, e.org, "r", nil)
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			w.twice = true
			t0 := e.clock.Now()
			e.emit(t, e.org, r, 1, "firing", t0, time.Time{})
			e.passAt(t, d, w, t0.Add(ms2(200)))
			e.passAt(t, d, w, t0.Add(ms2(300)))
			if n := e.n(t, "SELECT count(*) FROM nflog"); n != 1 {
				t.Errorf("%d nflog rows, want 1", n)
			}
			if n := len(e.jobs(t, e.org)); n != 1 {
				t.Errorf("%d jobs, want 1", n)
			}
			e.rc.Wait(t, 1, 15*time.Second)
			e.quiet(t, 1, time.Second)
		})
	}
}

// TestTakeoverWaitsForGuardedFlush (ADR-0073 §2): A's flush holds its guard's share lock when B
// takes the lease: B's acquire waits for A's commit, and B then sends nothing new.
func TestTakeoverWaitsForGuardedFlush(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-a", true)
			r := e.rule(t, e.org, "r", nil)
			da, _ := e.dispatcher(t, tt)
			wa := e.leader(t)
			t0 := e.clock.Now()
			e.emit(t, e.org, r, 1, "firing", t0, time.Time{})
			e.passAt(t, da, wa, t0)
			// The pass ingests both organisations, then flushes: hold its third transaction.
			held := make(chan struct{})
			var calls atomic.Int64
			wa.inside = func() {
				if calls.Add(1) == 3 {
					close(held)
					time.Sleep(time.Second)
				}
			}
			e.clock.Set(t0.Add(ms2(200)))
			errA := make(chan error, 1)
			go func() { errA <- da.work(context.Background(), wa) }()
			<-held
			start := time.Now()
			wb := e.leader(t) // blocks on A's share lock until A commits
			waited := time.Since(start)
			if err := <-errA; err != nil {
				t.Fatalf("A's pass: %v", err)
			}
			if waited < 500*time.Millisecond {
				t.Errorf("B acquired after %v, want it to wait for A's flush", waited)
			}
			db, _ := e.dispatcher(t, tt)
			e.passAt(t, db, wb, t0.Add(ms2(200)))
			if n := e.n(t, "SELECT count(*) FROM nflog"); n != 1 {
				t.Errorf("%d nflog rows, want A's one", n)
			}
			if got := e.q("SELECT fence::text FROM nflog"); got != strconv.FormatInt(wa.fence.Token, 10) {
				t.Errorf("the row's fence %s, want A's %d", got, wa.fence.Token)
			}
			e.rc.Wait(t, 1, 15*time.Second)
			e.quiet(t, 1, time.Second)
		})
	}
}

// TestStaleTransactionsAfterTakeover (ADR-0073 §2): A is held before its transaction begins; B
// takes the lease; A's transaction fails with ErrFenced and writes nothing; B sends the one POST.
func TestStaleTransactionsAfterTakeover(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-a", true)
			r := e.rule(t, e.org, "r", nil)
			da, _ := e.dispatcher(t, tt)
			wa := e.leader(t)
			t0 := e.clock.Now()
			e.emit(t, e.org, r, 1, "firing", t0, time.Time{})
			e.clock.Set(t0.Add(ms2(200)))
			gate, held := make(chan struct{}), make(chan struct{})
			wa.before = func() error {
				close(held)
				<-gate
				return nil
			}
			errA := make(chan error, 1)
			go func() { errA <- da.work(context.Background(), wa) }()
			<-held
			wb := e.leader(t)
			close(gate)
			if err := <-errA; !errors.Is(err, core.ErrFenced) {
				t.Fatalf("A's pass: %v, want ErrFenced", err)
			}
			if n := e.n(t, "SELECT count(*) FROM dispatch_state") + e.n(t, "SELECT count(*) FROM nflog"); n != 0 {
				t.Fatalf("A wrote %d rows", n)
			}
			db, _ := e.dispatcher(t, tt)
			e.passAt(t, db, wb, t0.Add(ms2(200)))
			e.rc.Wait(t, 1, 15*time.Second)
			e.quiet(t, 1, time.Second)
		})
	}
}

// TestFairnessUnderLoad (r1 #2): organisation O has more than 1,000 pending events every pass;
// one due group in O and one in P both page within 3 passes of W.
func TestFairnessUnderLoad(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-o", true)
			e.cp(t, e.orgP, "cp-p", true)
			ro, rp := e.rule(t, e.org, "ro", nil), e.rule(t, e.orgP, "rp", nil)
			flood := uuid.New()
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.emit(t, e.org, ro, 1, "firing", t0, time.Time{})
			e.emit(t, e.orgP, rp, 1, "firing", t0, time.Time{})
			e.burst(t, e.org, flood, 1500)
			for range 3 {
				e.burst(t, e.org, flood, 1500)
				e.passAt(t, d, w, t0.Add(ms2(200)))
			}
			if n := len(e.jobs(t, e.org)) + len(e.jobs(t, e.orgP)); n != 2 {
				t.Fatalf("%d jobs after 3 passes, want one per organisation", n)
			}
			e.rc.Wait(t, 2, 15*time.Second)
		})
	}
}

// TestPruneDispatch (§4.7): with RepeatInterval 1 h the cut is now − 25 h. Consumed events older
// than 7 days, an open lineage's rows but the latest sent before the cut, and a closed lineage
// whose latest row is older than the cut are deleted; the rest is kept.
func TestPruneDispatch(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			d, _ := e.dispatcher(t, Timing{GroupWait: ms2(200), GroupInterval: time.Second, RepeatInterval: time.Hour})
			now := time.Now().UTC().Truncate(time.Millisecond)
			cut := now.Add(-25 * time.Hour)
			org := uuid.UUID(e.org)
			old := e.emit(t, e.org, uuid.New(), 1, "normal", now, time.Time{})
			young := e.emit(t, e.org, uuid.New(), 1, "normal", now, time.Time{})
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE alert_events SET consumed_at = $2 WHERE id = $1", old, now.Add(-7*24*time.Hour-time.Second))
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE alert_events SET consumed_at = $2 WHERE id = $1", young, now.Add(-7*24*time.Hour+time.Second))
			// The incident grouper read both (#678: the prune never passes its cursor).
			storetest.Exec(t, e.tdb.SuperURL, "INSERT INTO incident_grouper_state (org_id, after_id, fencing, updated_at) VALUES ($1, $2, 1, now())", org, young)
			open, closed := uuid.New(), uuid.New()
			gh := make([]byte, 32)
			storetest.Exec(t, e.tdb.SuperURL, "INSERT INTO nflog_lineages (org_id, id, receiver, group_hash, last_seq) VALUES ($1, $2, gen_random_uuid(), $3, 3)", org, open, gh)
			storetest.Exec(t, e.tdb.SuperURL, "INSERT INTO nflog_lineages (org_id, id, receiver, group_hash, last_seq, closed_at) VALUES ($1, $2, gen_random_uuid(), $3, 1, $4)",
				org, closed, gh, cut.Add(-time.Second))
			row := func(lineage uuid.UUID, seq int, sent time.Time) {
				storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO nflog (org_id, lineage_id, seq, idem_key, route_id, group_key, firing, resolved,
					firing_set_hash, resolved_set_hash, reason, jobs, window_start, sent_at, fence)
					VALUES ($1, $2, $3, sha256(convert_to(gen_random_uuid()::text, 'UTF8')), 'default', 'g', '[]', '[]', '\x00', '\x00', 'first', 1, $4, $4, 1)`,
					org, lineage, seq, sent)
			}
			row(open, 1, cut.Add(-time.Second))
			row(open, 2, cut.Add(time.Second))
			row(open, 3, now)
			row(closed, 1, cut.Add(-time.Second))
			if _, err := d.Prune(itestCtx(t), now); err != nil {
				t.Fatal(err)
			}
			if e.n(t, "SELECT count(*) FROM alert_events WHERE id = $1", old) != 0 || e.n(t, "SELECT count(*) FROM alert_events WHERE id = $1", young) != 1 {
				t.Error("events: want the older one deleted, the younger kept")
			}
			if got := e.q("SELECT string_agg(seq::text, ',' ORDER BY seq) FROM nflog WHERE lineage_id = $1", open); got != "2,3" {
				t.Errorf("open lineage rows %s, want 2,3", got)
			}
			if e.n(t, "SELECT count(*) FROM nflog_lineages WHERE id = $1", closed)+e.n(t, "SELECT count(*) FROM nflog WHERE lineage_id = $1", closed) != 0 {
				t.Error("the closed lineage was kept")
			}
		})
	}
}

// ---- Tests on the evaluator and real leader candidates. ----

var itestParams = lease.Params{TTL: 6 * time.Second, Renew: time.Second, Poll: 500 * time.Millisecond}

// hookDB wraps a FencedDB: dead fails every transaction before it starts (a crashed process);
// delay sleeps at the start of an evaluator transaction, pause after its work and before COMMIT.
// Only the evaluator's transactions (evalTxKey) are held: every fenced transaction holds the
// lease row FOR SHARE, so holding the dispatcher's too would block the renewals of itestParams'
// 3 s window until the term is lost, and the evaluator's tick never committed (#701).
type hookDB struct {
	inner        leader.FencedDB
	dead         atomic.Bool
	delay, pause atomic.Int64 // nanoseconds
}

func (h *hookDB) FencedTx(ctx context.Context, org core.OrgID, f core.Fence, fn func(context.Context, *store.OrgTx) error) error {
	if h.dead.Load() {
		return errCrash
	}
	if ctx.Value(evalTxKey{}) == nil {
		return h.inner.FencedTx(ctx, org, f, fn)
	}
	return h.inner.FencedTx(ctx, org, f, func(ctx context.Context, tx *store.OrgTx) error {
		if d := time.Duration(h.delay.Load()); d > 0 {
			time.Sleep(d)
		}
		if err := fn(ctx, tx); err != nil {
			return err
		}
		if d := time.Duration(h.pause.Load()); d > 0 {
			time.Sleep(d)
		}
		return nil
	})
}

// evalTxKey marks the context of the evaluator's part of a leader pass (hookDB).
type evalTxKey struct{}

// pnode is one serve process's alerting: its pool, lease, candidate, evaluator and dispatcher,
// with the evaluator then the dispatcher as the leader's pass.
type pnode struct {
	name   string
	db     *store.Db
	l      *lease.Lease
	cand   *leader.Candidate
	d      *Dispatcher
	ev     *eval.Evaluator
	h      *hookDB
	passes atomic.Int64
	cancel context.CancelFunc
	done   chan struct{}
	once   sync.Once
}

type pnodeOpts struct {
	name      string
	src       *evaltest.FakeSource
	evalClock func() time.Time
	timing    Timing
	hook      func(n *pnode, p hookPoint, reason string) error
}

func (e *henv) startNode(t *testing.T, o pnodeOpts) *pnode {
	t.Helper()
	db, err := store.Open(itestCtx(t), e.tdb.AppURL, 16)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(db.Close)
	if err := db.UseLeaseURL(itestCtx(t), e.tdb.AppURL); err != nil {
		t.Fatal(err)
	}
	n := &pnode{name: o.name, db: db, h: &hookDB{inner: db}, done: make(chan struct{})}
	logger := e.logger.With("node", o.name)
	self := core.Member{Instance: uuid.New(), Name: o.name, Version: "test", Roles: []string{"all"}, StartedAt: time.Now()}
	n.l = lease.New(lease.FromDB(db), core.JobAlertingLeader, self.Instance, itestParams, lease.Options{Logger: logger})
	ev := eval.New(eval.Options{DB: db, Source: o.src, Clock: o.evalClock, Logger: logger})
	n.ev = ev
	n.d, err = New(Options{DB: db, Clock: e.clock.Now, PublicURL: "https://dash.example.test", JobLifetime: 24 * time.Hour, Timing: o.timing,
		Logger: logger})
	if err != nil {
		t.Fatal(err)
	}
	if o.hook != nil {
		n.d.hooks.at = func(_ context.Context, p hookPoint, reason string) error { return o.hook(n, p, reason) }
	}
	evalWork := func(ctx context.Context, w *leader.Writer) error {
		return ev.Work(context.WithValue(ctx, evalTxKey{}, true), w)
	}
	work := leader.Sequence(evalWork, func(ctx context.Context, w *leader.Writer) error {
		err := n.d.Work(ctx, w)
		n.passes.Add(1)
		return err
	})
	n.cand = leader.New(leader.Deps{DB: db, Fenced: n.h, Lease: n.l, Org: e.org, Work: work, Self: self, Logger: logger})
	ctx, cancel := context.WithCancel(context.Background())
	n.cancel = cancel
	go ev.Run(ctx)
	go func() { defer close(n.done); n.cand.Run(ctx) }()
	t.Cleanup(n.crash)
	return n
}

// crash ends the node without releasing its lease.
func (n *pnode) crash() {
	n.once.Do(func() {
		n.h.dead.Store(true)
		n.cancel()
		<-n.done
	})
}

func (n *pnode) leading() bool {
	_, ok := n.l.Current()
	return ok
}

// waitPasses waits for k more completed dispatch passes.
func (n *pnode) waitPasses(t *testing.T, k int64) {
	t.Helper()
	target := n.passes.Load() + k
	waitFor(t, 20*time.Second, "dispatch passes", func() bool { return n.passes.Load() >= target })
}

func waitFor(t *testing.T, within time.Duration, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(within)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("%s: not within %v", what, within)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

// evalRule creates a valid threshold rule through the rule service (interval 30 s, for 0).
func (e *henv) evalRule(t *testing.T, title string) uuid.UUID {
	t.Helper()
	b, _ := json.Marshal(map[string]any{"title": title, "ownerTeam": "team", "kind": "threshold",
		"queries":   []map[string]any{{"ref": "A", "lang": "promql", "text": "up"}},
		"condition": map[string]any{"type": "threshold", "ref": "A", "op": "above", "value": 0.5},
		"interval":  "30s", "for": "0", "severity": "SEV2"})
	rc := &core.RequestCtx{Org: e.org, Actor: core.LocalActor(), RequestID: "itest-dispatch", Principal: core.LocalPrincipal, Scope: core.FullTenantScope()}
	r, err := rules.New(e.db, nil).CreateRule(itestCtx(t), rc, b)
	if err != nil {
		t.Fatalf("create rule: %v", err)
	}
	return uuid.MustParse(e.q("SELECT id::text FROM alert_rules WHERE uid = $1", r.UID))
}

// switchSource answers n series per rule, valued 1 while the rule fires and 0 otherwise.
type switchSource struct {
	mu     sync.Mutex
	firing map[uuid.UUID]bool
	n      int
	counts bool  // the query counts log lines
	none   error // answered in place of the series: errNoSeries for no series, or the query's error; errNaN: each answers NaN
}

var errNoSeries, errNaN = errors.New("no series"), errors.New("NaN")

func (s *switchSource) setNone(err error) {
	s.mu.Lock()
	s.none = err
	s.mu.Unlock()
}

func (s *switchSource) set(rule uuid.UUID, on bool) {
	s.mu.Lock()
	s.firing[rule] = on
	s.mu.Unlock()
}

func (s *switchSource) fn(r *eval.Rule, _ time.Time) (eval.Answer, error) {
	s.mu.Lock()
	on, none, counts := s.firing[r.ID], s.none, s.counts
	s.mu.Unlock()
	if errors.Is(none, errNoSeries) {
		return eval.Answer{Counts: counts}, nil
	} else if none != nil && !errors.Is(none, errNaN) {
		return eval.Answer{}, none
	}
	v := 0.0
	if on {
		v = 1
	}
	if none != nil {
		v = math.NaN()
	}
	var a eval.Answer
	for i := 1; i <= s.n; i++ {
		a.Series = append(a.Series, eval.Series{Labels: []keyhash.Label{{Name: "series", Value: string(rune('0' + i))}}, Value: v})
	}
	return a, nil
}

// TestDelayedEvaluatorVisibility (r4 #4, r5 #1): GroupWait runs from the visibility stamp, the
// tick transaction's last statement. (a) A delay inside the tick transaction before the stamp
// does not shorten the wait: visible_at − created_at ≥ the delay; (b) a pause after the stamp and
// before COMMIT shortens it by the pause (the stated contract). In both next_flush_at =
// visible_at + 10 s: at +9.999 s no job, at +10 s one first. (a′) A firing resolved by the
// following tick, before the deadline, is never sent.
func TestDelayedEvaluatorVisibility(t *testing.T) {
	const hold = 1500 * time.Millisecond // inside the fenced transaction's 2 s budget (T11-011)
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-a", true)
			ev := &clock{}
			ev.Real()
			ev.Add(-25 * time.Second)
			src := &switchSource{firing: map[uuid.UUID]bool{}, n: 1}
			e.clock.Set(time.Now())
			n := e.startNode(t, pnodeOpts{name: "a", src: &evaltest.FakeSource{Fn: src.fn}, evalClock: ev.Now,
				timing: Timing{GroupWait: 10 * time.Second, GroupInterval: 5 * time.Minute, RepeatInterval: 4 * time.Hour}})
			waitFor(t, 20*time.Second, "leading", n.leading)
			n.waitPasses(t, 1)
			scenario := func(name string, delay, pause time.Duration, resolve bool) {
				t.Helper()
				r := e.evalRule(t, name)
				src.set(r, true)
				n.h.delay.Store(int64(delay))
				n.h.pause.Store(int64(pause))
				waitFor(t, 30*time.Second, name+": the firing event", func() bool {
					return e.q("SELECT count(*) FROM alert_events WHERE rule_id = $1 AND body->>'to' = 'firing'", r) == "1"
				})
				n.h.delay.Store(0)
				n.h.pause.Store(0)
				lag, _ := strconv.ParseFloat(e.q("SELECT extract(epoch FROM visible_at - created_at)::text FROM alert_events WHERE rule_id = $1 AND body->>'to' = 'firing'", r), 64)
				if delay > 0 && lag < delay.Seconds() {
					t.Errorf("%s: visible_at − created_at = %.3f s, want ≥ %v", name, lag, delay)
				}
				visible, err := time.Parse(time.RFC3339Nano, e.q(`SELECT to_char(visible_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
					FROM alert_events WHERE rule_id = $1 AND body->>'to' = 'firing'`, r))
				if err != nil {
					t.Fatal(err)
				}
				if resolve {
					// The resolving tick is the one right after the firing tick t1: t1 + 30 s, which
					// is before visible_at + 10 s because the evaluator's clock lags 25 s.
					t1, err := time.Parse(time.RFC3339Nano, e.q("SELECT body->>'t' FROM alert_events WHERE rule_id = $1 AND body->>'to' = 'firing'", r))
					if err != nil {
						t.Fatal(err)
					}
					if !t1.Add(30 * time.Second).Before(visible.Add(10 * time.Second)) {
						t.Fatalf("%s: the resolving tick %v is not before the deadline %v", name, t1.Add(30*time.Second), visible.Add(10*time.Second))
					}
					src.set(r, false)
					ev.At(t1.Add(30*time.Second + 100*time.Millisecond))
					waitFor(t, 30*time.Second, name+": the resolving event", func() bool {
						return e.q("SELECT count(*) FROM alert_events WHERE rule_id = $1 AND body->>'to' <> 'firing'", r) != "0"
					})
				}
				waitFor(t, 20*time.Second, name+": the group", func() bool {
					return e.q("SELECT count(*) FROM notify_groups WHERE rule_id = $1", r) == "1" || resolve
				})
				if !resolve {
					if got := e.q("SELECT (next_flush_at = $2::timestamptz + interval '10 seconds')::text FROM notify_groups WHERE rule_id = $1", r, visible); got != "true" {
						t.Errorf("%s: next_flush_at %s, want visible_at + 10 s (%v)", name, e.q("SELECT next_flush_at::text FROM notify_groups WHERE rule_id = $1", r), visible)
					}
				}
				jobsOf := func() int {
					return e.n(t, "SELECT count(*) FROM delivery_jobs WHERE payload->'alerts'->0->>'ruleId' = $1", r.String())
				}
				e.clock.Set(visible.Add(10*time.Second - time.Millisecond))
				n.waitPasses(t, 2)
				if j := jobsOf(); j != 0 {
					t.Errorf("%s: %d jobs at +9.999 s, want 0", name, j)
				}
				e.clock.Set(visible.Add(10 * time.Second))
				n.waitPasses(t, 2)
				want := 1
				if resolve {
					want = 0
				}
				if j := jobsOf(); j != want {
					t.Errorf("%s: %d jobs at +10 s, want %d", name, j, want)
				}
			}
			scenario("delayed", hold, 0, false)
			scenario("delayed-resolved", hold, 0, true)
			scenario("paused", 0, hold, false)
		})
	}
}

// TestDispatchLeaderKilled (itest:alert-ha-failover, dispatch part; ENT-029): two producers
// alternate as leader over 4 rules × 5 series that fire and then resolve, while one delivery
// worker runs throughout. The leader is crashed at C1 (ingest before COMMIT), C2 (after an
// ingest), C3 (a flush after InsertNflog), C4 (after a first) and C5 (after an all_resolved). Each
// group ends with seq 1 first and seq 2 all_resolved on one lineage, the receiver got exactly the
// job keys JobKey(NflogKey(O, lineage, seq), 0), and no event is left unconsumed.
func TestDispatchLeaderKilled(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-a", true)
			src := &switchSource{firing: map[uuid.UUID]bool{}, n: 5}
			var ruleIDs []uuid.UUID
			for i := range 4 {
				ruleIDs = append(ruleIDs, e.evalRule(t, "rule-"+string(rune('a'+i))))
			}
			ev := &clock{}
			ev.Real()
			ev.Add(-25 * time.Second)
			e.clock.Real()
			crashAt := func(point hookPoint, reason string) func(*pnode, hookPoint, string) error {
				return func(n *pnode, p hookPoint, r string) error {
					if p != point || (reason != "" && r != reason) || n.h.dead.Load() {
						return nil
					}
					n.h.dead.Store(true)
					return errCrash
				}
			}
			opts := func(name string, hook func(*pnode, hookPoint, string) error) pnodeOpts {
				return pnodeOpts{name: name, src: &evaltest.FakeSource{Fn: src.fn}, evalClock: ev.Now, timing: tt, hook: hook}
			}
			plan := []struct {
				name string
				hook func(*pnode, hookPoint, string) error
			}{
				{"c1", crashAt(hookIngestBeforeCommit, "")},
				{"c2", crashAt(hookIngestCommitted, "")},
				{"c3", crashAt(hookFlushAfterNflog, "first")},
				{"c4", crashAt(hookFlushCommitted, "first")},
				{"c5", crashAt(hookFlushCommitted, "all_resolved")},
				{"last", nil},
			}
			for _, r := range ruleIDs {
				src.set(r, true)
			}
			cur := e.startNode(t, opts(plan[0].name, plan[0].hook))
			waitFor(t, 20*time.Second, "the first leader", cur.leading)
			for i := 1; i < len(plan); i++ {
				next := e.startNode(t, opts(plan[i].name, plan[i].hook))
				if plan[i-1].name == "c5" {
					// C5 needs the resolutions: wait for every first, then resolve.
					waitFor(t, 60*time.Second, "four firsts", func() bool { return e.n(t, "SELECT count(*) FROM nflog WHERE reason = 'first'") == 4 })
					for _, r := range ruleIDs {
						src.set(r, false)
					}
					ev.Add(30 * time.Second)
				}
				waitFor(t, 90*time.Second, plan[i-1].name+" crash point", cur.h.dead.Load)
				cur.crash()
				waitFor(t, 30*time.Second, plan[i].name+" takes over", next.leading)
				cur = next
			}
			waitFor(t, 60*time.Second, "four all_resolved", func() bool {
				return e.n(t, "SELECT count(*) FROM nflog WHERE reason = 'all_resolved'") == 4
			})
			waitFor(t, 30*time.Second, "the outbox consumed", func() bool {
				return e.n(t, "SELECT count(*) FROM alert_events WHERE consumed_at IS NULL") == 0
			})
			rows := e.nflog(t, e.org)
			perGroup := map[string][]nrow{}
			for _, row := range rows {
				gk := e.q("SELECT group_key FROM nflog WHERE idem_key = decode($1, 'hex')", row.Key)
				perGroup[gk] = append(perGroup[gk], row)
			}
			// The expected deliveries come from the four groups, not from what the producers
			// recorded: each group's one lineage, seq 1 (first) and 2 (all_resolved), integration 0.
			want := map[string]bool{}
			for _, r := range ruleIDs {
				gk := GroupKey(r)
				rs := perGroup[gk]
				if len(rs) == 0 {
					t.Errorf("no nflog row for group %s", gk)
					continue
				}
				if reasons(rs, false) != "first,all_resolved" || rs[0].Seq != 1 || rs[1].Seq != 2 || rs[0].Lineage != rs[1].Lineage {
					t.Errorf("group %s:\n%s", gk, fmtRows(rs))
				}
				if len(rs[0].Firing) != 5 {
					t.Errorf("group %s first carries %d alerts, want 5", gk, len(rs[0].Firing))
				}
				for _, row := range rs[:min(2, len(rs))] {
					if row.Jobs != 1 {
						t.Errorf("group %s seq %d (%s) recorded %d jobs, want 1", gk, row.Seq, row.Reason, row.Jobs)
					}
				}
				lin := uuid.MustParse(rs[0].Lineage)
				for seq := int64(1); seq <= 2; seq++ {
					nk := NflogKey(e.org, lin, seq)
					jk := notify.JobKey(nk[:], 0)
					want[hex.EncodeToString(jk[:])] = true
				}
			}
			if len(perGroup) != 4 || len(want) != 8 {
				t.Fatalf("%d groups in nflog and %d expected keys, want 4 and 8\n%s", len(perGroup), len(want), fmtRows(rows))
			}
			persisted := map[string]bool{}
			for _, j := range e.jobs(t, e.org) {
				persisted[j.Key] = true
			}
			if n := len(e.jobs(t, e.org)); n != 8 || mustJSON(persisted) != mustJSON(want) {
				t.Errorf("persisted job keys %v (%d jobs), want %v", persisted, n, want)
			}
			ps := e.rc.Wait(t, len(want), 30*time.Second)
			e.quiet(t, len(want), time.Second)
			got := map[string]bool{}
			for _, p := range ps {
				got[strings.Trim(p.Header.Get("Idempotency-Key"), `"`)] = true
			}
			if len(got) != len(ps) || mustJSON(got) != mustJSON(want) {
				t.Errorf("received keys %v (%d POSTs), want the 8 expected keys %v", got, len(ps), want)
			}
		})
	}
}

// TestSlowIngestStillFlushes (code review r1 #2): an ingest that runs longer than the whole pass
// budget (a backlog whose batch takes 1.6 s) is cut at its share and rolled back, and the flush
// keeps its share: an unrelated due group of the same organisation still enqueues while the
// backlog persists; the next batch is smaller.
func TestSlowIngestStillFlushes(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-a", true)
			r := e.rule(t, e.org, "r", nil)
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.emit(t, e.org, r, 1, "firing", t0, time.Time{})
			e.passAt(t, d, w, t0)
			e.burst(t, e.org, uuid.New(), 1500)
			d.o.Budget = defaultBudget
			d.hooks.at = func(ctx context.Context, p hookPoint, _ string) error {
				if p == hookIngestBeforeCommit {
					time.Sleep(1600 * time.Millisecond) // a slow batch, past the 1.5 s pass budget
				}
				return nil
			}
			e.passAt(t, d, w, t0.Add(ms2(200)))
			if js := e.jobs(t, e.org); len(js) != 1 || js[0].Payload.Reason != "first" {
				t.Fatalf("jobs %s, want R's first despite the slow ingest", jobReasons(js))
			}
			if n := e.n(t, "SELECT count(*) FROM alert_events WHERE consumed_at IS NULL"); n == 0 {
				t.Error("the backlog was consumed; the test did not exercise a slow ingest")
			}
			if got := d.batch[e.org]; got >= ingestBatch {
				t.Errorf("next batch %d, want it smaller after a batch missed its share", got)
			}
			e.rc.Wait(t, 1, 15*time.Second)
		})
	}
}

// TestPruneAllowance (code review r1 #3): the nflog rows of open lineages and of dead lineages
// share one allowance per run; a dead lineage keeps its latest row until it is removed; the
// counts are the rows deleted. Successive runs cross the boundary.
func TestPruneAllowance(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			d, _ := e.dispatcher(t, Timing{GroupWait: ms2(200), GroupInterval: time.Second, RepeatInterval: time.Hour})
			d.pruneBatch = 5
			now := time.Now().UTC().Truncate(time.Millisecond)
			old := now.Add(-26 * time.Hour)
			org := uuid.UUID(e.org)
			gh := make([]byte, 32)
			row := func(lineage uuid.UUID, seq int) {
				storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO nflog (org_id, lineage_id, seq, idem_key, route_id, group_key, firing, resolved,
					firing_set_hash, resolved_set_hash, reason, jobs, window_start, sent_at, fence)
					VALUES ($1, $2, $3, sha256(convert_to(gen_random_uuid()::text, 'UTF8')), 'default', 'g', '[]', '[]', '\x00', '\x00', 'first', 1, $4, $4, 1)`,
					org, lineage, seq, old)
			}
			open := uuid.New()
			storetest.Exec(t, e.tdb.SuperURL, "INSERT INTO nflog_lineages (org_id, id, receiver, group_hash, last_seq) VALUES ($1, $2, gen_random_uuid(), $3, 5)", org, open, gh)
			for seq := 1; seq <= 5; seq++ {
				row(open, seq)
			}
			var dead []uuid.UUID
			for range 3 {
				id := uuid.New()
				dead = append(dead, id)
				storetest.Exec(t, e.tdb.SuperURL, "INSERT INTO nflog_lineages (org_id, id, receiver, group_hash, last_seq, closed_at) VALUES ($1, $2, gen_random_uuid(), $3, 2, $4)",
					org, id, gh, old)
				row(id, 1)
				row(id, 2)
			}
			total := func() int { return e.n(t, "SELECT count(*) FROM nflog") }
			for run, want := range []struct{ nflog, lineages int64 }{{5, 0}, {5, 3}, {0, 0}} {
				before := total()
				cnt, err := d.Prune(itestCtx(t), now)
				if err != nil {
					t.Fatal(err)
				}
				if deleted := before - total(); int64(deleted) != cnt.Nflog || cnt.Nflog != want.nflog || cnt.Lineages != want.lineages {
					t.Errorf("run %d: deleted %d rows, counted %+v, want %+v", run+1, deleted, cnt, want)
				}
				for _, id := range dead {
					if e.n(t, "SELECT count(*) FROM nflog_lineages WHERE id = $1", id) == 1 &&
						e.n(t, "SELECT count(*) FROM nflog WHERE lineage_id = $1 AND seq = 2", id) != 1 {
						t.Errorf("run %d: dead lineage %s lost its latest row before it was removed", run+1, id)
					}
				}
			}
			if got := e.q("SELECT string_agg(seq::text, ',') FROM nflog WHERE lineage_id = $1", open); got != "5" {
				t.Errorf("open lineage rows %s, want only its latest", got)
			}
		})
	}
}

// TestIngestShrinksToFit (code review r2 #2): the ten oldest events take longer than the ingest
// share (60 ms each against 500 ms) but fewer fit: the batch keeps halving below ten, the oldest
// pending id advances, and a firing behind them enqueues.
func TestIngestShrinksToFit(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-a", true)
			r := e.rule(t, e.org, "r", nil)
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.passAt(t, d, w, t0) // the organisation's enablement, before the backlog
			y := uuid.New()
			for i := range 10 {
				e.emit(t, e.org, y, byte(i+1), "normal", t0, time.Time{})
			}
			e.emit(t, e.org, r, 1, "firing", t0, time.Time{})
			d.o.Budget = defaultBudget
			d.hooks.at = func(ctx context.Context, p hookPoint, n string) error {
				if p == hookIngestBeforeCommit {
					k, _ := strconv.Atoi(n)
					time.Sleep(time.Duration(k) * 60 * time.Millisecond)
				}
				return nil
			}
			oldest := func() string {
				return e.q("SELECT coalesce(min(id), 0)::text FROM alert_events WHERE consumed_at IS NULL")
			}
			first := oldest()
			for pass := 0; pass < 20 && len(e.jobs(t, e.org)) == 0; pass++ {
				e.passAt(t, d, w, t0.Add(5*time.Second))
			}
			if got := oldest(); got == first {
				t.Errorf("the oldest pending event is still %s", got)
			}
			if js := e.jobs(t, e.org); len(js) != 1 || js[0].Payload.Reason != "first" {
				t.Fatalf("jobs %s, want the firing behind the slow events to enqueue (batch %d)", jobReasons(js), d.batch[e.org])
			}
		})
	}
}

// TestStalledGroupDoesNotStarve (code review r2 #3): the older of two due groups times out on every
// flush (its transaction outlives the fenced budget); the next pass visits the other group first,
// which enqueues, while the stalled group keeps its original deadline.
func TestStalledGroupDoesNotStarve(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-a", true)
			ra, rb := e.rule(t, e.org, "ra", nil), e.rule(t, e.org, "rb", nil)
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.emit(t, e.org, ra, 1, "firing", t0, time.Time{})
			e.emit(t, e.org, rb, 1, "firing", t0.Add(ms2(100)), time.Time{})
			e.passAt(t, d, w, t0)
			deadline := e.q("SELECT next_flush_at::text FROM notify_groups WHERE rule_id = $1", ra)
			d.o.Budget = defaultBudget
			d.hooks.at = func(ctx context.Context, p hookPoint, gk string) error {
				if p == hookFlushBeforeSnapshot && gk == GroupKey(ra) {
					return stall(ctx, 2200*time.Millisecond) // past the fenced transaction's 2 s budget
				}
				return nil
			}
			for range 3 {
				e.passAt(t, d, w, t0.Add(time.Second))
			}
			var reasonsB []string
			for _, j := range e.jobs(t, e.org) {
				if j.Payload.Alerts[0].RuleID == rb {
					reasonsB = append(reasonsB, j.Payload.Reason)
				}
			}
			if len(reasonsB) != 1 || reasonsB[0] != "first" {
				t.Errorf("rb jobs %v, want its first despite ra timing out", reasonsB)
			}
			if got := e.q("SELECT next_flush_at::text FROM notify_groups WHERE rule_id = $1", ra); got != deadline {
				t.Errorf("ra's deadline moved from %s to %s", deadline, got)
			}
			if n := e.n(t, "SELECT count(*) FROM delivery_jobs WHERE payload->'alerts'->0->>'ruleId' = $1", ra.String()); n != 0 {
				t.Errorf("ra has %d jobs, want 0 while it times out", n)
			}
		})
	}
}

// TestStalledGroupsTakeTurns (code review r3 #1): A always times out; B times out once, then
// recovers. The stalled groups are retried one per pass, in turn, after the healthy ones: B
// enqueues exactly once, and A stays due at its original deadline.
func TestStalledGroupsTakeTurns(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-a", true)
			ra, rb := e.rule(t, e.org, "ra", nil), e.rule(t, e.org, "rb", nil)
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.emit(t, e.org, ra, 1, "firing", t0, time.Time{})
			e.emit(t, e.org, rb, 1, "firing", t0.Add(ms2(100)), time.Time{})
			e.passAt(t, d, w, t0)
			deadline := e.q("SELECT next_flush_at::text FROM notify_groups WHERE rule_id = $1", ra)
			var bTries atomic.Int64
			d.o.Budget = defaultBudget
			d.hooks.at = func(ctx context.Context, p hookPoint, gk string) error {
				if p != hookFlushBeforeSnapshot {
					return nil
				}
				if gk == GroupKey(ra) || (gk == GroupKey(rb) && bTries.Add(1) == 1) {
					return stall(ctx, 2200*time.Millisecond) // past the fenced transaction's 2 s budget
				}
				return nil
			}
			jobsOf := func(r uuid.UUID) int {
				return e.n(t, "SELECT count(*) FROM delivery_jobs WHERE payload->'alerts'->0->>'ruleId' = $1", r.String())
			}
			for pass := 0; pass < 6 && jobsOf(rb) == 0; pass++ {
				e.passAt(t, d, w, t0.Add(time.Second))
			}
			e.passAt(t, d, w, t0.Add(time.Second))
			if n := jobsOf(rb); n != 1 {
				t.Errorf("rb has %d jobs, want exactly one after its recovery (%d attempts)", n, bTries.Load())
			}
			if bTries.Load() < 2 {
				t.Errorf("rb was tried %d times, want a timeout and then a retry", bTries.Load())
			}
			if n := jobsOf(ra); n != 0 {
				t.Errorf("ra has %d jobs, want 0 while it times out", n)
			}
			if got := e.q("SELECT next_flush_at::text FROM notify_groups WHERE rule_id = $1", ra); got != deadline {
				t.Errorf("ra's deadline moved from %s to %s", deadline, got)
			}
		})
	}
}

// TestIngestSingletons (code review r3 #2): every batch larger than one event misses the ingest
// share and a single event fits: the batch goes down to one, and each singleton commit advances
// the oldest pending id by one event, until the firing behind the backlog enqueues.
func TestIngestSingletons(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-a", true)
			r := e.rule(t, e.org, "r", nil)
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.passAt(t, d, w, t0)
			y := uuid.New()
			for i := range 5 {
				e.emit(t, e.org, y, byte(i+1), "normal", t0, time.Time{})
			}
			e.emit(t, e.org, r, 1, "firing", t0, time.Time{})
			d.o.Budget = defaultBudget
			d.hooks.at = func(ctx context.Context, p hookPoint, n string) error {
				if k, _ := strconv.Atoi(n); p == hookIngestBeforeCommit && k > 1 {
					time.Sleep(600 * time.Millisecond) // more than one event misses the 500 ms share
				}
				return nil
			}
			pending := func() (int, int) {
				row, err := e.super.Rows("SELECT count(*)::text, coalesce(min(id), 0)::text FROM alert_events WHERE consumed_at IS NULL")
				if err != nil {
					t.Fatal(err)
				}
				n, _ := strconv.Atoi(row[0][0])
				id, _ := strconv.Atoi(row[0][1])
				return n, id
			}
			n0, id0 := pending()
			advances := 0
			for pass := 0; pass < 40 && n0 > 0; pass++ {
				e.passAt(t, d, w, t0.Add(5*time.Second))
				n, id := pending()
				switch {
				case n == n0:
				case n == n0-1 && (id > id0 || n == 0):
					advances++
				default:
					t.Fatalf("pass %d: pending %d (oldest %d) after %d (oldest %d), want one event per commit", pass, n, id, n0, id0)
				}
				n0, id0 = n, id
			}
			if n0 != 0 || advances != 6 {
				t.Fatalf("%d events left after %d singleton commits", n0, advances)
			}
			e.passAt(t, d, w, t0.Add(5*time.Second))
			if js := e.jobs(t, e.org); len(js) != 1 || js[0].Payload.Reason != "first" {
				t.Errorf("jobs %s, want the firing behind the backlog to enqueue", jobReasons(js))
			}
		})
	}
}

// TestRecoveredGroupUnderLoad (code review r4): five healthy groups stay due on every pass and
// their flushes (300 ms each) use the whole flush budget; B times out once, then recovers. B's
// stalled turn comes first in the next pass, so it enqueues exactly once, while the healthy
// groups keep progressing.
func TestRecoveredGroupUnderLoad(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-a", true)
			rb := e.rule(t, e.org, "rb", nil)
			healthy := map[string]uuid.UUID{}
			for i := range 5 {
				r := e.rule(t, e.org, "h"+strconv.Itoa(i), nil)
				healthy[GroupKey(r)] = r
			}
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.emit(t, e.org, rb, 1, "firing", t0, time.Time{})
			for _, r := range healthy {
				e.emit(t, e.org, r, 1, "firing", t0, time.Time{})
			}
			e.passAt(t, d, w, t0)
			var bTries atomic.Int64
			d.o.Budget = defaultBudget
			d.hooks.at = func(ctx context.Context, p hookPoint, gk string) error {
				if p != hookFlushBeforeSnapshot {
					return nil
				}
				if _, ok := healthy[gk]; ok {
					return stall(ctx, 300*time.Millisecond) // five of these exceed the flush budget
				}
				if gk == GroupKey(rb) && bTries.Add(1) == 1 {
					return stall(ctx, 2200*time.Millisecond) // the one timeout
				}
				return nil
			}
			jobsOf := func(r uuid.UUID) int {
				return e.n(t, "SELECT count(*) FROM delivery_jobs WHERE payload->'alerts'->0->>'ruleId' = $1", r.String())
			}
			healthyDone := func() int {
				n := 0
				for _, r := range healthy {
					if jobsOf(r) > 0 {
						n++
					}
				}
				return n
			}
			// Every pass is a group interval later, so every healthy group is due again.
			const passes = 6
			var progress []int
			for k := range passes {
				e.passAt(t, d, w, t0.Add(ms2(200)+time.Duration(k)*time.Second))
				progress = append(progress, healthyDone())
			}
			if n := jobsOf(rb); n != 1 {
				t.Errorf("rb has %d jobs after %d passes, want exactly one (%d attempts)", n, passes, bTries.Load())
			}
			if bTries.Load() < 2 {
				t.Errorf("rb was tried %d times, want its timeout and a retry", bTries.Load())
			}
			if progress[len(progress)-1] != len(healthy) {
				t.Errorf("healthy groups with their first, per pass: %v, want all 5 progressing", progress)
			}
		})
	}
}

// TestPassStopsAtBudget (#784): a pass starts no flush once its budget is spent, and the next passes
// go on with the groups it left.
func TestPassStopsAtBudget(t *testing.T) {
	const groups = 5
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-a", true)
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			for i := range groups {
				e.emit(t, e.org, e.rule(t, e.org, "r"+strconv.Itoa(i), nil), 1, "firing", t0, time.Time{})
			}
			e.passAt(t, d, w, t0)
			d.o.Budget = 600 * time.Millisecond // the flush gets at least 400 ms, and at most 600 ms
			d.hooks.at = func(ctx context.Context, p hookPoint, _ string) error {
				if p == hookFlushBeforeSnapshot {
					return stall(ctx, 300*time.Millisecond) // a third flush starts at 600 ms or later
				}
				return nil
			}
			e.passAt(t, d, w, t0.Add(ms2(200)))
			if n := len(e.jobs(t, e.org)); n > 2 {
				t.Errorf("one pass flushed %d groups, want at most 2 within its budget", n)
			}
			for pass := 0; pass < 20 && len(e.jobs(t, e.org)) < groups; pass++ {
				e.passAt(t, d, w, t0.Add(ms2(200)))
			}
			if n := len(e.jobs(t, e.org)); n != groups {
				t.Errorf("%d groups flushed in the end, want %d", n, groups)
			}
		})
	}
}

// stall holds a transaction for d as a stalled statement would: it returns early with the
// context's error when the transaction's deadline passes first.
func stall(ctx context.Context, d time.Duration) error {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-t.C:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// TestLoneSlowRecoveredGroup (code review r5 #1): a lone stalled group that recovered but whose
// flush takes 900 ms, more than the leading cap: with no healthy group due, its leading turn runs
// under the normal fenced deadline, and it gets exactly one job.
func TestLoneSlowRecoveredGroup(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-a", true)
			r := e.rule(t, e.org, "r", nil)
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.emit(t, e.org, r, 1, "firing", t0, time.Time{})
			e.passAt(t, d, w, t0)
			var tries atomic.Int64
			d.o.Budget = defaultBudget
			d.hooks.at = func(ctx context.Context, p hookPoint, gk string) error {
				if p != hookFlushBeforeSnapshot || gk != GroupKey(r) {
					return nil
				}
				if tries.Add(1) == 1 {
					return stall(ctx, 2200*time.Millisecond) // the one timeout
				}
				return stall(ctx, 900*time.Millisecond) // recovered, but slow
			}
			for k := range 4 {
				e.passAt(t, d, w, t0.Add(ms2(200)+time.Duration(k)*ms2(100)))
			}
			if n := len(e.jobs(t, e.org)); n != 1 {
				t.Errorf("%d jobs after %d attempts, want exactly one", n, tries.Load())
			}
		})
	}
}

// TestSlowRecoveredGroupUnderLoad (code review r5 #1): under load (five healthy groups due on
// every pass, 300 ms each), a recovered stalled group whose flush takes 900 ms exceeds the
// leading cap; every third consecutive leading attempt runs under the normal deadline, so it gets
// its job within three of its turns.
func TestSlowRecoveredGroupUnderLoad(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-a", true)
			rb := e.rule(t, e.org, "rb", nil)
			healthy := map[string]bool{}
			var hs []uuid.UUID
			for i := range 5 {
				r := e.rule(t, e.org, "h"+strconv.Itoa(i), nil)
				healthy[GroupKey(r)] = true
				hs = append(hs, r)
			}
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.emit(t, e.org, rb, 1, "firing", t0, time.Time{})
			for _, r := range hs {
				e.emit(t, e.org, r, 1, "firing", t0, time.Time{})
			}
			e.passAt(t, d, w, t0)
			var bTries atomic.Int64
			d.o.Budget = defaultBudget
			d.hooks.at = func(ctx context.Context, p hookPoint, gk string) error {
				if p != hookFlushBeforeSnapshot {
					return nil
				}
				if healthy[gk] {
					return stall(ctx, 300*time.Millisecond)
				}
				if gk == GroupKey(rb) {
					if bTries.Add(1) == 1 {
						return stall(ctx, 2200*time.Millisecond) // the one timeout
					}
					return stall(ctx, 900*time.Millisecond)
				}
				return nil
			}
			jobsOf := func(r uuid.UUID) int {
				return e.n(t, "SELECT count(*) FROM delivery_jobs WHERE payload->'alerts'->0->>'ruleId' = $1", r.String())
			}
			turnsAtJob := int64(-1)
			for k := range 8 {
				e.passAt(t, d, w, t0.Add(ms2(200)+time.Duration(k)*time.Second))
				if turnsAtJob < 0 && jobsOf(rb) > 0 {
					turnsAtJob = bTries.Load() - 1 // the attempts after the timeout
				}
			}
			if n := jobsOf(rb); n != 1 {
				t.Fatalf("rb has %d jobs, want exactly one", n)
			}
			if turnsAtJob < 1 || turnsAtJob > 3 {
				t.Errorf("rb enqueued after %d turns since its timeout, want within 3", turnsAtJob)
			}
		})
	}
}

// TestLeadingTurnIsOneDeadline (code review r5 #2): an overdue stalled group (five deadlines
// behind, 550 ms per flush) beside a healthy due group: the leading turn flushes one deadline,
// no catch-up, and the healthy group gets its attempt in the same pass.
func TestLeadingTurnIsOneDeadline(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-a", true)
			rs, rh := e.rule(t, e.org, "rs", nil), e.rule(t, e.org, "rh", nil)
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.emit(t, e.org, rs, 1, "firing", t0, time.Time{})
			e.passAt(t, d, w, t0)
			var sTries, hTries atomic.Int64
			d.o.Budget = defaultBudget
			d.hooks.at = func(ctx context.Context, p hookPoint, gk string) error {
				if p != hookFlushBeforeSnapshot {
					return nil
				}
				switch gk {
				case GroupKey(rs):
					if sTries.Add(1) == 1 {
						return stall(ctx, 2200*time.Millisecond) // the one timeout: rs is stalled
					}
					return stall(ctx, 550*time.Millisecond)
				case GroupKey(rh):
					hTries.Add(1)
				}
				return nil
			}
			e.passAt(t, d, w, t0.Add(ms2(200)))
			if sTries.Load() != 1 {
				t.Fatalf("rs tried %d times, want its one timeout", sTries.Load())
			}
			e.emit(t, e.org, rh, 1, "firing", t0.Add(5*time.Second), time.Time{})
			e.passAt(t, d, w, t0.Add(ms2(5300)))
			if got := sTries.Load(); got != 2 {
				t.Errorf("rs flushed %d times in the pass, want one deadline (catch-up waits)", got-1)
			}
			if hTries.Load() == 0 {
				t.Error("the healthy group got no attempt in the pass")
			}
			if n := e.n(t, "SELECT count(*) FROM delivery_jobs WHERE payload->'alerts'->0->>'ruleId' = $1", rh.String()); n != 1 {
				t.Errorf("rh has %d jobs, want its first", n)
			}
		})
	}
}

// TestIncidentRouteFailover (#694 §4.5, T16-013): term 1 places an incident's episode and records
// its route, then crashes before the flush (or inside the ingest, which rolls the record back);
// term 2 sends one page: one nflog row, one job, in the incident's group, and the route is
// recorded once.
func TestIncidentRouteFailover(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			for _, crash := range []hookPoint{hookFlushBeforeSnapshot, hookIngestBeforeCommit} {
				e := newEnv(t, c)
				e.cp(t, e.org, "cp-w", true)
				a := e.ruleT(t, e.org, "a", "A")
				d1, _ := e.dispatcher(t, tt)
				w1 := e.leader(t)
				ig := e.incGrouper(t, w1)
				t0 := e.clock.Now()
				e.route(t, d1, w1, e.org, incidentTree)
				e.fireI(t, e.org, a, 1, "firing", t0, "e1")
				e.group(t, ig, w1)
				d1.withHook(func(_ context.Context, p hookPoint, _ string) error {
					if p == crash {
						return errors.New("crash")
					}
					return nil
				})
				e.passTimes(t, d1, w1, t0, 0, 10*time.Second)
				recorded := e.n(t, "SELECT count(*) FROM incident_routes")
				if want := map[hookPoint]int{hookFlushBeforeSnapshot: 1, hookIngestBeforeCommit: 0}[crash]; recorded != want || len(e.jobs(t, e.org)) != 0 {
					t.Fatalf("crash %d: term 1 left %d records and %d jobs, want %d and none", crash, recorded, len(e.jobs(t, e.org)), want)
				}
				d2, _ := e.dispatcher(t, tt)
				w2 := e.leader(t)
				e.passTimes(t, d2, w2, t0, 10*time.Second, 11*time.Second, 12*time.Second)
				key := policy.IncidentKey("cp-w", e.incID(t, e.org, 1))
				js := e.jobs(t, e.org)
				if len(js) != 1 || js[0].Payload.GroupKey != key || len(e.nflog(t, e.org)) != 1 {
					t.Errorf("crash %d: %d jobs (%v), %d nflog rows; want one page in %s", crash, len(js), e.groupKeys(t, e.org), len(e.nflog(t, e.org)), key)
				}
				if got := e.q("SELECT string_agg(group_key, ',') FROM incident_routes"); got != key {
					t.Errorf("crash %d: incident_routes %q, want one row %s", crash, got, key)
				}
			}
		})
	}
}

// TestOwnerOfOriginFailover (T16-013, #703 §4.1): the deadline that moves incident 1 from cp-a to
// cp-b crashes after its reset row (before commit); the next leader decides it: exactly one reset,
// one supersede and one first to cp-b.
func TestOwnerOfOriginFailover(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			o, _, _ := pageOwnerOnce(t, c)
			o.waitPosts(t, "cp-a", 1)
			o.f.set(o.org, "e1", "cp-b")
			o.d.withHook(func(_ context.Context, p hookPoint, reason string) error {
				if p == hookFlushAfterNflog && reason == "reset" {
					return errCrash
				}
				return nil
			})
			o.deadline(t, 71*time.Second)
			if got := reasons(o.nflog(t, o.org), true); got != "first" || o.n(t, "SELECT count(*) FROM nflog_lineages WHERE superseded_at IS NOT NULL") != 0 {
				t.Fatalf("term 1 left nflog %s and a superseded lineage, want nothing", got)
			}
			d2, _ := o.ownerDispatcher(t, o.f)
			w2 := o.leader(t)
			o.at(72 * time.Second)
			o.pass(t, d2, w2)
			o.at(73 * time.Second)
			o.pass(t, d2, w2)
			if got := sortedReasons(o.nflog(t, o.org)); got != "first,first,reset" {
				t.Errorf("nflog %s, want first, reset, first", got)
			}
			if got := o.lineages(t); got != "cp-a:true:true cp-b:false:false" {
				t.Errorf("lineages %s, want A closed and superseded once, B open", got)
			}
			if got := o.pages(t); got != "first@cp-a first@cp-b" {
				t.Errorf("pages %s, want first@cp-a first@cp-b", got)
			}
		})
	}
}
