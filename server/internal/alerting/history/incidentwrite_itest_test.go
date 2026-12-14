//go:build itest

package history_test

import (
	"errors"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The incident writes (#695 §4.3): ack, unack and resolve over the history service and the
// gateway; the audit events, the rows they leave, the grouper's lock, and the refusals.

// set runs one incident write of every readable rule (check nil: all).
func (e *ienv) set(t *testing.T, id string, a core.IncidentAction, check core.RuleReadFilter) (core.AlertIncident, error) {
	t.Helper()
	return e.svc.SetIncident(itestCtx(t), e.rc(), id, a, core.AllRules, check)
}

// audits counts the audit events of action on resource.
func (e *ienv) audits(t *testing.T, action, resource string) int64 {
	t.Helper()
	return storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM audit_events WHERE action = $1 AND resource_kind = 'incident' AND resource_id = $2",
		action, resource)
}

// incidentRow is the stored row of incident n as text: status, resolved_by, acked_by, acked_at.
func (e *ienv) incidentRow(t *testing.T, n int) string {
	t.Helper()
	return e.q(t, `SELECT status || '|' || coalesce(resolved_by::text, '') || '|' || coalesce(acked_by::text, '') || '|' ||
		coalesce(acked_at::text, '') || '|' || coalesce(resolved_at::text, '') FROM incidents WHERE number = $1`, n)
}

func (e *ienv) q(t *testing.T, sql string, args ...any) string {
	t.Helper()
	return storetest.QueryString(t, e.tdb.SuperURL, sql, args...)
}

// TestIncidentAckUnack (T11-017): an ack sets the ack fields with one audit event; a second ack
// writes nothing; an unack clears it, and the incident is unowned from the unack; an ack of a
// resolved incident is refused.
func TestIncidentAckUnack(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newIEnv(t, c)
			ra, _ := e.rule(t, "A", "SEV2")
			rb, _ := e.rule(t, "B", "SEV2")
			e.event(t, ra, 1, "firing", "e1", "SEV2", e.at(0))
			e.event(t, rb, 1, "firing", "e2", "SEV2", e.at(1))
			e.event(t, rb, 1, "normal", "e2", "SEV2", e.at(2))
			e.group(t)
			before := time.Now()
			got, err := e.set(t, "INC-1", core.IncidentAck, nil)
			if err != nil {
				t.Fatalf("ack: %v", err)
			}
			actor := core.LocalActor().ID
			if got.AckedBy == nil || *got.AckedBy != actor || got.AckedAt == nil || got.AckedAt.Before(before.Add(-time.Minute)) || got.UnownedSince != nil {
				t.Errorf("acked row %+v, want ackedBy the actor, ackedAt now, not unowned", got)
			}
			if n := e.audits(t, "incident.ack", "INC-1"); n != 1 {
				t.Errorf("%d incident.ack audits, want 1", n)
			}
			again, err := e.set(t, "INC-1", core.IncidentAck, nil)
			if err != nil || again.AckedAt == nil || !again.AckedAt.Equal(*got.AckedAt) {
				t.Errorf("second ack: %+v %v, want the first ack kept", again, err)
			}
			if n := e.audits(t, "incident.ack", "INC-1"); n != 1 {
				t.Errorf("%d incident.ack audits after a second ack, want 1", n)
			}
			un, err := e.set(t, "INC-1", core.IncidentUnack, nil)
			if err != nil {
				t.Fatalf("unack: %v", err)
			}
			unackedAt := pgTime(t, e.q(t, "SELECT (extract(epoch FROM unacked_at) * 1000000)::bigint::text FROM incidents WHERE number = 1"))
			if un.AckedAt != nil || un.AckedBy != nil || un.UnownedSince == nil || !un.UnownedSince.Equal(unackedAt) {
				t.Errorf("unacked row %+v, want no ack and unowned since the unack %v", un, unackedAt)
			}
			if n := e.audits(t, "incident.unack", "INC-1"); n != 1 {
				t.Errorf("%d incident.unack audits, want 1", n)
			}
			if _, err := e.set(t, "INC-2", core.IncidentAck, nil); !errors.Is(err, core.ErrIncidentNotOpen) {
				t.Errorf("ack of resolved INC-2: %v, want ErrIncidentNotOpen", err)
			}
			r := post(t, e.incHandler(nil), incidentsRoute+"/INC-2/ack", nil)
			if r.status != http.StatusConflict || r.reason() != "alerts.incident.notOpen" {
				t.Errorf("POST INC-2/ack: %d %s, want 409 alerts.incident.notOpen", r.status, r.raw)
			}
		})
	}
}

