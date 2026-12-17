package eval_test

import (
	"testing"
	"testing/synctest"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval/evaltest"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// The heartbeat queue under backlog (#737 code review r2 #1, T16-018): one pending result per
// organisation (the newest tick), no write of a tick older than 40 s, and bounded parallel writes.

// hbFresh is T16-018's freshness window: the dispatcher ignores an older tick.
const hbFresh = 40 * time.Second

// hbOrgs returns n organisations with a heartbeat contact point.
func hbOrgs(n int, tag byte) []core.OrgID {
	out := make([]core.OrgID, n)
	for i := range out {
		out[i] = core.OrgID(uuid.UUID{tag, 14: byte(i >> 8), 15: byte(i + 1)}) //nolint:gosec // the low 16 bits
	}
	return out
}

// hbOutcomes reads dash_alerting_heartbeat_ticks_total by outcome.
func hbOutcomes(t *testing.T, reg *prometheus.Registry) map[string]float64 {
	t.Helper()
	mfs, err := reg.Gather()
	if err != nil {
		t.Fatal(err)
	}
	out := map[string]float64{}
	for _, mf := range mfs {
		if mf.GetName() != "dash_alerting_heartbeat_ticks_total" {
			continue
		}
		for _, m := range mf.GetMetric() {
			for _, l := range m.GetLabel() {
				if l.GetName() == "outcome" {
					out[l.GetValue()] = m.GetCounter().GetValue()
				}
			}
		}
	}
	return out
}

func metricsFor(t *testing.T) (*eval.Metrics, *prometheus.Registry) {
	t.Helper()
	reg := prometheus.NewRegistry()
	m, err := eval.NewMetrics(reg)
	if err != nil {
		t.Fatal(err)
	}
	return m, reg
}

// TestHeartbeatBacklogFresh (T16-018): 150 organisations whose heartbeat writes take 500 ms each
// (75 s one after another, past the 40 s window) alongside healthy rules: every committed heartbeat
// is at most 40 s old when its write starts, every organisation commits one at least every 60 s
// once warm, and progress marks stay under 10 s apart.
func TestHeartbeatBacklogFresh(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		const delay = 500 * time.Millisecond
		db := newFakeDB()
		db.hbDelay = delay
		db.hbOrgs = hbOrgs(150, 0xc0)
		addRules(t, db, 20)
		h := newHarness(t, db, &evaltest.FakeSource{Fn: valueA}, eval.Options{Workers: 8})
		start := time.Now()
		h.run(180 * time.Second)
		end := time.Now()
		warm := start.Add(60 * time.Second)
		bad := 0
		for _, e := range db.heartbeats() {
			if age := e.at.Add(-delay).Sub(e.tick); age > hbFresh && bad < 3 {
				bad++
				t.Errorf("org %v: tick %v written %v after it (> 40 s)", e.org, e.tick, age)
			}
		}
		byOrg := map[core.OrgID][]time.Time{}
		for _, e := range db.heartbeats() {
			byOrg[e.org] = append(byOrg[e.org], e.at)
		}
		for _, org := range db.hbOrgs {
			ats := byOrg[org]
			prev := warm
			for _, at := range ats {
				if at.Before(warm) {
					continue
				}
				if at.Sub(prev) > 60*time.Second && bad < 6 {
					bad++
					t.Errorf("org %v: no heartbeat committed between %v and %v (> 60 s)", org, prev.Sub(start), at.Sub(start))
				}
				prev = at
			}
			if end.Sub(prev) > 60*time.Second && bad < 6 {
				bad++
				t.Errorf("org %v: last heartbeat %v before the end (> 60 s)", org, end.Sub(prev))
			}
		}
		marks := db.marksIn(start, end)
		if len(marks) == 0 {
			t.Fatal("no progress mark")
		}
		gap := marks[0].at.Sub(start)
		for i := 1; i < len(marks); i++ {
			gap = max(gap, marks[i].at.Sub(marks[i-1].at))
		}
		if gap >= 10*time.Second {
			t.Errorf("largest gap between progress marks %v, want < 10 s", gap)
		}
	})
}

