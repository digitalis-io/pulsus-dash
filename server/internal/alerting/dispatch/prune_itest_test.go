//go:build itest

package dispatch

import (
	"log/slog"
	"math"
	"strconv"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/backlog"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/incidents"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/incidents/incidentstest"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/rca"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The outbox prune against the incident grouper's cursor (#678 §4.4): the prune never passes the
// cursor; a consumed event above it older than the 14-day hard cap marks the grouper failed, and
// the grouper's next visit recovers with a clean cut.

const day = 24 * time.Hour

// gpenv is a dispatcher env without a worker, with a grouper on a settable clock.
type gpenv struct {
	*henv
	gclock *incidentstest.Clock
	g      *incidents.Grouper
	gw     *incidentstest.Writer
}

func newGPEnv(t *testing.T, c storetest.Cluster) *gpenv {
	t.Helper()
	e := newEnv(t, c, func(o *envOptions) { o.noWorker = true })
	clk := incidentstest.NewClock(time.Now())
	g, err := incidents.New(incidents.Options{DB: e.db, Clock: clk.Now, Logger: slog.New(slog.DiscardHandler), Registerer: prometheus.NewRegistry(),
		TestDBNow: clk.Now})
	if err != nil {
		t.Fatal(err)
	}
	return &gpenv{henv: e, gclock: clk, g: g, gw: &incidentstest.Writer{DB: e.db, F: incidentstest.Lease(t, e.tdb.SuperURL)}}
}

// group runs one grouper pass at clock t.
func (e *gpenv) group(t *testing.T, at time.Time) {
	t.Helper()
	e.gclock.Set(at)
	if err := e.g.Pass(itestCtx(t), e.gw); err != nil {
		t.Fatalf("grouper pass: %v", err)
	}
}

func (e *gpenv) emitAt(t *testing.T, r uuid.UUID, series byte, to string, at time.Time, entity string) int64 {
	t.Helper()
	return incidentstest.Emit(t, e.tdb.SuperURL, e.org, incidentstest.Event{Rule: r, Series: series, To: to, At: at, Entity: entity})
}

// consumed marks events [lo, hi] consumed (and created) at c.
func (e *gpenv) consumed(t *testing.T, lo, hi int64, c time.Time) {
	t.Helper()
	storetest.Exec(t, e.tdb.SuperURL, "UPDATE alert_events SET consumed_at = $3, created_at = $3, visible_at = $3 WHERE org_id = $4 AND id BETWEEN $1 AND $2",
		lo, hi, c, uuid.UUID(e.org))
}

// prune runs the retention run at now, with now as the Postgres time of the grouper's mark.
func (e *gpenv) prune(t *testing.T, now time.Time) {
	t.Helper()
	e.pruneAs(t, now, func() time.Time { return now })
}

// pruneAs runs the retention run at the replica time now; dbNow nil leaves Postgres now().
func (e *gpenv) pruneAs(t *testing.T, now time.Time, dbNow func() time.Time) {
	t.Helper()
	d, err := New(Options{DB: e.db, Clock: e.clock.Now, PublicURL: "https://dash.example.test", JobLifetime: 24 * time.Hour, Timing: DefaultTiming,
		Logger: e.logger, Registerer: prometheus.NewRegistry(), TestDBNow: dbNow})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := d.Prune(itestCtx(t), now); err != nil {
		t.Fatalf("prune: %v", err)
	}
}

func (e *gpenv) history(t *testing.T, entity string, from, to time.Time) core.IncidentHistory {
	t.Helper()
	rc := &core.RequestCtx{Org: e.org, Actor: core.LocalActor(), RequestID: "itest-prune", Principal: core.LocalPrincipal, Scope: core.FullTenantScope()}
	h, err := incidents.NewSource(e.db).History(itestCtx(t), rc, core.IncidentQuery{Entities: []string{entity}, FromMs: from.UnixMilli(), ToMs: to.UnixMilli(), Limit: 1000})
	if err != nil {
		t.Fatalf("history: %v", err)
	}
	return h
}

func (e *gpenv) events(t *testing.T) string {
	t.Helper()
	return e.q("SELECT coalesce(string_agg(id::text, ',' ORDER BY id), '') FROM alert_events WHERE org_id = $1", uuid.UUID(e.org))
}

// TestPruneHonoursCursor (plan r1 #3): consumed events past the 7-day keep are pruned only up to the
// grouper's cursor; the lag gauge shows the oldest event above it.
func TestPruneHonoursCursor(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newGPEnv(t, c)
			ra := e.rule(t, e.org, "a", nil)
			now := time.Now()
			ids := make([]int64, 10)
			for k := range ids {
				ids[k] = e.emitAt(t, ra, 1, "firing", now.Add(-8*day+time.Duration(k)*time.Minute), "e1")
			}
			e.consumed(t, ids[0], ids[9], now.Add(-8*day))
			storetest.Exec(t, e.tdb.SuperURL, "INSERT INTO incident_grouper_state (org_id, after_id, fencing, updated_at) VALUES ($1, $2, 1, now())",
				uuid.UUID(e.org), ids[4])
			e.prune(t, now)
			want := ""
			for k, id := range ids[5:] {
				if k > 0 {
					want += ","
				}
				want += strconv.FormatInt(id, 10)
			}
			if got := e.events(t); got != want {
				t.Errorf("events after the prune %s, want %s (e6..e10)", got, want)
			}
			if f := e.q("SELECT coalesce(failed_at::text, 'null') FROM incident_grouper_state WHERE org_id = $1", uuid.UUID(e.org)); f != "null" {
				t.Errorf("failed_at %s, want null", f)
			}
			reg := prometheus.NewRegistry()
			bl, err := backlog.New(backlog.Options{DB: e.db, Registerer: reg})
			if err != nil {
				t.Fatal(err)
			}
			if err := bl.Refresh(itestCtx(t)); err != nil {
				t.Fatal(err)
			}
			if lag := gaugeValue(t, reg, "dash_alerting_incident_grouper_lag_seconds"); math.Abs(lag-8*86400) > 600 {
				t.Errorf("lag %v s, want ≈ 8 d", lag)
			}
		})
	}
}

