//go:build itest

package incidents

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strconv"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/incidents/incidentstest"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// itest:incident-grouping (#693 part 1): the stage-1 origin results reach the fold as timed events,
// merges are written in their order (§4.3), and the topology seam feeds the hops term.

// incident is the id of incident number n.
func (e *genv) incident(t *testing.T, n int) uuid.UUID {
	t.Helper()
	return uuid.MustParse(e.q(t, "SELECT id::text FROM incidents WHERE number = $1", n))
}

// grouperTopo is a grouper with topology (and the env's registry).
func (e *genv) grouperTopo(t *testing.T, topo TopologyFunc, progress ProgressFunc) *Grouper {
	t.Helper()
	g, err := New(Options{DB: e.db, Clock: e.clock.Now, Logger: slog.New(slog.DiscardHandler), Registerer: e.reg, TestDBNow: e.clock.Now,
		Topology: topo, Progress: progress, Budget: incidentstest.PassBudget})
	if err != nil {
		t.Fatal(err)
	}
	return g
}

// TestGrouperOriginResults (ADR-0081): a result is stamped at its first read, kept until the
// watermark passes its time, then folded and deleted: the incident takes the origin and its member
// the role.
func TestGrouperOriginResults(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newGEnv(t, c)
			a := e.rule(t, "a")
			e.emit(t, a, 1, "firing", T0, "e1")
			g := e.grouper(t, 0)
			e.clock.Set(at(2))
			e.work(t, g)
			i1 := e.incident(t, 1)
			incidentstest.WriteOrigin(t, e.tdb.SuperURL, e.org, i1, "u", "e1", []string{"e2", "e1"}, at(1))
			e.work(t, g)
			if n := e.n(t, "SELECT count(*) FROM incident_origin_results WHERE at = $1", at(1)); n != 1 {
				t.Fatalf("visit 1: %s, want the row kept and stamped at T0+1m", e.q(t, "SELECT coalesce(string_agg(at::text, ','), 'none') FROM incident_origin_results"))
			}
			if got := e.q(t, "SELECT coalesce(origin_unit, 'null') FROM incidents WHERE id = $1", i1); got != "null" {
				t.Errorf("visit 1 folded the result: origin_unit %s", got)
			}
			e.clock.Set(at(4))
			e.work(t, g)
			if n := e.n(t, "SELECT count(*) FROM incident_origin_results"); n != 0 {
				t.Errorf("visit 2: %d result rows, want the folded one deleted", n)
			}
			got := e.q(t, `SELECT i.origin_unit || ' ' || i.origin_entity_key || ' ' || i.origin_explained::text || ' ' || (i.origin_at = $2)::text || ' ' ||
				a.role FROM incidents i JOIN incident_alerts a ON a.incident_id = i.id WHERE i.id = $1`, i1, at(1))
			if got != "u e1 {e1,e2} true origin" {
				t.Errorf("visit 2: %q, want origin u on e1 explaining {e1,e2} at T0+1m and A's role origin", got)
			}
		})
	}
}

// TestGrouperOriginNeverLate (§4.1): a result created before the committed watermark is stamped
// just after it, so it is folded in order (never late) and its merge applies.
func TestGrouperOriginNeverLate(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newGEnv(t, c)
			a, b := e.rule(t, "a"), e.rule(t, "b")
			e.emit(t, a, 1, "firing", T0, "e1")
			e.emit(t, b, 1, "firing", T0, "e2")
			g := e.grouper(t, 0)
			e.clock.Set(at(7))
			e.work(t, g)
			i1, i2 := e.incident(t, 1), e.incident(t, 2)
			for _, i := range []uuid.UUID{i1, i2} {
				incidentstest.WriteOrigin(t, e.tdb.SuperURL, e.org, i, "u", "e1", []string{"e1", "e2"}, at(1))
			}
			e.work(t, g)
			stamp := at(5).Add(time.Microsecond)
			if n := e.n(t, "SELECT count(*) FROM incident_origin_results WHERE at = $1", stamp); n != 2 {
				t.Fatalf("stamps %s, want both at T0+5m+1µs", e.q(t, "SELECT coalesce(string_agg(at::text, ','), 'none') FROM incident_origin_results"))
			}
			e.clock.Set(at(8))
			e.work(t, g)
			if got := e.q(t, "SELECT status || ' ' || coalesce(merged_into::text, 'null') FROM incidents WHERE id = $1", i2); got != "resolved "+i1.String() {
				t.Errorf("INC-2: %q, want resolved and merged into INC-1", got)
			}
			if n := e.n(t, "SELECT count(*) FROM incident_origin_results"); n != 0 {
				t.Errorf("%d result rows left", n)
			}
		})
	}
}

