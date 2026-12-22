//go:build itest

package incidents

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"strconv"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/incidents/incidentstest"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/leader"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// itest:incident-grouping (#678): the grouper over real Postgres (PG 15 and 16), driven pass by
// pass through a fenced writer whose lease the test takes with superuser SQL, on a settable clock.

func itestCtx(t *testing.T) context.Context {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	t.Cleanup(cancel)
	return ctx
}

// genv is one migrated database with the bootstrap organisation.
type genv struct {
	tdb   *storetest.TestDB
	db    *store.Db
	org   core.OrgID
	w     *incidentstest.Writer
	clock *incidentstest.Clock
	reg   *prometheus.Registry
}

func newGEnv(t *testing.T, c storetest.Cluster) *genv {
	t.Helper()
	tdb := storetest.NewDB(t, c)
	seed := func() (core.BootstrapSeed, error) {
		return core.BootstrapSeed{OrgSlug: "default", OrgName: "Default organisation",
			Binding: core.BindingSeed{Slug: "default", DatasourceURL: "http://localhost:9"}}, nil
	}
	if _, err := store.Migrate(itestCtx(t), tdb.OwnerURL, store.MigrateOptions{Seed: seed}); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	db, err := store.Open(itestCtx(t), tdb.AppURL, 8)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(db.Close)
	org := core.OrgID(uuid.MustParse(storetest.QueryString(t, tdb.SuperURL, "SELECT bootstrap_org_id::text FROM install_state")))
	return &genv{tdb: tdb, db: db, org: org, w: &incidentstest.Writer{DB: db, F: incidentstest.Lease(t, tdb.SuperURL)},
		clock: incidentstest.NewClock(T0.Add(time.Hour)), reg: prometheus.NewRegistry()}
}

func (e *genv) grouper(t *testing.T, batch int) *Grouper {
	t.Helper()
	g, err := New(Options{DB: e.db, Clock: e.clock.Now, Batch: batch, Logger: slog.New(slog.DiscardHandler), Registerer: e.reg, TestDBNow: e.clock.Now,
		Budget: incidentstest.PassBudget})
	if err != nil {
		t.Fatal(err)
	}
	return g
}

func (e *genv) work(t *testing.T, g *Grouper) {
	t.Helper()
	if err := g.Pass(itestCtx(t), e.w); err != nil {
		t.Fatalf("pass: %v", err)
	}
}

func (e *genv) q(t *testing.T, sql string, args ...any) string {
	t.Helper()
	return storetest.QueryString(t, e.tdb.SuperURL, sql, args...)
}

func (e *genv) n(t *testing.T, sql string, args ...any) int64 {
	t.Helper()
	return storetest.QueryInt(t, e.tdb.SuperURL, sql, args...)
}

func (e *genv) emit(t *testing.T, r uuid.UUID, series byte, to string, at time.Time, entity string) int64 {
	t.Helper()
	return incidentstest.Emit(t, e.tdb.SuperURL, e.org, incidentstest.Event{Rule: r, Series: series, To: to, At: at, Entity: entity})
}

func (e *genv) rule(t *testing.T, uid string) uuid.UUID {
	t.Helper()
	return incidentstest.Rule(t, e.tdb.SuperURL, e.org, uid, "SEV2")
}

// incidentOf is the id of the incident the member (rule, series) last joined, "" none.
func (e *genv) incidentOf(t *testing.T, r uuid.UUID, series byte) string {
	t.Helper()
	return e.q(t, `SELECT coalesce((SELECT incident_id::text FROM incident_alerts WHERE rule_id = $1 AND labels_hash = $2
		ORDER BY joined_at DESC LIMIT 1), '')`, r, incidentstest.Hash(series))
}

// metricValue is the value of the counter name with the label value lv (any labels when "").
func metricValue(t *testing.T, reg *prometheus.Registry, name, lv string) float64 {
	t.Helper()
	mfs, err := reg.Gather()
	if err != nil {
		t.Fatal(err)
	}
	for _, mf := range mfs {
		if mf.GetName() != name {
			continue
		}
		for _, m := range mf.GetMetric() {
			for _, l := range m.GetLabel() {
				if lv == "" || l.GetValue() == lv {
					if m.GetCounter() != nil {
						return m.GetCounter().GetValue()
					}
					return m.GetGauge().GetValue()
				}
			}
			if lv == "" {
				if m.GetCounter() != nil {
					return m.GetCounter().GetValue()
				}
				return m.GetGauge().GetValue()
			}
		}
	}
	return 0
}