// pgTime reads µs since the epoch as text.
func pgTime(t *testing.T, s string) time.Time {
	t.Helper()
	var us int64
	for _, ch := range s {
		if ch < '0' || ch > '9' {
			t.Fatalf("time %q", s)
		}
		us = us*10 + int64(ch-'0')
	}
	return time.UnixMicro(us).UTC()
}

// TestIncidentAckClearedOnReopen (#695 §4.4): the grouper's reopen of an acked incident clears its
// ack; the incident is unowned from the re-entry.
func TestIncidentAckClearedOnReopen(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newIEnv(t, c)
			ra, _ := e.rule(t, "A", "SEV2")
			e.event(t, ra, 1, "firing", "e1", "SEV2", e.at(0))
			e.group(t)
			if _, err := e.set(t, "INC-1", core.IncidentAck, nil); err != nil {
				t.Fatalf("ack: %v", err)
			}
			e.event(t, ra, 1, "normal", "e1", "SEV2", e.at(5))
			e.event(t, ra, 1, "firing", "e1", "SEV2", e.at(12))
			e.group(t)
			d, err := e.detail(t, "INC-1", nil)
			if err != nil {
				t.Fatal(err)
			}
			if d.Status != "open" || d.AckedAt != nil || d.AckedBy != nil || d.UnownedSince == nil || !d.UnownedSince.Equal(e.at(12)) {
				t.Errorf("reopened %+v, want open, no ack, unowned since T0+12m", d.AlertIncident)
			}
			if n := storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM incidents"); n != 1 {
				t.Errorf("%d incidents, want the one reopened", n)
			}
		})
	}
}

// TestIncidentResolve (issue #695 API): a human resolve ends every member at t with one audit
// event and clears the instances' incident; a later Enter of a member opens a new incident and
// the resolved one stays resolved.
func TestIncidentResolve(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newIEnv(t, c)
			ra, _ := e.rule(t, "A", "SEV2")
			rb, _ := e.rule(t, "B", "SEV2")
			e.event(t, ra, 1, "firing", "e1", "SEV2", e.at(0))
			e.event(t, rb, 1, "firing", "e1", "SEV2", e.at(1))
			e.group(t)
			if n := storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM alert_instances WHERE incident_id IS NOT NULL"); n != 2 {
				t.Fatalf("%d instances name their incident before the resolve, want 2", n)
			}
			got, err := e.set(t, "INC-1", core.IncidentResolve, nil)
			if err != nil {
				t.Fatalf("resolve: %v", err)
			}
			at := pgTime(t, e.q(t, "SELECT (extract(epoch FROM resolved_at) * 1000000)::bigint::text FROM incidents WHERE number = 1"))
			actor := core.LocalActor().ID
			if got.Status != "resolved" || got.ResolvedBy == nil || *got.ResolvedBy != actor || got.ResolvedAt == nil || !got.ResolvedAt.Equal(at) ||
				got.ActiveAlertCount != 0 {
				t.Errorf("resolved row %+v, want resolved by the actor at %v", got, at)
			}
			if n := storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM incident_alerts WHERE NOT active AND left_at = (SELECT resolved_at FROM incidents WHERE number = 1)"); n != 2 {
				t.Errorf("%d members left at the resolve, want 2", n)
			}
			if n := e.audits(t, "incident.resolve", "INC-1"); n != 1 {
				t.Errorf("%d incident.resolve audits, want 1", n)
			}
			if d := e.q(t, "SELECT diff::text FROM audit_events WHERE action = 'incident.resolve'"); d != `{"members": 2}` {
				t.Errorf("resolve audit diff %s, want {\"members\": 2}", d)
			}
			if n := storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM alert_instances WHERE incident_id IS NOT NULL"); n != 0 {
				t.Errorf("%d instances still name an incident, want 0", n)
			}
			row := e.incidentRow(t, 1)
			e.event(t, ra, 1, "normal", "e1", "SEV2", e.at(70))
			e.event(t, ra, 1, "firing", "e1", "SEV2", e.at(75))
			e.group(t)
			if got := e.incidentRow(t, 1); got != row {
				t.Errorf("INC-1 changed after the re-fire: %s, want %s", got, row)
			}
			if n := storetest.QueryInt(t, e.tdb.SuperURL, `SELECT count(*) FROM incident_alerts a JOIN incidents i ON i.org_id = a.org_id AND i.id = a.incident_id
				WHERE i.number = 2 AND a.rule_id = $1 AND a.active`, ra); n != 1 {
				t.Errorf("A is not active in a new INC-2")
			}
			if again, err := e.set(t, "INC-1", core.IncidentResolve, nil); err != nil || again.Status != "resolved" || e.audits(t, "incident.resolve", "INC-1") != 1 {
				t.Errorf("a second resolve: %+v %v, want the answer and no write", again, err)
			}
		})
	}
}