// TestGrouperMergeWrites (T16-042, ADR-0080): a merge moves the active member to the survivor and
// its instance with it, keeps both numbers, and touches no stamp, route or job.
func TestGrouperMergeWrites(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newGEnv(t, c)
			a, b := e.rule(t, "a"), e.rule(t, "b")
			incidentstest.Instance(t, e.tdb.SuperURL, e.org, a, 1, "firing", "e1", T0)
			incidentstest.Instance(t, e.tdb.SuperURL, e.org, b, 1, "firing", "e2", at(1))
			e.emitT(t, a, 1, "firing", T0, "e1")
			e.emitT(t, b, 1, "firing", at(1), "e2")
			g := e.grouper(t, 0)
			e.clock.Set(at(4))
			e.work(t, g)
			i1, i2 := e.incident(t, 1), e.incident(t, 2)
			// Both incidents paged (#694): their routes recorded.
			for _, i := range []uuid.UUID{i1, i2} {
				storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO incident_routes (org_id, incident_id, ref, group_key, created_at, fencing)
					VALUES ($1, $2::uuid, 'r1', 'r1|@incident=' || $2::uuid::text, now(), 1)`, uuid.UUID(e.org), i)
			}
			side := func() string {
				return e.q(t, `SELECT (SELECT string_agg(r::text, ';' ORDER BY r.incident_id) FROM incident_routes r) || '|' ||
					(SELECT count(*) FROM delivery_jobs)::text || '|' ||
					(SELECT string_agg(coalesce(incident_id::text, 'null'), ';' ORDER BY rule_id, at) FROM alert_transitions)`)
			}
			before := side()
			for _, i := range []uuid.UUID{i1, i2} {
				incidentstest.WriteOrigin(t, e.tdb.SuperURL, e.org, i, "u", "e1", []string{"e1", "e2"}, at(4))
			}
			e.work(t, g)
			e.clock.Set(at(7))
			e.work(t, g)
			if got := e.q(t, "SELECT status || ' ' || coalesce(merged_into::text, 'null') FROM incidents WHERE id = $1", i2); got != "resolved "+i1.String() {
				t.Fatalf("INC-2: %q, want resolved and merged into INC-1", got)
			}
			got := e.q(t, `SELECT string_agg(i.number || ':' || a.active || ':' || coalesce(to_char(a.left_at AT TIME ZONE 'UTC', 'HH24:MI'), '-'), ','
				ORDER BY i.number) FROM incident_alerts a JOIN incidents i ON i.id = a.incident_id WHERE a.rule_id = $1`, b)
			if got != "1:true:-,2:false:10:04" {
				t.Errorf("B's rows %q, want active in INC-1 and left INC-2 at the merge (10:04)", got)
			}
			if got := e.q(t, "SELECT coalesce(incident_id::text, 'null') FROM alert_instances WHERE rule_id = $1", b); got != i1.String() {
				t.Errorf("B's instance names %s, want INC-1", got)
			}
			if after := side(); after != before {
				t.Errorf("routes, jobs or stamps changed:\nbefore %s\nafter  %s", before, after)
			}
			if got := e.q(t, "SELECT string_agg(number::text, ',' ORDER BY number) FROM incidents"); got != "1,2" {
				t.Errorf("numbers %s, want 1,2", got)
			}
		})
	}
}

// TestGrouperMergeChainCompressed (plan r1 #3): 70 incidents merge one per visit, each into the
// next lower number; the losers of earlier visits (not loaded) are re-pointed, so every merged row
// names the survivor (one hop).
func TestGrouperMergeChainCompressed(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newGEnv(t, c)
			r := e.rule(t, "a")
			for k := 1; k <= 70; k++ {
				e.emit(t, r, byte(k), "firing", T0, "e"+strconv.Itoa(k)) //nolint:gosec // k ≤ 70
			}
			g := e.grouper(t, 0)
			e.clock.Set(at(3))
			e.work(t, g)
			if n := e.n(t, "SELECT count(*) FROM incidents"); n != 70 {
				t.Fatalf("%d incidents, want 70", n)
			}
			now := at(3)
			for k := 70; k >= 1; k-- {
				ik := e.incident(t, k)
				now = now.Add(20 * time.Minute)
				incidentstest.WriteOrigin(t, e.tdb.SuperURL, e.org, ik, "u", "", nil, now)
				e.clock.Set(now)
				e.work(t, g)
				e.clock.Set(now.Add(3 * time.Minute))
				e.work(t, g)
				if got := e.q(t, `SELECT count(*)::text || ' ' || count(*) FILTER (WHERE merged_into <> $1)::text FROM incidents
					WHERE merged_into IS NOT NULL`, ik); got != fmt.Sprintf("%d 0", 70-k) {
					t.Fatalf("after INC-%d's result: merged rows and those not naming it %q, want %d 0", k, got, 70-k)
				}
			}
			var head store.IncidentHead
			if err := e.db.Tx(itestCtx(t), e.org, func(ctx context.Context, tx *store.OrgTx) error {
				var err error
				head, err = tx.IncidentByNumber(ctx, 70, false)
				return err
			}); err != nil {
				t.Fatal(err)
			}
			if head.MergedIntoNumber != 1 {
				t.Errorf("INC-70 merged into number %d, want 1", head.MergedIntoNumber)
			}
			if n := e.n(t, "SELECT count(*) FROM incident_alerts a JOIN incidents i ON i.id = a.incident_id WHERE i.number = 1 AND a.active"); n != 70 {
				t.Errorf("INC-1 has %d active members, want 70", n)
			}
		})
	}
}

// TestGrouperTopology (§4.1): the organisation's topology scores the hops; when it fails, the
// visit uses SameEntity, counts the outage and commits.
func TestGrouperTopology(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newGEnv(t, c)
			graph := mapGraph{}
			graph.link("e1", "e2")
			graph.link("e1", "e5")
			fail := false
			g := e.grouperTopo(t, func(context.Context, core.OrgID) (Hops, error) {
				if fail {
					return nil, errors.New("graph unavailable")
				}
				return GraphHops(graph), nil
			}, nil)
			x, a, b, cr := e.rule(t, "x"), e.rule(t, "a"), e.rule(t, "b"), e.rule(t, "c")
			e.emit(t, x, 1, "firing", T0, "e9")
			e.emit(t, a, 1, "firing", at(1), "e1")
			e.clock.Set(at(4))
			e.work(t, g)
			i1, i2 := e.incident(t, 1), e.incident(t, 2)
			incidentstest.WriteOrigin(t, e.tdb.SuperURL, e.org, i1, "u1", "e9", []string{"e2", "e5"}, at(3))
			incidentstest.WriteOrigin(t, e.tdb.SuperURL, e.org, i2, "u2", "e1", []string{"e2", "e5"}, at(3))
			e.work(t, g)
			e.clock.Set(at(6))
			e.work(t, g)
			if n := e.n(t, "SELECT count(*) FROM incidents WHERE origin_unit IS NOT NULL"); n != 2 {
				t.Fatalf("%d incidents with an origin, want 2", n)
			}
			// The graph is down: B on e2 scores 0.7 on both; the earlier INC-1 takes it.
			fail = true
			last := e.emit(t, b, 1, "firing", at(5), "e2")
			e.clock.Set(at(8))
			e.work(t, g)
			if got := e.incidentOf(t, b, 1); got != i1.String() {
				t.Errorf("B in %s, want INC-1 (SameEntity)", got)
			}
			if v := metricValue(t, e.reg, "dash_alerting_incident_topology_unavailable_total", ""); v != 1 {
				t.Errorf("topology_unavailable = %v, want 1", v)
			}
			if got := e.n(t, "SELECT after_id FROM incident_grouper_state"); got != last {
				t.Errorf("after_id %d, want %d (the visit committed)", got, last)
			}
			// The graph is back: C on e5 scores 0.81 on INC-2 (one hop from e1), 0.74 on INC-1.
			fail = false
			e.emit(t, cr, 1, "firing", at(7), "e5")
			e.clock.Set(at(10))
			e.work(t, g)
			if got := e.incidentOf(t, cr, 1); got != i2.String() {
				t.Errorf("C in %s, want INC-2 (one hop)", got)
			}
		})
	}
}

// TestIncidentStoryboardGrouping (AI-039, SCN-006 seam): the storyboard's 14 alerts on four
// entities of one dependency chain, the frontier on and the clock in one-second steps, with a
// stage-1 result answering each new incident 5 s after it opened: the payments alert first opens
// INC-2 (one hop, 0.31), which merges into INC-1 at its result; every later alert joins INC-1.
func TestIncidentStoryboardGrouping(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newGEnv(t, c)
			day := func(h, m, s int) time.Time { return time.Date(2026, 12, 1, h, m, s, 0, time.UTC) }
			type alert struct {
				entity string
				at     time.Time
			}
			var alerts []alert
			add := func(entity string, n int, from time.Time, step time.Duration) {
				for i := range n {
					alerts = append(alerts, alert{entity, from.Add(time.Duration(i) * step)})
				}
			}
			add("psp-api", 3, day(12, 19, 40), 0)
			add("payments", 1, day(12, 19, 42), 0)
			add("payments", 3, day(12, 21, 5), time.Second)
			add("checkout", 4, day(12, 21, 30), time.Second)
			add("gateway", 3, day(12, 22, 10), time.Second)
			rules := make([]uuid.UUID, len(alerts))
			for i := range alerts {
				rules[i] = e.rule(t, "s"+strconv.Itoa(i))
			}
			graph := chain("gateway", "checkout", "payments", "psp-api")
			var frontier time.Time
			wrote := true
			g := e.grouperTopo(t, func(context.Context, core.OrgID) (Hops, error) { return GraphHops(graph), nil },
				progressOf(&frontier, &wrote, e.w.F.Token))
			explained := []string{"gateway", "checkout", "payments", "psp-api"}
			due := map[uuid.UUID]time.Time{}
			written := map[uuid.UUID]bool{}
			emitted := make([]bool, len(alerts))
			var merged time.Time
			for now := day(12, 19, 39); !now.After(day(12, 23, 0)); now = now.Add(time.Second) {
				for i, a := range alerts {
					if !emitted[i] && !a.at.After(now) {
						e.emit(t, rules[i], 1, "firing", a.at, a.entity)
						emitted[i] = true
					}
				}
				for id, d := range due {
					if !written[id] && !d.After(now) {
						incidentstest.WriteOrigin(t, e.tdb.SuperURL, e.org, id, "psp-unit", "psp-api", explained, d)
						written[id] = true
					}
				}
				e.clock.Set(now)
				frontier = now
				e.work(t, g)
				for _, row := range storetest.QueryRows(t, e.tdb.SuperURL, "SELECT id::text, to_char(opened_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') FROM incidents") {
					id := uuid.MustParse(row[0])
					if _, ok := due[id]; !ok {
						opened, _ := time.Parse(time.RFC3339, row[1])
						due[id] = opened.Add(5 * time.Second)
					}
				}
				if merged.IsZero() && e.n(t, "SELECT count(*) FROM incidents WHERE merged_into IS NOT NULL") > 0 {
					merged = now
				}
			}
			if got := e.q(t, "SELECT string_agg(number || ':' || status || ':' || coalesce(to_char(resolved_at AT TIME ZONE 'UTC', 'HH24:MI:SS'), '-'), ',' ORDER BY number) FROM incidents"); got != "1:open:-,2:resolved:12:19:47" {
				t.Errorf("incidents %q, want INC-1 open and INC-2 resolved by its merge at 12:19:47", got)
			}
			if got := e.q(t, "SELECT coalesce((SELECT r.number::text FROM incidents i JOIN incidents r ON r.id = i.merged_into WHERE i.number = 2), 'none')"); got != "1" {
				t.Errorf("INC-2 merged into %s, want INC-1", got)
			}
			got := e.q(t, `SELECT count(*) FILTER (WHERE a.active)::text || ' ' || count(*) FILTER (WHERE a.role = 'origin')::text || ' ' ||
				count(*) FILTER (WHERE a.role = 'victim')::text FROM incident_alerts a JOIN incidents i ON i.id = a.incident_id WHERE i.number = 1`)
			if got != "14 3 11" {
				t.Errorf("INC-1 active, origin, victim = %s, want 14 3 11", got)
			}
		})
	}
}

// TestGrouperOriginBacklogNotIdle (code review r1 #2): a visit whose results read was full (1 000
// rows, all folded) leaves the organisation active: the next pass, within the idle delay, reads the
// rest of the backlog.
func TestGrouperOriginBacklogNotIdle(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newGEnv(t, c)
			a := e.rule(t, "a")
			e.emit(t, a, 1, "firing", T0, "e1")
			g := e.grouper(t, 0)
			e.clock.Set(at(2))
			e.work(t, g)
			i1 := e.incident(t, 1)
			storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO incident_origin_results (org_id, incident_id, unit, entity_key, explained, created_at)
				SELECT $1, $2, 'u', 'e1', '{e1}', $3 FROM generate_series(1, 1100)`, uuid.UUID(e.org), i1, at(1))
			e.work(t, g) // stamps the first 1 000, keeps them
			e.clock.Set(at(4))
			e.work(t, g) // folds and deletes them
			if n := e.n(t, "SELECT count(*) FROM incident_origin_results"); n != 100 {
				t.Fatalf("%d result rows after the fold, want the 100 not read yet", n)
			}
			e.clock.Set(at(4).Add(time.Second))
			e.work(t, g)
			if n := e.n(t, "SELECT count(*) FROM incident_origin_results WHERE at IS NULL"); n != 0 {
				t.Errorf("%d of the remaining 100 results not read a second later, want none (the organisation was left idle)", n)
			}
		})
	}
}