// TestGrouperWritesIncidents (T16-006, IA-009): TestFoldOpensAndJoins through the outbox and one
// ack, written as incidents numbered 1..5; a second pass changes only updated_at.
func TestGrouperWritesIncidents(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newGEnv(t, c)
			ra, rb, rc, rg, rd, re := e.rule(t, "a"), e.rule(t, "b"), e.rule(t, "c"), e.rule(t, "g"), e.rule(t, "d"), e.rule(t, "e")
			rh := e.rule(t, "h")
			e.emit(t, ra, 1, "firing", T0, "e1")
			e.emit(t, rg, 1, "firing", at(30), "e1")
			e.emit(t, rb, 1, "firing", at(8), "e1")
			e.emit(t, rc, 1, "firing", at(17), "e1")
			e.emit(t, rd, 1, "firing", at(1), "e2")
			e.emit(t, re, 1, "firing", at(2), "")
			e.emit(t, re, 2, "firing", at(2), "")
			// An ack (a human event, actor set): never grouped.
			last := incidentstest.Emit(t, e.tdb.SuperURL, e.org, incidentstest.Event{Rule: rh, Series: 1, To: "firing", At: at(3), Entity: "e9", Actor: true})
			g := e.grouper(t, 0)
			e.work(t, g)
			if got := e.q(t, "SELECT coalesce(string_agg(number::text, ',' ORDER BY number), '') FROM incidents"); got != "1,2,3,4,5" {
				t.Fatalf("incident numbers %q, want 1,2,3,4,5", got)
			}
			i1 := e.incidentOf(t, ra, 1)
			if e.incidentOf(t, rb, 1) != i1 || e.incidentOf(t, rc, 1) != i1 || e.incidentOf(t, rg, 1) == i1 {
				t.Error("A, B and C are not one incident without G")
			}
			if e.incidentOf(t, rh, 1) != "" {
				t.Error("the ack was grouped")
			}
			if n := e.n(t, "SELECT count(*) FROM incident_grouper_pending"); n != 0 {
				t.Errorf("%d pending, want 0", n)
			}
			if got := e.q(t, "SELECT after_id::text FROM incident_grouper_state WHERE org_id = $1", uuid.UUID(e.org)); got != strconv.FormatInt(last, 10) {
				t.Errorf("after_id %s, want %d", got, last)
			}
			snap := func() string {
				return e.q(t, `SELECT (SELECT string_agg(i::text, ';' ORDER BY number) FROM incidents i) || '|' ||
					(SELECT string_agg(a::text, ';' ORDER BY a::text) FROM incident_alerts a) || '|' ||
					(SELECT string_agg((s.after_id, s.watermark, s.fencing, s.failed_at, s.gap_until)::text, ';') FROM incident_grouper_state s)`)
			}
			before := snap()
			stamp := e.q(t, "SELECT updated_at::text FROM incident_grouper_state")
			e.work(t, g)
			if after := snap(); after != before {
				t.Errorf("the second pass changed the incidents or the state\nbefore %s\nafter  %s", before, after)
			}
			if e.q(t, "SELECT updated_at::text FROM incident_grouper_state") == stamp {
				t.Error("the second pass did not visit (updated_at unchanged)")
			}
		})
	}
}

// TestGrouperFenced (T16-006): a stale fence writes nothing.
func TestGrouperFenced(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newGEnv(t, c)
			e.emit(t, e.rule(t, "a"), 1, "firing", T0, "e1")
			stale := e.w
			e.w = &incidentstest.Writer{DB: e.db, F: incidentstest.Lease(t, e.tdb.SuperURL)}
			err := e.grouper(t, 0).Pass(itestCtx(t), stale)
			if !errors.Is(err, core.ErrFenced) {
				t.Fatalf("pass with a stale fence: %v, want ErrFenced", err)
			}
			if n := e.n(t, "SELECT (SELECT count(*) FROM incidents) + (SELECT count(*) FROM incident_grouper_state)"); n != 0 {
				t.Errorf("%d rows written under a stale fence", n)
			}
		})
	}
}

// TestGrouperDeletedBeforeStart (plan r1 #1): a rule deleted before the grouper first ran: its
// incident resolves at the deletion and a later firing is ignored.
func TestGrouperDeletedBeforeStart(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newGEnv(t, c)
			ra := e.rule(t, "a")
			e.emit(t, ra, 1, "firing", T0, "e1")
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE alert_rules SET deleted_at = $2 WHERE id = $1", ra, at(5))
			e.emit(t, ra, 1, "firing", at(6), "e1")
			e.work(t, e.grouper(t, 0))
			got := e.q(t, `SELECT i.status || ' ' || to_char(i.resolved_at AT TIME ZONE 'UTC', 'HH24:MI') || ' ' || a.active || ' ' ||
				to_char(a.last_enter_at AT TIME ZONE 'UTC', 'HH24:MI') FROM incidents i JOIN incident_alerts a ON a.incident_id = i.id`)
			if got != "resolved 10:05 false 10:00" {
				t.Errorf("incident %q, want resolved at 10:05 with A inactive, last entered 10:00", got)
			}
			if n := e.n(t, "SELECT count(*) FROM incidents"); n != 1 {
				t.Errorf("%d incidents, want 1", n)
			}
		})
	}
}

// TestGrouperDeletionAcrossBatches (plan r1 #1): a deletion seen while its rule's Enter is folded in
// an earlier batch still ends the member at the deletion time.
func TestGrouperDeletionAcrossBatches(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newGEnv(t, c)
			ra, ro := e.rule(t, "a"), e.rule(t, "o")
			e.emit(t, ra, 1, "firing", T0, "e1")
			e.emit(t, ro, 1, "firing", at(1), "e2")
			e.emit(t, ro, 1, "normal", at(2), "e2")
			last := e.emit(t, ro, 2, "firing", at(3), "e2")
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE alert_rules SET deleted_at = $2 WHERE id = $1", ra, at(4))
			g := e.grouper(t, 2)
			for range 4 {
				e.clock.Set(e.clock.Now().Add(10 * time.Second))
				e.work(t, g)
				if e.n(t, "SELECT count(*) FROM incident_alerts WHERE rule_id = $1 AND active", ra) != 0 &&
					e.n(t, "SELECT count(*) FROM incident_grouper_pending") == 0 && e.n(t, "SELECT after_id FROM incident_grouper_state") == last {
					t.Fatal("A is active after the catch-up")
				}
			}
			got := e.q(t, `SELECT a.active || ' ' || to_char(a.left_at AT TIME ZONE 'UTC', 'HH24:MI') || ' ' || i.status || ' ' ||
				to_char(i.resolved_at AT TIME ZONE 'UTC', 'HH24:MI') FROM incident_alerts a JOIN incidents i ON i.id = a.incident_id WHERE a.rule_id = $1`, ra)
			if got != "false 10:04 resolved 10:04" {
				t.Errorf("A: %q, want left at 10:04 and its incident resolved at 10:04", got)
			}
		})
	}
}