// TestHeartbeatCoalesced: a heartbeat result still waiting to be written when the organisation's
// next tick is due is replaced by it (superseded): the older tick is never written, the newer is.
func TestHeartbeatCoalesced(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		db := newFakeDB()
		db.hbDelay = 31 * time.Second // four writes fill the slots past the 1 s start budget
		db.hbOrgs = hbOrgs(5, 0xd0)
		m, reg := metricsFor(t)
		h := newHarness(t, db, &evaltest.FakeSource{Fn: valueA}, eval.Options{Workers: 1, Metrics: m})
		h.run(100 * time.Second)
		if n := hbOutcomes(t, reg)["superseded"]; n < 1 {
			t.Errorf("%v heartbeat ticks superseded, want at least 1", n)
		}
		db.mu.Lock()
		writes := append([]hbEvent(nil), db.hbWrites...)
		db.mu.Unlock()
		first := map[core.OrgID]time.Time{}
		for _, w := range writes {
			if f, ok := first[w.org]; ok && !w.tick.After(f) {
				t.Errorf("org %v: tick %v written after %v (out of order or twice)", w.org, w.tick, f)
			}
			first[w.org] = w.tick
		}
		for _, org := range db.hbOrgs {
			if _, ok := first[org]; !ok {
				t.Errorf("org %v: no heartbeat written", org)
			}
		}
	})
}

// TestHeartbeatStaleDropped: a heartbeat waiting for a write slot longer than 40 s is not written
// (stale): four organisations' writes hold every slot (Workers 1: 4 slots) for 50 s while no pass
// hands over a newer tick; the fifth organisation's tick is then dropped, never written.
func TestHeartbeatStaleDropped(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		const delay = 50 * time.Second
		db := newFakeDB()
		db.hbDelay = delay
		db.hbOrgs = hbOrgs(5, 0xe0)
		m, reg := metricsFor(t)
		h := newHarness(t, db, &evaltest.FakeSource{Fn: valueA}, eval.Options{Workers: 1, Metrics: m})
		_ = h.pass() // the term starts
		synctest.Wait()
		_ = h.pass()                 // loaded: the five ticks are handed over
		time.Sleep(55 * time.Second) // no pass: no newer tick replaces the waiting one
		synctest.Wait()
		if n := hbOutcomes(t, reg)["stale"]; n < 1 {
			t.Errorf("%v heartbeat ticks dropped as stale, want at least 1", n)
		}
		db.mu.Lock()
		writes := append([]hbEvent(nil), db.hbWrites...)
		db.mu.Unlock()
		for _, e := range writes {
			if age := e.at.Add(-delay).Sub(e.tick); age > hbFresh {
				t.Errorf("tick %v written %v after it (> 40 s)", e.tick, age)
			}
		}
	})
}

// leaderCycle runs the leader's pass for d with the other steps at their worst-case durations
// (grouper 2.3 s, dispatcher 3.5 s, heartbeat provisioning 2 s, sweep 2.5 s; ADR-0084), the
// evaluator's Step after the first three.
func (h *harness) leaderCycle(d time.Duration) {
	end := time.Now().Add(d)
	for time.Now().Before(end) {
		_ = h.pass()
		for _, step := range []time.Duration{2300 * time.Millisecond, 3500 * time.Millisecond, 2 * time.Second} {
			time.Sleep(step)
			_ = h.ev.StepWith(h.ctx, h.db)
		}
		time.Sleep(2500 * time.Millisecond)
		time.Sleep(500 * time.Millisecond)
	}
}

// TestHeartbeatBacklogSlowLeaderSteps (code review r3 #1, T16-018): 1,000 organisations whose
// heartbeat writes take 100 ms, on 16 workers (1,000 × 0.1 s ÷ 16 ≈ 6.3 s, inside the capacity
// rule), with the leader's other steps at their worst case: every committed heartbeat is at most
// 40 s old when its write starts, every organisation commits one at least every 60 s once warm,
// and progress marks stay under 10 s apart once the term loaded.
func TestHeartbeatBacklogSlowLeaderSteps(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		const delay = 100 * time.Millisecond
		db := newFakeDB()
		db.hbDelay = delay
		db.hbOrgs = hbOrgs(1000, 0xf0)
		addRules(t, db, 20)
		h := newHarness(t, db, &evaltest.FakeSource{Fn: valueA}, eval.Options{Workers: 16})
		start := time.Now()
		h.leaderCycle(180 * time.Second)
		end := time.Now()
		checkHeartbeats(t, db, delay, start, end)
	})
}