// TestIncidentResolveVisibility (#695 r1 #2): an unknown and a hidden incident answer one 404
// body; an incident with an unreadable member is 403 incident.partialRead; nothing is written.
func TestIncidentResolveVisibility(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newIEnv(t, c)
			ra, _ := e.rule(t, "A", "SEV2")
			rb, _ := e.rule(t, "B", "SEV2")
			e.event(t, ra, 1, "firing", "e1", "SEV2", e.at(0))
			e.event(t, rb, 1, "firing", "e1", "SEV2", e.at(1))
			e.event(t, rb, 2, "firing", "e9", "SEV2", e.at(2))
			e.group(t)
			h := e.incHandler(onlyRules{ids: []uuid.UUID{ra}})
			unknown := post(t, h, incidentsRoute+"/INC-99/resolve", nil)
			hidden := post(t, h, incidentsRoute+"/INC-2/resolve", nil)
			if unknown.status != http.StatusNotFound || hidden.status != http.StatusNotFound || string(unknown.raw) != string(hidden.raw) {
				t.Errorf("unknown %d %s, hidden %d %s; want one 404 body", unknown.status, unknown.raw, hidden.status, hidden.raw)
			}
			partial := post(t, h, incidentsRoute+"/INC-1/resolve", nil)
			if partial.status != http.StatusForbidden || partial.reason() != "incident.partialRead" {
				t.Errorf("INC-1 with B unreadable: %d %s, want 403 incident.partialRead", partial.status, partial.raw)
			}
			if _, err := e.set(t, "INC-1", core.IncidentResolve, keepOnly(ra)); !errors.Is(err, core.ErrIncidentPartialRead) {
				t.Errorf("service: %v, want ErrIncidentPartialRead", err)
			}
			if n := storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM incidents WHERE status = 'resolved' OR resolved_by IS NOT NULL"); n != 0 {
				t.Errorf("%d incidents resolved, want none", n)
			}
			if n := storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM audit_events WHERE resource_kind = 'incident'"); n != 0 {
				t.Errorf("%d incident audits, want none", n)
			}
		})
	}
}