// TestGrouperReapOnly (plan r1 #1): with no events, a deleted rule's member leaves once the
// watermark passes the deletion; the cursor stays.
func TestGrouperReapOnly(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newGEnv(t, c)
			ra := e.rule(t, "a")
			id := e.emit(t, ra, 1, "firing", T0, "e1")
			g := e.grouper(t, 0)
			e.clock.Set(at(5))
			e.work(t, g)
			if e.n(t, "SELECT count(*) FROM incident_alerts WHERE active") != 1 {
				t.Fatal("A is not grouped")
			}
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE alert_rules SET deleted_at = $2 WHERE id = $1", ra, at(10))
			e.clock.Set(at(11))
			e.work(t, g)
			if e.n(t, "SELECT count(*) FROM incident_alerts WHERE active") != 1 {
				t.Error("T0+11m: A left before the watermark reached the deletion")
			}
			e.clock.Set(at(13))
			e.work(t, g)
			got := e.q(t, `SELECT a.active || ' ' || to_char(a.left_at AT TIME ZONE 'UTC', 'HH24:MI') || ' ' || s.after_id || ' ' ||
				to_char(s.watermark AT TIME ZONE 'UTC', 'HH24:MI') FROM incident_alerts a, incident_grouper_state s`)
			if want := "false 10:10 " + strconv.FormatInt(id, 10) + " 10:11"; got != want {
				t.Errorf("T0+13m: %q, want %q", got, want)
			}
		})
	}
}

// TestGrouperBadBody (§4.1): an undecodable body is skipped and counted; the cursor passes it.
func TestGrouperBadBody(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newGEnv(t, c)
			ra, rb := e.rule(t, "a"), e.rule(t, "b")
			e.emit(t, ra, 1, "firing", T0, "e1")
			incidentstest.Emit(t, e.tdb.SuperURL, e.org, incidentstest.Event{Rule: ra, Series: 2, Body: `"{"`})
			last := e.emit(t, rb, 1, "firing", at(1), "e2")
			e.work(t, e.grouper(t, 0))
			if n := e.n(t, "SELECT count(*) FROM incident_alerts"); n != 2 {
				t.Errorf("%d members, want 2", n)
			}
			if got := e.n(t, "SELECT after_id FROM incident_grouper_state"); got != last {
				t.Errorf("after_id %d, want %d", got, last)
			}
			if v := metricValue(t, e.reg, "dash_alerting_incident_grouper_failed_total", "decode"); v != 1 {
				t.Errorf("failed{decode} = %v, want 1", v)
			}
		})
	}
}