// TestPruneHardCapAndRecovery (plan r1 #3, r2 #2): consumed events above the cursor older than 14
// days mark the grouper failed and are pruned; the history is unavailable; the next visit cuts
// the open incidents at failed_at and reopens what is still firing.
func TestPruneHardCapAndRecovery(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newGPEnv(t, c)
			now := time.Now().Truncate(time.Millisecond)
			t0 := now.Add(-15 * day)
			ra, rb, rc := e.rule(t, e.org, "a", nil), e.rule(t, e.org, "b", nil), e.rule(t, e.org, "c", nil)
			first := e.emitAt(t, ra, 1, "firing", t0, "e1")
			for k := range 4 {
				e.emitAt(t, rc, byte(k+1), "firing", t0.Add(time.Duration(k+1)*time.Minute), "")
			}
			e.group(t, t0.Add(time.Hour))
			cursor := e.n(t, "SELECT after_id FROM incident_grouper_state WHERE org_id = $1", uuid.UUID(e.org))
			i1 := e.q("SELECT incident_id::text FROM incident_alerts WHERE rule_id = $1", ra)
			f := t0.Add(2*time.Hour + time.Minute)
			e.emitAt(t, ra, 1, "normal", t0.Add(2*time.Hour), "e1")
			e.emitAt(t, rb, 1, "firing", f, "e2")
			for k := range 3 {
				e.emitAt(t, rc, byte(k+1), "normal", f.Add(time.Duration(k+1)*time.Minute), "")
			}
			last := e.n(t, "SELECT max(id) FROM alert_events")
			e.consumed(t, first, int64(last), t0)
			incidentstest.Instance(t, e.tdb.SuperURL, e.org, ra, 1, "normal", "e1", t0.Add(2*time.Hour))
			incidentstest.Instance(t, e.tdb.SuperURL, e.org, rb, 1, "firing", "e2", f)
			e.prune(t, now)
			if fa := e.q("SELECT coalesce(failed_at::text, 'null') FROM incident_grouper_state WHERE org_id = $1", uuid.UUID(e.org)); fa == "null" {
				t.Fatal("failed_at not set")
			}
			if got := e.events(t); got != "" {
				t.Errorf("events after the prune %s (cursor %d), want none", got, cursor)
			}
			if h := e.history(t, "e1", t0, now); h.Available {
				t.Errorf("history while failed: %+v, want unavailable", h)
			}
			r := now.Add(time.Minute)
			e.group(t, r)
			if g := e.q("SELECT (gap_until = $1 AND failed_at IS NULL)::text FROM incident_grouper_state WHERE org_id = $2", r, uuid.UUID(e.org)); g != "true" {
				t.Errorf("after the recovery: gap_until at R and failed_at null = %s", g)
			}
			if got := e.q("SELECT status || ' ' || (resolved_at = (SELECT max(left_at) FROM incident_alerts WHERE incident_id = $1))::text FROM incidents WHERE id = $1", i1); got != "resolved true" {
				t.Errorf("A's incident: %s, want resolved at its member's leave", got)
			}
			if lt := e.q("SELECT (left_at >= $2)::text FROM incident_alerts WHERE incident_id = $1", i1, now.Add(-time.Minute)); lt != "true" {
				t.Errorf("A left before failed_at: %s", lt)
			}
			h := e.history(t, "e2", r, r.Add(time.Hour))
			if !h.Available || len(h.Items) != 1 || h.Items[0].StartMs != f.UnixMilli() || h.Items[0].EndMs != nil {
				t.Errorf("{e2} after R: %+v, want B's incident open from F", h)
			}
			if h := e.history(t, "e2", r.Add(-time.Hour), r); h.Available {
				t.Errorf("{e2} before R: %+v, want unavailable", h)
			}
		})
	}
}