// holdGrouperState holds the grouper's state row FOR UPDATE (a visit in flight) for d, in its own
// superuser transaction on one session; done is closed when it committed.
func (e *ienv) holdGrouperState(t *testing.T, d time.Duration) (held, done chan struct{}) {
	t.Helper()
	held, done = make(chan struct{}), make(chan struct{})
	s := storetest.OpenSession(t, e.tdb.SuperURL)
	go func() {
		defer close(done)
		for _, q := range []string{"BEGIN", "SELECT 1::text FROM incident_grouper_state FOR UPDATE"} {
			if _, err := s.Rows(q); err != nil {
				t.Errorf("%s: %v", q, err)
			}
		}
		close(held)
		time.Sleep(d)
		if _, err := s.Rows("COMMIT"); err != nil {
			t.Errorf("commit: %v", err)
		}
	}()
	<-held
	return held, done
}

// TestIncidentResolveWaitsForGrouper (#695 §4.3): a resolve waits for a grouper visit holding the
// state row, then resolves, and the next visit keeps it resolved; past the 1 s lock wait it is 503
// query_timeout and writes nothing.
func TestIncidentResolveWaitsForGrouper(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newIEnv(t, c)
			ra, _ := e.rule(t, "A", "SEV2")
			rc, _ := e.rule(t, "C", "SEV2")
			e.event(t, ra, 1, "firing", "e1", "SEV2", e.at(0))
			e.event(t, rc, 1, "firing", "e7", "SEV2", e.at(1))
			e.group(t)
			start := time.Now()
			_, done := e.holdGrouperState(t, 500*time.Millisecond)
			got, err := e.set(t, "INC-1", core.IncidentResolve, nil)
			<-done
			if err != nil || got.Status != "resolved" {
				t.Fatalf("resolve behind a visit: %+v %v, want resolved", got, err)
			}
			if waited := time.Since(start); waited < 400*time.Millisecond {
				t.Errorf("the resolve took %v, want it to wait for the visit (0.5 s)", waited)
			}
			rd, _ := e.rule(t, "D", "SEV2")
			e.event(t, rd, 1, "firing", "e8", "SEV2", e.at(30))
			e.group(t)
			if row := e.incidentRow(t, 1); row[:9] != "resolved|" {
				t.Errorf("INC-1 after the next visit: %s, want resolved", row)
			}
			before := e.incidentRow(t, 2)
			_, done = e.holdGrouperState(t, 1500*time.Millisecond)
			r := post(t, e.incHandler(nil), incidentsRoute+"/INC-2/resolve", nil)
			<-done
			if r.status != http.StatusServiceUnavailable || r.reason() != "query_timeout" {
				t.Errorf("resolve behind a 1.5 s visit: %d %s, want 503 query_timeout", r.status, r.raw)
			}
			if after := e.incidentRow(t, 2); after != before {
				t.Errorf("INC-2 written: %s, want %s", after, before)
			}
		})
	}
}

// TestIncidentWritesRLS (T11-003): another organisation's principal cannot ack, unack or resolve
// the organisation's INC-1 (404), and nothing changes.
func TestIncidentWritesRLS(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newIEnv(t, c)
			ra, _ := e.rule(t, "A", "SEV2")
			e.event(t, ra, 1, "firing", "e1", "SEV2", e.at(0))
			e.group(t)
			other := uuid.New()
			storetest.Exec(t, e.tdb.SuperURL, "INSERT INTO orgs (id, slug, name) VALUES ($1, 'other', 'Other')", other)
			rc := e.rc()
			rc.Org = core.OrgID(other)
			before := e.incidentRow(t, 1)
			for _, a := range []core.IncidentAction{core.IncidentAck, core.IncidentUnack, core.IncidentResolve} {
				if _, err := e.svc.SetIncident(itestCtx(t), rc, "INC-1", a, core.AllRules, nil); !errors.Is(err, core.ErrNotFound) {
					t.Errorf("%s from another organisation: %v, want ErrNotFound", a, err)
				}
			}
			if after := e.incidentRow(t, 1); after != before {
				t.Errorf("INC-1 changed: %s, want %s", after, before)
			}
			if n := storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM audit_events WHERE resource_kind = 'incident'"); n != 0 {
				t.Errorf("%d incident audits, want none", n)
			}
		})
	}
}