// TestGrouperReopenMergeClearsAck (code review r2 #2): an acked incident whose alert leaves,
// re-enters and whose result merges it, all in one fold, ends merged with its ack cleared (the
// reopen clears it before the merge freezes it).
func TestGrouperReopenMergeClearsAck(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newGEnv(t, c)
			a, b := e.rule(t, "a"), e.rule(t, "b")
			e.emit(t, a, 1, "firing", T0, "e1")
			e.emit(t, b, 1, "firing", at(1), "e2")
			g := e.grouper(t, 0)
			e.clock.Set(at(4))
			e.work(t, g)
			i1, i2 := e.incident(t, 1), e.incident(t, 2)
			incidentstest.WriteOrigin(t, e.tdb.SuperURL, e.org, i1, "u", "e1", []string{"e2"}, at(3))
			e.work(t, g)
			e.clock.Set(at(6))
			e.work(t, g)
			e.emit(t, b, 1, "normal", at(5), "e2")
			e.clock.Set(at(8))
			e.work(t, g)
			if got := e.q(t, "SELECT status FROM incidents WHERE id = $1", i2); got != "resolved" {
				t.Fatalf("INC-2 %s after B left, want resolved", got)
			}
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE incidents SET acked_at = $2, acked_by = gen_random_uuid() WHERE id = $1", i2, at(6))
			// B re-enters at T0+7m and INC-2's result (T0+7.5m) merges it: one fold.
			e.emit(t, b, 1, "firing", at(7), "e2")
			incidentstest.WriteOrigin(t, e.tdb.SuperURL, e.org, i2, "u", "e1", []string{"e2"}, at(7.5))
			e.clock.Set(at(8.5))
			e.work(t, g)
			if n := e.n(t, "SELECT count(*) FROM incident_origin_results WHERE at IS NOT NULL"); n != 1 {
				t.Fatalf("%d stamped results, want INC-2's kept", n)
			}
			e.clock.Set(at(10))
			e.work(t, g)
			got := e.q(t, "SELECT coalesce(merged_into::text, 'null') || ' ' || coalesce(acked_at::text, 'null') || ' ' || coalesce(acked_by::text, 'null') FROM incidents WHERE id = $1", i2)
			if got != i1.String()+" null null" {
				t.Errorf("INC-2 %q, want merged into INC-1 with no ack", got)
			}
		})
	}
}