// TestRecoveryLostReentry (plan r4, r5): a lost leave and re-entry: the old incident ends at
// failed_at, the alert starts a new one at its current episode; a retained late event is never read.
func TestRecoveryLostReentry(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newGPEnv(t, c)
			now := time.Now().Truncate(time.Millisecond)
			t0 := now.Add(-15 * day)
			d := t0.Add(2 * time.Hour)
			ra := e.rule(t, e.org, "a", nil)
			first := e.emitAt(t, ra, 1, "firing", t0, "e1")
			e.group(t, t0.Add(time.Hour))
			i1 := e.q("SELECT incident_id::text FROM incident_alerts WHERE rule_id = $1", ra)
			e.emitAt(t, ra, 1, "normal", d, "e1")
			lost := e.emitAt(t, ra, 1, "firing", d.Add(5*time.Minute), "e1")
			e.consumed(t, first, lost, t0)
			retained := e.emitAt(t, ra, 1, "normal", d.Add(2*time.Minute), "e1")
			e.consumed(t, retained, retained, now)
			incidentstest.Instance(t, e.tdb.SuperURL, e.org, ra, 1, "firing", "e1", d.Add(5*time.Minute))
			e.prune(t, now)
			e.group(t, now.Add(time.Minute))
			if got := e.q("SELECT status FROM incidents WHERE id = $1", i1); got != "resolved" {
				t.Errorf("I1 %s, want resolved", got)
			}
			got := e.q(`SELECT i.status || ' ' || (i.opened_at = $2)::text FROM incidents i JOIN incident_alerts a ON a.incident_id = i.id
				WHERE a.rule_id = $1 AND a.active`, ra, d.Add(5*time.Minute))
			if got != "open true" {
				t.Errorf("A's new incident: %q, want open from D+5m", got)
			}
			if n := e.n(t, "SELECT count(*) FROM incidents"); n != 2 {
				t.Errorf("%d incidents, want 2", n)
			}
			if a := int64(e.n(t, "SELECT after_id FROM incident_grouper_state WHERE org_id = $1", uuid.UUID(e.org))); a != retained {
				t.Errorf("after_id %d, want %d (the max id)", a, retained)
			}
		})
	}
}