// transition writes one state transition of rule's series 1 at at (superuser SQL), creating the
// month's class-13 leaf when it is missing.
func (e *genv) transition(t *testing.T, org core.OrgID, r uuid.UUID, from, to string, at time.Time) {
	t.Helper()
	lo := time.Date(at.Year(), at.Month(), 1, 0, 0, 0, 0, time.UTC)
	leaf := "alert_transitions_r13_" + lo.Format("2006_01")
	if e.q(t, "SELECT (to_regclass($1) IS NULL)::text", "public."+leaf) == "true" {
		storetest.Exec(t, e.tdb.SuperURL, "CREATE TABLE public."+leaf+" PARTITION OF public.alert_transitions_r13 FOR VALUES FROM ('"+
			lo.Format(time.RFC3339)+"') TO ('"+lo.AddDate(0, 1, 0).Format(time.RFC3339)+"')")
	}
	storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO alert_transitions (org_id, rclass, at, id, rule_id, rule_version, labels_hash, kind, from_state,
		to_state, from_since, flags_before, flags_after, severity, entity_id, tenant_binding_id, labels, fencing, data_status)
		VALUES ($1, 13, $2, gen_random_uuid(), $3, 1, $4, 'state', $5, $6, $2, 0, 0, 'SEV2', NULL, gen_random_uuid(), '{"entity_id":"e1"}', 1, 'ok')`,
		uuid.UUID(org), at, r, incidentstest.Hash(1), from, to)
}

// TestGrouperN1PruneGap (code review r1 #4, r3): while a previous release leads for longer than its
// 7-day keep, its prune deletes events the grouper never read. When this release leads again, its
// grouper sees that it last visited an organisation more than 6 days ago: it marks itself failed
// and recovers, so the gap reads as unavailable instead of incomplete, whatever the cursor says
// (organisation B, nothing after its cursor, recovers too: the check is conservative). A quiet
// organisation Q whose grouper kept visiting (an old cursor, a recent visit) is never recovered.
func TestGrouperN1PruneGap(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newGEnv(t, c)
			now := time.Now().UTC().Truncate(time.Millisecond)
			base := now.Add(-9 * 24 * time.Hour)
			orgB, _ := core.NewOrgID()
			storetest.Exec(t, e.tdb.SuperURL, "INSERT INTO orgs (id, slug, name) VALUES ($1, 'org-b', 'Org B')", uuid.UUID(orgB))
			orgQ, _ := core.NewOrgID()
			storetest.Exec(t, e.tdb.SuperURL, "INSERT INTO orgs (id, slug, name) VALUES ($1, 'org-q', 'Org Q')", uuid.UUID(orgQ))
			rq := incidentstest.Rule(t, e.tdb.SuperURL, orgQ, "q", "SEV2")
			incidentstest.Emit(t, e.tdb.SuperURL, orgQ, incidentstest.Event{Rule: rq, Series: 1, To: "firing", At: base, Entity: "e3"})
			ra := e.rule(t, "a")
			rb := incidentstest.Rule(t, e.tdb.SuperURL, orgB, "b", "SEV2")
			e.emit(t, ra, 1, "firing", base, "e1")
			e.transition(t, e.org, ra, "normal", "firing", base)
			incidentstest.Emit(t, e.tdb.SuperURL, orgB, incidentstest.Event{Rule: rb, Series: 1, To: "firing", At: base, Entity: "e2"})
			g := e.grouper(t, 0)
			e.clock.Set(base.Add(time.Hour))
			e.work(t, g)
			i1 := e.incidentOf(t, ra, 1)
			if i1 == "" {
				t.Fatal("A is not grouped")
			}
			// The previous release leads for 8 days: no grouper visit; A's normal at base + 2 h is
			// consumed and pruned (its transition row stays), a later firing of A is still in the outbox.
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE incident_grouper_state SET updated_at = now() - interval '8 days' WHERE org_id <> $1", uuid.UUID(orgQ))
			e.transition(t, e.org, ra, "firing", "normal", base.Add(2*time.Hour))
			e.emit(t, ra, 1, "firing", now.Add(-time.Hour), "e1")
			incidentstest.Instance(t, e.tdb.SuperURL, e.org, ra, 1, "firing", "e1", now.Add(-time.Hour))
			r := now.Add(time.Minute)
			e.clock.Set(r)
			e.work(t, g)
			if got := e.q(t, "SELECT (gap_until = $2 AND failed_at IS NULL)::text FROM incident_grouper_state WHERE org_id = $1", uuid.UUID(e.org), r); got != "true" {
				t.Errorf("org A: gap_until %s, want the recovery at %v", e.q(t, "SELECT coalesce(gap_until::text, 'null') FROM incident_grouper_state WHERE org_id = $1", uuid.UUID(e.org)), r)
			}
			if st := e.q(t, "SELECT status FROM incidents WHERE id = $1", i1); st != "resolved" {
				t.Errorf("A's old incident is %s, want resolved by the cut", st)
			}
			h, err := NewSource(e.db).History(itestCtx(t), rcOf(e.org), core.IncidentQuery{Entities: []string{"e1"}, FromMs: ms(base), ToMs: ms(now)})
			if err != nil || h.Available {
				t.Errorf("history over the N-1 period: %+v %v, want unavailable", h, err)
			}
			if got := e.q(t, "SELECT (gap_until = $2)::text FROM incident_grouper_state WHERE org_id = $1", uuid.UUID(orgB), r); got != "true" {
				t.Errorf("org B (not visited for 8 days, nothing after its cursor): gap_until %s, want the recovery",
					e.q(t, "SELECT coalesce(gap_until::text, 'null') FROM incident_grouper_state WHERE org_id = $1", uuid.UUID(orgB)))
			}
			// Q's grouper kept visiting: its cursor is 9 days old but its visits are recent.
			for range 3 {
				e.clock.Set(e.clock.Now().Add(10 * time.Second))
				e.work(t, g)
			}
			if got := e.q(t, "SELECT coalesce(gap_until::text, 'null') || ' ' || coalesce(failed_at::text, 'null') FROM incident_grouper_state WHERE org_id = $1", uuid.UUID(orgQ)); got != "null null" {
				t.Errorf("the quiet org Q was recovered: gap_until and failed_at %s", got)
			}
		})
	}
}

// TestGrouperN1PruneGapNoCursor (code review r2): an organisation first visited before any
// transition has no cursor event time; the grouper's first visit (created_at) is the reference
// instead. A previous release then leads for 8 days and prunes A's firing and normal, which the
// grouper never read: the next visit marks itself failed and recovers, and the history over the
// period is unavailable.
func TestGrouperN1PruneGapNoCursor(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newGEnv(t, c)
			now := time.Now().UTC().Truncate(time.Millisecond)
			base := now.Add(-9 * 24 * time.Hour)
			ra := e.rule(t, "a")
			g := e.grouper(t, 0)
			e.clock.Set(base)
			e.work(t, g)
			if got := e.q(t, "SELECT coalesce(cursor_at::text, 'null') FROM incident_grouper_state WHERE org_id = $1", uuid.UUID(e.org)); got != "null" {
				t.Fatalf("cursor_at after an empty visit %s, want null", got)
			}
			// The first and last visit 8 days ago, then the previous release leads: A fires and
			// resolves, its events consumed and pruned (the transition rows stay).
			storetest.Exec(t, e.tdb.SuperURL, `DO $$ BEGIN
				UPDATE incident_grouper_state SET updated_at = now() - interval '8 days';
				IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'incident_grouper_state' AND column_name = 'created_at') THEN
					EXECUTE 'UPDATE incident_grouper_state SET created_at = now() - interval ''8 days''';
				END IF; END $$`)
			e.transition(t, e.org, ra, "normal", "firing", base.Add(24*time.Hour))
			e.transition(t, e.org, ra, "firing", "normal", base.Add(25*time.Hour))
			incidentstest.Instance(t, e.tdb.SuperURL, e.org, ra, 1, "normal", "e1", base.Add(25*time.Hour))
			r := now.Add(time.Minute)
			e.clock.Set(r)
			e.work(t, g)
			if got := e.q(t, "SELECT (gap_until = $2 AND failed_at IS NULL)::text FROM incident_grouper_state WHERE org_id = $1", uuid.UUID(e.org), r); got != "true" {
				t.Errorf("gap_until %s, want the recovery at %v", e.q(t, "SELECT coalesce(gap_until::text, 'null') FROM incident_grouper_state WHERE org_id = $1", uuid.UUID(e.org)), r)
			}
			h, err := NewSource(e.db).History(itestCtx(t), rcOf(e.org), core.IncidentQuery{Entities: []string{"e1"}, FromMs: ms(base), ToMs: ms(now)})
			if err != nil || h.Available {
				t.Errorf("history over the N-1 period: %+v %v, want unavailable", h, err)
			}
		})
	}
}

// TestGrouperN1PruneGapEarlyTransition (code review r3): a transition timed before the grouper's
// reference (a catch-up tick scheduled before its last visit) is committed by a previous release
// after that visit and pruned unread. Whatever the event times, a grouper not run for more than 6
// days recovers with a clean cut and the gap reads as unavailable.
func TestGrouperN1PruneGapEarlyTransition(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newGEnv(t, c)
			now := time.Now().UTC().Truncate(time.Millisecond)
			base := now.Add(-9 * 24 * time.Hour)
			ra := e.rule(t, "a")
			g := e.grouper(t, 0)
			e.clock.Set(base)
			e.work(t, g)
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE incident_grouper_state SET updated_at = now() - interval '8 days', created_at = now() - interval '8 days'")
			// A's firing, timed an hour before the visit, committed and pruned by the previous release.
			e.transition(t, e.org, ra, "normal", "firing", base.Add(-time.Hour))
			incidentstest.Instance(t, e.tdb.SuperURL, e.org, ra, 1, "firing", "e1", base.Add(-time.Hour))
			r := now.Add(time.Minute)
			e.clock.Set(r)
			e.work(t, g)
			if got := e.q(t, "SELECT (gap_until = $2 AND failed_at IS NULL)::text FROM incident_grouper_state WHERE org_id = $1", uuid.UUID(e.org), r); got != "true" {
				t.Errorf("gap_until %s, want the recovery at %v", e.q(t, "SELECT coalesce(gap_until::text, 'null') FROM incident_grouper_state WHERE org_id = $1", uuid.UUID(e.org)), r)
			}
			if got := e.q(t, "SELECT count(*)::text || ' ' || coalesce(bool_and(opened_at = $1)::text, 'none') FROM incidents", base.Add(-time.Hour)); got != "1 true" {
				t.Errorf("incidents after the cut %q, want A's live alert in one incident from its episode start", got)
			}
			h, err := NewSource(e.db).History(itestCtx(t), rcOf(e.org), core.IncidentQuery{Entities: []string{"e1"}, FromMs: ms(base), ToMs: ms(now)})
			if err != nil || h.Available {
				t.Errorf("history over the N-1 period: %+v %v, want unavailable", h, err)
			}
		})
	}
}

// emitT emits a transition event and writes its alert_transitions row.
func (e *genv) emitT(t *testing.T, r uuid.UUID, series byte, to string, at time.Time, entity string) int64 {
	t.Helper()
	id := e.emit(t, r, series, to, at, entity)
	incidentstest.Transition(t, e.tdb.SuperURL, e.org, r, series, to, at, false)
	return id
}

// progressOf is a ProgressFunc publishing frontier for token (wrote as given), nothing else.
func progressOf(frontier *time.Time, wrote *bool, token int64) ProgressFunc {
	return func(_ core.OrgID, tok int64) (time.Time, bool, bool) {
		if tok != token || frontier.IsZero() {
			return time.Time{}, false, false
		}
		return *frontier, *wrote, true
	}
}

func (e *genv) grouperWith(t *testing.T, o Options) *Grouper {
	t.Helper()
	o.DB, o.Clock, o.Logger, o.Registerer, o.TestDBNow = e.db, e.clock.Now, slog.New(slog.DiscardHandler), prometheus.NewRegistry(), e.clock.Now
	g, err := New(o)
	if err != nil {
		t.Fatal(err)
	}
	return g
}

// TestGrouperFrontierFoldsNow (#694 §4.1): with the evaluator's frontier past an event for the
// current term, the event is folded on the first visit, long before the watermark passes it; a
// frontier published for another term is ignored and the event is held.
func TestGrouperFrontierFoldsNow(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			for _, same := range []bool{true, false} {
				e := newGEnv(t, c)
				e.clock.Set(T0.Add(time.Second))
				a := e.rule(t, "a")
				e.emit(t, a, 1, "firing", T0, "e1")
				f, wrote := T0.Add(time.Second), true
				tok := e.w.F.Token
				if !same {
					tok++
				}
				e.work(t, e.grouperWith(t, Options{Progress: progressOf(&f, &wrote, tok)}))
				folded := e.incidentOf(t, a, 1) != ""
				held := e.n(t, "SELECT count(*) FROM incident_grouper_pending")
				if same && (!folded || held != 0) {
					t.Errorf("frontier of this term: folded %v, %d held; want folded at once", folded, held)
				}
				if !same && (folded || held != 1) {
					t.Errorf("frontier of another term: folded %v, %d held; want held", folded, held)
				}
			}
		})
	}
}

// TestSettleFrontierPersistedEqualTime (#694 r1 #2): A and B at T0 commit separately. Visit 1 reads
// A with the frontier at T0 (B in flight): A is held and the frontier column is T0. Visit 2 reads B
// with the frontier at T0+1m: neither is late, and both fold in Less order (the first opens the
// incident and names it).
func TestSettleFrontierPersistedEqualTime(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newGEnv(t, c)
			e.clock.Set(T0.Add(time.Second))
			a, b := e.rule(t, "a"), e.rule(t, "b")
			f, wrote := T0, true
			g := e.grouperWith(t, Options{Progress: progressOf(&f, &wrote, e.w.F.Token)})
			e.emit(t, a, 1, "firing", T0, "e1")
			e.work(t, g)
			if e.incidentOf(t, a, 1) != "" || e.n(t, "SELECT count(*) FROM incident_grouper_pending") != 1 {
				t.Fatal("visit 1: A was folded; want it held (not before the frontier)")
			}
			if n := e.n(t, "SELECT count(*) FROM incident_grouper_state WHERE frontier = $1", T0); n != 1 {
				t.Errorf("visit 1: frontier column %s, want T0", e.q(t, "SELECT coalesce(frontier::text, 'null') FROM incident_grouper_state"))
			}
			e.emit(t, b, 1, "firing", T0, "e1")
			f = T0.Add(time.Minute)
			e.clock.Set(T0.Add(2 * time.Second))
			e.work(t, g)
			ia, ib := e.incidentOf(t, a, 1), e.incidentOf(t, b, 1)
			if ia == "" || ia != ib {
				t.Fatalf("visit 2: A in %q, B in %q; want one incident", ia, ib)
			}
			first := "Rule a"
			if bytes.Compare(b[:], a[:]) < 0 {
				first = "Rule b"
			}
			if got := e.q(t, "SELECT title FROM incidents WHERE id = $1::uuid", ia); got != first {
				t.Errorf("the incident is %q, want %q (the first in Less order opens it)", got, first)
			}
		})
	}
}

// TestGrouperStampsTransitions (#694 §4.2): the grouper stamps the state transitions it folds with
// their incident and keeps alert_instances.incident_id current; a flag row is never stamped; a
// second pass changes nothing.
func TestGrouperStampsTransitions(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newGEnv(t, c)
			a := e.rule(t, "a")
			incidentstest.Instance(t, e.tdb.SuperURL, e.org, a, 1, "firing", "e1", T0)
			e.emitT(t, a, 1, "firing", T0, "e1")
			incidentstest.Transition(t, e.tdb.SuperURL, e.org, a, 1, "firing", T0.Add(time.Minute), true)
			g := e.grouper(t, 0)
			e.work(t, g)
			i1 := e.incidentOf(t, a, 1)
			inst := func() string {
				return e.q(t, "SELECT coalesce(incident_id::text, 'null') FROM alert_instances WHERE rule_id = $1", a)
			}
			if i1 == "" || inst() != i1 {
				t.Fatalf("after the Enter: incident %q, instance %s; want I1 on the instance", i1, inst())
			}
			incidentstest.Instance(t, e.tdb.SuperURL, e.org, a, 1, "normal", "e1", T0.Add(5*time.Minute))
			e.emitT(t, a, 1, "normal", T0.Add(5*time.Minute), "e1")
			e.work(t, g)
			stamps := func() string {
				return e.q(t, `SELECT string_agg(kind || '@' || to_char(at AT TIME ZONE 'UTC', 'HH24:MI') || '=' || coalesce(incident_id::text, 'null'), ','
					ORDER BY at, kind) FROM alert_transitions WHERE rule_id = $1`, a)
			}
			want := "state@10:00=" + i1 + ",flag@10:01=null,state@10:05=" + i1
			if got := stamps(); got != want {
				t.Errorf("transitions %s, want %s", got, want)
			}
			if inst() != "null" {
				t.Errorf("after the Leave: instance %s, want null", inst())
			}
			e.work(t, g)
			if got := stamps(); got != want || inst() != "null" {
				t.Errorf("rerun changed the stamps (%s) or the instance (%s)", got, inst())
			}
		})
	}
}

// TestGrouperVisitsWrittenOrgFirst (#694 §4.1): an organisation the evaluator wrote in its last
// pass is visited first and skips the idle rule; with a budget for one visit, it is the one.
func TestGrouperVisitsWrittenOrgFirst(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newGEnv(t, c)
			orgB, _ := core.NewOrgID()
			storetest.Exec(t, e.tdb.SuperURL, "INSERT INTO orgs (id, slug, name) VALUES ($1, 'org-b', 'Org B')", uuid.UUID(orgB))
			written := map[core.OrgID]bool{}
			progress := func(org core.OrgID, tok int64) (time.Time, bool, bool) {
				return time.Time{}, written[org], tok == e.w.F.Token
			}
			g := e.grouperWith(t, Options{Progress: progress, Budget: time.Nanosecond})
			// Two passes: each organisation is visited once and, having read nothing, goes idle.
			e.work(t, g)
			e.work(t, g)
			if n := e.n(t, "SELECT count(*) FROM incident_grouper_state"); n != 2 {
				t.Fatalf("%d grouper rows after two passes, want both organisations visited", n)
			}
			stamp := func(org core.OrgID) string {
				return e.q(t, "SELECT updated_at::text FROM incident_grouper_state WHERE org_id = $1", uuid.UUID(org))
			}
			for _, w := range []core.OrgID{e.org, orgB} {
				clear(written)
				written[w] = true
				other := orgB
				if w == orgB {
					other = e.org
				}
				before, beforeOther := stamp(w), stamp(other)
				e.work(t, g)
				if stamp(w) == before {
					t.Errorf("the written organisation %s was not visited (idle and budget)", w)
				}
				if stamp(other) != beforeOther {
					t.Errorf("the idle organisation %s was visited before the written one", other)
				}
			}
		})
	}
}

// bulkEmit inserts n firing Enters of rule r at at, series 1..n (no entity), into org's outbox.
func (e *genv) bulkEmit(t *testing.T, org core.OrgID, r uuid.UUID, n int, at time.Time) {
	t.Helper()
	storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO alert_events (org_id, rule_id, labels_hash, kind, idem_key, fencing, body, visible_at)
		SELECT $1::uuid, $2::uuid, int8send(g::bigint), 'transition', sha256(convert_to($2::uuid::text || ':' || g, 'UTF8')), 1,
			jsonb_build_object('v', 1, 'rule', 'r', 'ruleId', $2::uuid::text, 'version', 1, 'placeholder', false,
				'labels', jsonb_build_object('series', 's' || g), 'from', 'normal', 'to', 'firing', 'flags', '[]'::jsonb, 'data', 'ok',
				't', $3::text, 'value', 1, 'severity', 'SEV2', 'notify', true), $4::timestamptz
		FROM generate_series(1, $5::int) g ORDER BY g`,
		uuid.UUID(org), r, at.UTC().Format("2006-01-02T15:04:05.000Z"), at, n)
}