// TestGrouperOnCommit (#706 §4.1): a committed visit calls OnCommit with the pass's writer, the
// organisation and the incidents it changed that are open and unmerged; a visit that changed none,
// and a fenced pass, call nothing.
func TestGrouperOnCommit(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newGEnv(t, c)
			type call struct {
				w   Writer
				org core.OrgID
				ids []uuid.UUID
			}
			var calls []call
			g := e.grouperWith(t, Options{OnCommit: func(w Writer, org core.OrgID, ids []uuid.UUID) {
				calls = append(calls, call{w, org, append([]uuid.UUID(nil), ids...)})
			}})
			a, b := e.rule(t, "a"), e.rule(t, "b")
			e.emit(t, a, 1, "firing", T0, "e1")
			e.work(t, g)
			i1 := e.incident(t, 1)
			if len(calls) != 1 || calls[0].w != Writer(e.w) || calls[0].org != e.org || len(calls[0].ids) != 1 || calls[0].ids[0] != i1 {
				t.Fatalf("calls %+v, want one with the writer, the organisation and [INC-1]", calls)
			}
			e.clock.Set(e.clock.Now().Add(10 * time.Second))
			e.work(t, g)
			if len(calls) != 1 {
				t.Errorf("a visit that changed nothing called OnCommit: %+v", calls[1:])
			}
			stale := e.w
			e.w = &incidentstest.Writer{DB: e.db, F: incidentstest.Lease(t, e.tdb.SuperURL)}
			e.emit(t, b, 1, "firing", T0, "e2")
			e.clock.Set(e.clock.Now().Add(10 * time.Second)) // past the idle delay: the pass visits
			if err := g.Pass(itestCtx(t), stale); !errors.Is(err, core.ErrFenced) {
				t.Fatalf("fenced pass: %v", err)
			}
			if len(calls) != 1 {
				t.Errorf("a fenced pass called OnCommit: %+v", calls[1:])
			}
		})
	}
}