// TestRecoveryDropsPending (plan r5): an Enter still held at the failure is dropped, not replayed.
func TestRecoveryDropsPending(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newGPEnv(t, c)
			now := time.Now().Truncate(time.Millisecond)
			t0 := now.Add(-15 * day)
			ra := e.rule(t, e.org, "a", nil)
			first := e.emitAt(t, ra, 1, "firing", t0, "e1")
			e.group(t, t0.Add(30*time.Second))
			if n := e.n(t, "SELECT count(*) FROM incident_grouper_pending"); n != 1 {
				t.Fatalf("%d pending, want the Enter held", n)
			}
			normal := e.emitAt(t, ra, 1, "normal", t0.Add(time.Minute), "e1")
			e.consumed(t, first, normal, t0)
			incidentstest.Instance(t, e.tdb.SuperURL, e.org, ra, 1, "normal", "e1", t0.Add(time.Minute))
			e.prune(t, now)
			r := now.Add(time.Minute)
			e.group(t, r)
			if n := e.n(t, "SELECT (SELECT count(*) FROM incident_grouper_pending) + (SELECT count(*) FROM incidents)"); n != 0 {
				t.Errorf("%d pending rows and incidents, want none", n)
			}
			if h := e.history(t, "e1", r, r.Add(time.Hour)); !h.Available || len(h.Items) != 0 {
				t.Errorf("history %+v, want available and empty", h)
			}
		})
	}
}

// TestRecoveryDropsOriginResults (#693 §4.1): the recovery deletes the stage-1 results with the
// held events; none is applied.
func TestRecoveryDropsOriginResults(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newGPEnv(t, c)
			now := time.Now().Truncate(time.Millisecond)
			t0 := now.Add(-time.Hour)
			ra := e.rule(t, e.org, "a", nil)
			e.emitAt(t, ra, 1, "firing", t0, "e1")
			e.group(t, t0.Add(5*time.Minute))
			inc := uuid.MustParse(e.q("SELECT id::text FROM incidents WHERE number = 1"))
			incidentstest.WriteOrigin(t, e.tdb.SuperURL, e.org, inc, "u1", "e1", []string{"e1"}, t0.Add(6*time.Minute))
			incidentstest.WriteOrigin(t, e.tdb.SuperURL, e.org, inc, "u2", "e1", []string{"e1"}, t0.Add(7*time.Minute))
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE incident_grouper_state SET failed_at = $2 WHERE org_id = $1", uuid.UUID(e.org), t0.Add(8*time.Minute))
			e.group(t, now)
			if n := e.n(t, "SELECT count(*) FROM incident_origin_results"); n != 0 {
				t.Errorf("%d result rows after the recovery, want none", n)
			}
			if n := e.n(t, "SELECT count(*) FROM incidents WHERE origin_unit IS NOT NULL"); n != 0 {
				t.Errorf("%d incidents with an origin, want none applied", n)
			}
		})
	}
}

// TestRecoveryDropsOriginRuns (#706 §4.4): the recovery deletes the stage-1 results and the run
// records in its transaction; the fresh incident it opens is queued, run and folded.
func TestRecoveryDropsOriginRuns(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newGPEnv(t, c)
			now := time.Now().Truncate(time.Millisecond)
			t0 := now.Add(-time.Hour)
			r, err := rca.New(rca.Options{DB: e.db, TestNow: e.gclock.Now, Logger: slog.New(slog.DiscardHandler), Registerer: prometheus.NewRegistry()})
			if err != nil {
				t.Fatal(err)
			}
			g, err := incidents.New(incidents.Options{DB: e.db, Clock: e.gclock.Now, Logger: slog.New(slog.DiscardHandler),
				Registerer: prometheus.NewRegistry(), TestDBNow: e.gclock.Now, OnCommit: r.Enqueue})
			if err != nil {
				t.Fatal(err)
			}
			e.g = g
			ra := e.rule(t, e.org, "a", nil)
			incidentstest.Instance(t, e.tdb.SuperURL, e.org, ra, 1, "firing", "e1", t0)
			e.emitAt(t, ra, 1, "firing", t0, "e1")
			e.group(t, t0.Add(5*time.Minute))
			if err := r.Drain(itestCtx(t)); err != nil {
				t.Fatal(err)
			}
			if n := e.n(t, "SELECT (SELECT count(*) FROM incident_origin_results) * 10 + (SELECT count(*) FROM incident_origin_runs)"); n != 11 {
				t.Fatalf("results*10 + runs = %d, want one of each", n)
			}
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE incident_grouper_state SET failed_at = $2 WHERE org_id = $1", uuid.UUID(e.org), t0.Add(8*time.Minute))
			e.group(t, now)
			if n := e.n(t, "SELECT (SELECT count(*) FROM incident_origin_results) + (SELECT count(*) FROM incident_origin_runs)"); n != 0 {
				t.Fatalf("%d result and run rows after the recovery, want none", n)
			}
			if err := r.Drain(itestCtx(t)); err != nil {
				t.Fatal(err)
			}
			e.group(t, now.Add(3*time.Minute))
			want := "e2:e1@" + t0.UTC().Format("2006-01-02T15:04:05.000Z")
			if got := e.q("SELECT coalesce(origin_unit, 'null') FROM incidents WHERE number = 2"); got != want {
				t.Errorf("the fresh incident's origin %s, want %s", got, want)
			}
		})
	}
}