// checkHeartbeats asserts T16-018's freshness and arrivals and the mark gap over [start, end].
func checkHeartbeats(t *testing.T, db *fakeDB, delay time.Duration, start, end time.Time) {
	t.Helper()
	warm := start.Add(60 * time.Second)
	bad := 0
	byOrg := map[core.OrgID][]time.Time{}
	for _, e := range db.heartbeats() {
		if age := e.at.Add(-delay).Sub(e.tick); age > hbFresh && bad < 3 {
			bad++
			t.Errorf("org %v: tick %v written %v after it (> 40 s)", e.org, e.tick, age)
		}
		byOrg[e.org] = append(byOrg[e.org], e.at)
	}
	for _, org := range db.hbOrgs {
		prev := warm
		for _, at := range byOrg[org] {
			if at.Before(warm) {
				continue
			}
			if at.Sub(prev) > 60*time.Second && bad < 6 {
				bad++
				t.Errorf("org %v: no heartbeat committed between %v and %v (> 60 s)", org, prev.Sub(start), at.Sub(start))
			}
			prev = at
		}
		if end.Sub(prev) > 60*time.Second && bad < 6 {
			bad++
			t.Errorf("org %v: last heartbeat %v before the end (> 60 s)", org, end.Sub(prev))
		}
	}
	// From the first mark: the term's load comes with the first Work after it (Step does nothing
	// before), a leader cycle after the start.
	marks := db.marksIn(start, end)
	if len(marks) == 0 {
		t.Fatal("no progress mark")
	}
	gap := end.Sub(marks[len(marks)-1].at)
	for i := 1; i < len(marks); i++ {
		gap = max(gap, marks[i].at.Sub(marks[i-1].at))
	}
	if gap >= 10*time.Second {
		t.Errorf("largest gap between progress marks %v, want < 10 s", gap)
	}
}

// TestHeartbeatStalledCleanup (code review r3 #2): heartbeat writes that never return (a stalled
// transaction cleanup, ignoring cancellation) neither hold back the ordinary commits and progress
// marks nor the term's drop: the next term starts at once and commits.
func TestHeartbeatStalledCleanup(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		db := newFakeDB()
		db.hbDelay = 10 * time.Minute // the write's cleanup stalls, ignoring its context
		db.hbOrgs = hbOrgs(3, 0xa5)
		addRules(t, db, 10)
		h := newHarness(t, db, &evaltest.FakeSource{Fn: valueA}, eval.Options{Workers: 2})
		start := time.Now()
		h.leaderCycle(40 * time.Second)
		marks := db.marksIn(start, time.Now())
		gap := time.Duration(0)
		prev := start
		if len(marks) > 0 {
			prev = marks[0].at // from the first mark: the load comes with the second Work
		}
		for _, m := range marks {
			gap, prev = max(gap, m.at.Sub(prev)), m.at
		}
		gap = max(gap, time.Since(prev))
		if len(marks) == 0 || gap >= 10*time.Second {
			t.Errorf("%d marks, largest gap %v with stalled heartbeat writes, want < 10 s", len(marks), gap)
		}
		db.setFence(2)
		ps := time.Now()
		_ = h.pass() // the term change
		if d := time.Since(ps); d > time.Second {
			t.Errorf("the term change took %v with stalled heartbeat writes, want under 1 s", d)
		}
		change := time.Now()
		h.until(10*time.Second, "a mark under token 2", func() bool {
			for _, m := range db.marksIn(change, time.Now()) {
				if m.token == 2 {
					return true
				}
			}
			return false
		})
	})
}