// TestGrouperOriginUnsupportedNoJoin (#706 code review r1 #1): an incident whose origin episode
// ended (its clear not written or folded yet) takes no alert by its origin: B on an explained
// entity opens its own incident.
func TestGrouperOriginUnsupportedNoJoin(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		for _, ended := range []bool{false, true} {
			name := c.Name + "/live"
			if ended {
				name = c.Name + "/ended"
			}
			t.Run(name, func(t *testing.T) {
				e := newGEnv(t, c)
				a, b := e.rule(t, "a"), e.rule(t, "b")
				// A's episode starts at T0 + 123.456789 ms: the unit names it to the millisecond.
				onset := T0.Add(123456789 * time.Nanosecond)
				incidentstest.Instance(t, e.tdb.SuperURL, e.org, a, 1, "firing", "e1", onset)
				e.emit(t, a, 1, "firing", onset, "e1")
				g := e.grouper(t, 0)
				e.clock.Set(at(3))
				e.work(t, g)
				i1 := e.incident(t, 1)
				incidentstest.WriteOrigin(t, e.tdb.SuperURL, e.org, i1, "e2:e1@2026-12-01T10:00:00.123Z", "e1", []string{"e1", "e2"}, at(1))
				e.work(t, g)
				e.clock.Set(at(4))
				e.work(t, g)
				if got := e.q(t, "SELECT coalesce(origin_unit, 'null') FROM incidents WHERE id = $1", i1); got == "null" {
					t.Fatal("INC-1 has no origin")
				}
				if ended {
					incidentstest.Ended(t, e.tdb.SuperURL, e.org, a, 1, "nodata", at(4))
				}
				e.emit(t, b, 1, "firing", at(5), "e2")
				e.clock.Set(at(8))
				e.work(t, g)
				want := i1.String()
				if ended {
					want = e.incident(t, 2).String()
				}
				if got := e.incidentOf(t, b, 1); got != want {
					t.Errorf("A ended %v: B in %s, want %s", ended, got, want)
				}
			})
		}
	}
}