// TestRecoveryLongGap (plan r4): an alert whose leave and re-entry were lost is one new incident
// from its current episode, not the old onset.
func TestRecoveryLongGap(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newGPEnv(t, c)
			now := time.Now().Truncate(time.Millisecond)
			t0 := now.Add(-15 * day)
			ra := e.rule(t, e.org, "a", nil)
			first := e.emitAt(t, ra, 1, "firing", t0, "e1")
			e.group(t, t0.Add(10*time.Minute))
			e.emitAt(t, ra, 1, "normal", t0.Add(time.Hour), "e1")
			lost := e.emitAt(t, ra, 1, "firing", t0.Add(90*time.Minute), "e1")
			e.consumed(t, first, lost, t0)
			incidentstest.Instance(t, e.tdb.SuperURL, e.org, ra, 1, "firing", "e1", t0.Add(90*time.Minute))
			e.prune(t, now)
			r := now.Add(time.Minute)
			e.group(t, r)
			h := e.history(t, "e1", r, r.Add(time.Hour))
			if !h.Available || len(h.Items) != 1 || h.Items[0].StartMs != t0.Add(90*time.Minute).UnixMilli() || h.Items[0].EndMs != nil {
				t.Fatalf("history %+v, want one open incident from T0+1h30m", h)
			}
			// A firing span from T0+1h25m leads the incident by 300 000 ms.
			if lead := h.Items[0].StartMs - t0.Add(85*time.Minute).UnixMilli(); lead != 300_000 {
				t.Errorf("lead %d ms, want 300000", lead)
			}
		})
	}
}

// TestProlongedFailure (plan r3 #3): events pruned after failed_at while the grouper is down are
// lost too: the gap runs to the recovery, not to failed_at.
func TestProlongedFailure(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newGPEnv(t, c)
			base := time.Now().Truncate(time.Millisecond).Add(-40 * day)
			dayN := func(n int) time.Time { return base.Add(time.Duration(n) * day) }
			ra := e.rule(t, e.org, "a", nil)
			first := e.emitAt(t, ra, 1, "firing", base, "e1")
			e.group(t, base.Add(time.Hour))
			lost := e.emitAt(t, ra, 1, "normal", base.Add(2*time.Hour), "e1")
			e.consumed(t, first, lost, base)
			e.prune(t, dayN(14).Add(time.Hour))
			if e.q("SELECT (failed_at IS NOT NULL)::text FROM incident_grouper_state WHERE org_id = $1", uuid.UUID(e.org)) != "true" {
				t.Fatal("not failed on day 14")
			}
			for k, n := range []int{15, 18, 22} {
				id := e.emitAt(t, ra, 1, []string{"firing", "normal", "firing"}[k], dayN(n-8), "e1")
				e.consumed(t, id, id, dayN(n-8))
				e.prune(t, dayN(n))
				if got := e.n(t, "SELECT count(*) FROM alert_events WHERE id = $1", id); got != 0 {
					t.Errorf("day %d: the event after failed_at was not pruned", n)
				}
			}
			e.group(t, dayN(23))
			if g := e.q("SELECT (gap_until = $1)::text FROM incident_grouper_state WHERE org_id = $2", dayN(23), uuid.UUID(e.org)); g != "true" {
				t.Errorf("gap_until is not day 23 (%s)", e.q("SELECT gap_until::text FROM incident_grouper_state WHERE org_id = $1", uuid.UUID(e.org)))
			}
			for _, n := range []int{13, 16, 22} {
				if h := e.history(t, "e1", dayN(n), dayN(n).Add(time.Hour)); h.Available {
					t.Errorf("window from day %d: available, want unavailable", n)
				}
			}
			if h := e.history(t, "e1", dayN(23).Add(time.Minute), dayN(24)); !h.Available {
				t.Error("window after the recovery: unavailable")
			}
		})
	}
}