// countLogs counts log records by message.
type countLogs struct {
	mu sync.Mutex
	n  map[string]int
}

func (h *countLogs) Enabled(context.Context, slog.Level) bool { return true }
func (h *countLogs) Handle(_ context.Context, r slog.Record) error {
	h.mu.Lock()
	h.n[r.Message]++
	h.mu.Unlock()
	return nil
}
func (h *countLogs) WithAttrs([]slog.Attr) slog.Handler { return h }
func (h *countLogs) WithGroup(string) slog.Handler      { return h }
func (h *countLogs) count(msg string) int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.n[msg]
}

// TestGrouperBatchShrinks (#737 §3.3, review r2 #6): a visit that overruns its deadline halves
// the organisation's batch until one commits; three commits in a row double it again (cap 1000);
// every event is folded. The events are behind the watermark, so each visit folds what it reads.
func TestGrouperBatchShrinks(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newGEnv(t, c)
			a := e.rule(t, "a")
			cost := func(ctx context.Context, events int) error {
				timer := time.NewTimer(time.Duration(events) * 3 * time.Millisecond)
				defer timer.Stop()
				select {
				case <-timer.C:
					return nil
				case <-ctx.Done():
					return ctx.Err()
				}
			}
			g := e.grouperWith(t, Options{TestFoldCost: cost})
			// An empty visit first: the watermark (now − L) passes T0, so the events fold as they are
			// read, a batch at a time.
			e.work(t, g)
			e.bulkEmit(t, e.org, a, 1000, T0)
			stamp := func() string {
				return e.q(t, "SELECT coalesce((SELECT updated_at::text FROM incident_grouper_state WHERE org_id = $1), '')", uuid.UUID(e.org))
			}
			step := func() bool {
				before := stamp()
				e.clock.Set(e.clock.Now().Add(6 * time.Second)) // past the idle rule
				e.work(t, g)
				return stamp() != before
			}
			if step() || g.Batch(e.org) != 500 {
				t.Fatalf("visit 1 of 1000 events at 3 ms each: committed %v, batch %d; want a failure and batch 500", stamp() != "", g.Batch(e.org))
			}
			if n := e.n(t, "SELECT count(*) FROM incidents"); n != 0 {
				t.Fatalf("%d incidents after the failed visit, want 0", n)
			}
			committed := false
			for range 4 {
				b := g.Batch(e.org)
				if step() {
					committed = b <= 500
					break
				}
			}
			if !committed {
				t.Fatal("no visit with batch ≤ 500 committed within 4 passes")
			}
			streak, doubled := 1, false
			for range 20 {
				b := g.Batch(e.org)
				if !step() {
					streak = 0
					continue
				}
				streak++
				if streak == 3 {
					if got := g.Batch(e.org); got != min(2*b, 1000) {
						t.Errorf("batch %d after three commits from %d, want %d", got, b, min(2*b, 1000))
					}
					doubled, streak = true, 0
				}
				if doubled && e.n(t, "SELECT count(*) FROM incidents") == 1000 {
					break
				}
			}
			if !doubled {
				t.Error("the batch never doubled after three commits")
			}
			if n := e.n(t, "SELECT count(*) FROM incidents"); n != 1000 {
				t.Errorf("%d incidents, want 1000 (every event folded)", n)
			}
		})
	}
}