// TestIncidentAckClearedOnReopenInVisit (#695 code review r1 #3): a leave, a re-entry and a leave
// folded in one visit reopened the incident: its ack is cleared although it ends resolved.
func TestIncidentAckClearedOnReopenInVisit(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newIEnv(t, c)
			ra, _ := e.rule(t, "A", "SEV2")
			rb, _ := e.rule(t, "B", "SEV2")
			e.event(t, ra, 1, "firing", "e1", "SEV2", e.at(0))
			e.event(t, rb, 1, "firing", "e1", "SEV2", e.at(1))
			e.group(t)
			if _, err := e.set(t, "INC-1", core.IncidentAck, nil); err != nil {
				t.Fatalf("ack: %v", err)
			}
			// One visit: both leave (resolved), A re-enters (reopened), A leaves (resolved).
			e.event(t, ra, 1, "normal", "e1", "SEV2", e.at(5))
			e.event(t, rb, 1, "normal", "e1", "SEV2", e.at(6))
			e.event(t, ra, 1, "firing", "e1", "SEV2", e.at(8))
			e.event(t, ra, 1, "normal", "e1", "SEV2", e.at(10))
			e.group(t)
			if row := e.incidentRow(t, 1); !strings.HasPrefix(row, "resolved|||") {
				t.Errorf("INC-1 %s, want resolved without an ack", row)
			}
		})
	}
}

// TestIncidentMergedAckRefused (#693 code review r2 #1): ack and unack of a merged incident answer
// 409 alerts.incident.merged, change no ack column and write no audit event.
func TestIncidentMergedAckRefused(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newIEnv(t, c)
			ra, _ := e.rule(t, "A", "SEV2")
			rb, _ := e.rule(t, "B", "SEV2")
			e.event(t, ra, 1, "firing", "e1", "SEV2", e.at(0))
			e.event(t, rb, 1, "firing", "e2", "SEV2", e.at(1))
			e.group(t)
			if _, err := e.set(t, "INC-2", core.IncidentAck, nil); err != nil {
				t.Fatalf("ack: %v", err)
			}
			e.origin(t, 1, "u", "e1", "e2")
			e.origin(t, 2, "u", "e1", "e2")
			stored := func() string {
				return storetest.QueryString(t, e.tdb.SuperURL, `SELECT coalesce(merged_into::text, 'null') || ' ' || coalesce(acked_at::text, 'null') || ' ' ||
					coalesce(acked_by::text, 'null') || ' ' || coalesce(unacked_at::text, 'null') FROM incidents WHERE number = 2`)
			}
			before := stored()
			if strings.HasPrefix(before, "null ") || strings.Contains(before, " null ") {
				t.Fatalf("INC-2 %s, want merged and acked", before)
			}
			for _, a := range []core.IncidentAction{core.IncidentUnack, core.IncidentAck} {
				if _, err := e.set(t, "INC-2", a, nil); !errors.Is(err, core.ErrIncidentMerged) {
					t.Errorf("%s: %v, want ErrIncidentMerged", a, err)
				}
			}
			for _, op := range []string{"unack", "ack"} {
				r := post(t, e.incHandler(nil), incidentsRoute+"/INC-2/"+op, nil)
				if r.status != http.StatusConflict || r.reason() != "alerts.incident.merged" {
					t.Errorf("POST %s: %d %s, want 409 alerts.incident.merged", op, r.status, r.raw)
				}
			}
			if after := stored(); after != before {
				t.Errorf("INC-2's ack changed: before %s, after %s", before, after)
			}
			if n := e.audits(t, "incident.unack", "INC-2"); n != 0 {
				t.Errorf("%d incident.unack audits, want none", n)
			}
			if n := e.audits(t, "incident.ack", "INC-2"); n != 1 {
				t.Errorf("%d incident.ack audits, want the one before the merge", n)
			}
		})
	}
}