// gaugeValue is the value of the gauge name in reg.
func gaugeValue(t *testing.T, reg *prometheus.Registry, name string) float64 {
	t.Helper()
	mfs, err := reg.Gather()
	if err != nil {
		t.Fatal(err)
	}
	for _, mf := range mfs {
		if mf.GetName() == name && len(mf.GetMetric()) > 0 {
			return mf.GetMetric()[0].GetGauge().GetValue()
		}
	}
	t.Fatalf("no gauge %s", name)
	return 0
}

// TestRecoverySkewedClock (code review r1 #3): the failure mark and the recovery's gap are both
// Postgres time, whatever the replica's clock says: a replica 3 h ahead neither marks the failure
// in the future nor cuts the old incident after the gap.
func TestRecoverySkewedClock(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newGPEnv(t, c)
			now := time.Now().Truncate(time.Millisecond)
			t0 := now.Add(-15 * day)
			ra := e.rule(t, e.org, "a", nil)
			first := e.emitAt(t, ra, 1, "firing", t0, "e1")
			e.group(t, t0.Add(time.Hour))
			i1 := e.q("SELECT incident_id::text FROM incident_alerts WHERE rule_id = $1", ra)
			lost := e.emitAt(t, ra, 1, "normal", t0.Add(2*time.Hour), "e1")
			e.consumed(t, first, lost, t0)
			incidentstest.Instance(t, e.tdb.SuperURL, e.org, ra, 1, "normal", "e1", t0.Add(2*time.Hour))
			skew := 3 * time.Hour
			e.pruneAs(t, time.Now().Add(skew), nil)
			if d := e.q("SELECT (abs(extract(epoch FROM failed_at - now())) < 60)::text FROM incident_grouper_state WHERE org_id = $1", uuid.UUID(e.org)); d != "true" {
				t.Errorf("failed_at %s is not Postgres time (now %s)", e.q("SELECT failed_at::text FROM incident_grouper_state WHERE org_id = $1", uuid.UUID(e.org)),
					e.q("SELECT now()::text"))
			}
			clk := incidentstest.NewClock(time.Now().Add(skew))
			g, err := incidents.New(incidents.Options{DB: e.db, Clock: clk.Now, Logger: slog.New(slog.DiscardHandler), Registerer: prometheus.NewRegistry()})
			if err != nil {
				t.Fatal(err)
			}
			if err := g.Pass(itestCtx(t), e.gw); err != nil {
				t.Fatal(err)
			}
			if d := e.q("SELECT (abs(extract(epoch FROM gap_until - now())) < 60 AND failed_at IS NULL)::text FROM incident_grouper_state WHERE org_id = $1", uuid.UUID(e.org)); d != "true" {
				t.Errorf("gap_until %s is not Postgres time (now %s)", e.q("SELECT coalesce(gap_until::text, 'null') FROM incident_grouper_state WHERE org_id = $1", uuid.UUID(e.org)),
					e.q("SELECT now()::text"))
			}
			if ok := e.q("SELECT (i.resolved_at <= s.gap_until)::text FROM incidents i, incident_grouper_state s WHERE i.id = $1 AND s.org_id = $2", i1, uuid.UUID(e.org)); ok != "true" {
				t.Errorf("the cut incident ends after the gap: resolved %s", e.q("SELECT coalesce(resolved_at::text, 'open') FROM incidents WHERE id = $1", i1))
			}
		})
	}
}