// TestGrouperVisitOverrun (#737 §3.3, review r3 #5): a visit that does not return within its
// deadline + 100 ms is left behind: the pass moves on, later passes skip its organisation while it
// runs (counted as overruns, logged once) and visit the others, the overrun visit commits
// nothing, and the organisation is visited again at half the batch once it returned.
func TestGrouperVisitOverrun(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newGEnv(t, c)
			orgB, _ := core.NewOrgID()
			storetest.Exec(t, e.tdb.SuperURL, "INSERT INTO orgs (id, slug, name) VALUES ($1, 'org-b', 'Org B')", uuid.UUID(orgB))
			ra := e.rule(t, "a")
			rb := incidentstest.Rule(t, e.tdb.SuperURL, orgB, "b", "SEV2")
			var slept atomic.Bool
			cost := func(_ context.Context, events int) error {
				if events > 500 && slept.CompareAndSwap(false, true) {
					time.Sleep(20 * time.Second) // ignores its context
				}
				return nil
			}
			log := &countLogs{n: map[string]int{}}
			reg := prometheus.NewRegistry()
			g, err := New(Options{DB: e.db, Clock: e.clock.Now, Logger: slog.New(log), Registerer: reg, TestDBNow: e.clock.Now, TestFoldCost: cost})
			if err != nil {
				t.Fatal(err)
			}
			var marks []time.Time
			mark := func(context.Context, *leader.Writer) error {
				marks = append(marks, time.Now())
				return nil
			}
			work := leader.Sequence(mark, func(ctx context.Context, _ *leader.Writer) error { return g.Pass(ctx, e.w) }, mark)
			// Empty visits first: the watermarks (now − L) pass T0, so the events fold as they are read.
			e.work(t, g)
			e.work(t, g)
			e.bulkEmit(t, e.org, ra, 1000, T0)
			e.bulkEmit(t, orgB, rb, 3, T0)
			e.clock.Set(e.clock.Now().Add(6 * time.Second)) // past the idle rule
			incidentsOf := func(org core.OrgID) int64 {
				return e.n(t, "SELECT count(*) FROM incidents WHERE org_id = $1", uuid.UUID(org))
			}
			start := time.Now()
			var first time.Duration
			bDuring, aCommitted := false, int64(0)
			for i := 0; time.Since(start) < 40*time.Second; i++ {
				ps := time.Now()
				if err := work(itestCtx(t), nil); err != nil {
					t.Fatalf("pass %d: %v", i, err)
				}
				if i == 0 {
					first = time.Since(ps)
				}
				running := time.Since(start) < 19*time.Second
				if running && incidentsOf(e.org) != 0 {
					t.Fatalf("org A has incidents while its overrun visit runs")
				}
				if running && incidentsOf(orgB) == 3 {
					bDuring = true
				}
				if n := incidentsOf(e.org); n > 0 && aCommitted == 0 {
					aCommitted = n
					if b := g.Batch(e.org); b != 500 {
						t.Errorf("org A's first commit at batch %d, want 500", b)
					}
				}
				if aCommitted > 0 {
					break
				}
				time.Sleep(500 * time.Millisecond)
			}
			// The pass waits at most the visit budget + 100 ms for a visit; one visit may start up to
			// the 300 ms pass budget in.
			if first > 2100*time.Millisecond+300*time.Millisecond+200*time.Millisecond {
				t.Errorf("the first pass took %v, want about 2.1 s", first)
			}
			gap := time.Duration(0)
			for i := 1; i < len(marks); i++ {
				gap = max(gap, marks[i].Sub(marks[i-1]))
			}
			if gap > 10*time.Second {
				t.Errorf("largest gap between marks %v, want ≤ 10 s", gap)
			}
			if !bDuring {
				t.Error("org B was not folded while org A's visit overran")
			}
			if v := metricValue(t, reg, "dash_alerting_incident_grouper_failed_total", "overrun"); v < 2 {
				t.Errorf("overruns counted %v, want the overrun and the skipped passes", v)
			}
			if n := log.count("alerting_incident_grouper_overrun"); n != 1 {
				t.Errorf("%d alerting_incident_grouper_overrun logs, want 1", n)
			}
			if aCommitted != 500 {
				t.Errorf("org A's first commit opened %d incidents, want 500 (batch 500)", aCommitted)
			}
		})
	}
}

// TestGrouperNumbersInFoldOrder (IA-009, #737 §3.4): a visit opening 5 incidents numbers them
// consecutively from the organisation's next number, in fold order.
func TestGrouperNumbersInFoldOrder(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newGEnv(t, c)
			storetest.Exec(t, e.tdb.SuperURL, "INSERT INTO org_sequences (org_id, kind, next) VALUES ($1, 'incident', 8)", uuid.UUID(e.org))
			a := e.rule(t, "a")
			for i := range 5 {
				e.emit(t, a, byte(i+1), "firing", T0.Add(time.Duration(4-i)*time.Minute), "e"+strconv.Itoa(i))
			}
			e.work(t, e.grouper(t, 0))
			got := e.q(t, "SELECT string_agg(number::text, ',' ORDER BY opened_at) FROM incidents")
			if got != "8,9,10,11,12" {
				t.Errorf("numbers by opening %s, want 8,9,10,11,12", got)
			}
		})
	}
}
