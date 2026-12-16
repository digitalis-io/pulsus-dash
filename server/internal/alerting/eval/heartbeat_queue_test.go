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

// TestHeartbeatStaleDropped: a queued heartbeat whose tick is more than 40 s old when its write
// would start is not written (stale); the organisation's next tick is.
func TestHeartbeatStaleDropped(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		db := newFakeDB()
		db.hbOrgs = []core.OrgID{testOrg}
		m, reg := metricsFor(t)
		h := newHarness(t, db, &evaltest.FakeSource{Fn: valueA}, eval.Options{Workers: 2, Metrics: m})
		_ = h.pass() // the term starts
		synctest.Wait()
		_ = h.pass() // loaded: the heartbeat tick is queued
		time.Sleep(45 * time.Second)
		_ = h.pass() // the queued tick is now more than 40 s old
		time.Sleep(500 * time.Millisecond)
		_ = h.pass()
		if n := hbOutcomes(t, reg)["stale"]; n != 1 {
			t.Errorf("%v heartbeat ticks dropped as stale, want 1", n)
		}
		for _, e := range db.heartbeats() {
			if age := e.at.Sub(e.tick); age > hbFresh {
				t.Errorf("tick %v written %v after it (> 40 s)", e.tick, age)
			}
		}
		if n := len(db.heartbeats()); n != 1 {
			t.Errorf("%d heartbeat events, want 1 (the fresh tick)", n)
		}
	})
}
