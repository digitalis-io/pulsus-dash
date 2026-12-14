//go:build itest

package feed

import (
	"context"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/history"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/incidents"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/incidents/incidentstest"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// itest:incident-feed (#695 §4.2): incidents.subscribe over real Postgres (PG 15 and 16): the
// paged snapshot of the visible open incidents, deltas from the incident notices, the counter,
// rule notices, and the alert rows' incident.

// isubscribe subscribes id to the incidents.
func (c *client) isubscribe(id string) {
	c.t.Helper()
	c.send(`{"type":"incidents.subscribe","id":"` + id + `"}`)
}

// isnapshot reads incident snapshot id up to its last frame and the counters after it; it returns
// the frames, their rows and myUnacked.
func (c *client) isnapshot(id string, d time.Duration) (frames []msg, rows []map[string]any, unacked int) {
	c.t.Helper()
	got := c.until(d, "incident counters "+id, func(m msg) bool { return m.Type == "incidents.counters" && m.ID == id })
	last := false
	for _, m := range got {
		if m.Type == "incidents.snapshot" && m.ID == id {
			if last {
				c.t.Fatalf("a snapshot frame after the last: %s", m.raw)
			}
			frames = append(frames, m)
			rows = append(rows, m.Rows...)
			last = m.Last
		}
	}
	if !last {
		c.t.Fatalf("counters before the last snapshot frame: %s", summary(got))
	}
	return frames, rows, *got[len(got)-1].MyUnacked
}

// incident is an incidents row of the env's organisation with one member per (rule, series),
// written as superuser SQL: open (its members active) or resolved, acked or not.
func (e *fenv) incident(t *testing.T, number int, open, acked bool, members ...incMember) uuid.UUID {
	t.Helper()
	id := uuid.New()
	status, resolved, active := "open", "NULL", "true"
	if !open {
		status, resolved, active = "resolved", "now()", "false"
	}
	ack := "NULL"
	if acked {
		ack = "now()"
	}
	storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO incidents (org_id, id, number, title, severity, status, opened_at, last_onset_at, last_activity_at,
		resolved_at, acked_at, acked_by) VALUES ($1, $2, $3, 'I', 'SEV3', $4, now() - interval '5 min', now() - interval '5 min', now() - interval '5 min', `+
		resolved+`, `+ack+`, CASE WHEN `+ack+` IS NULL THEN NULL ELSE '00000000-0000-0000-0000-000000000001'::uuid END)`,
		uuid.UUID(e.org), id, number, status)
	for _, m := range members {
		h := lh(m.n)
		left := "NULL"
		if !open {
			left = "now()"
		}
		storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO incident_alerts (org_id, incident_id, rule_id, labels_hash, entity_key, joined_at, last_enter_at,
			active, left_at) VALUES ($1, $2, $3, $4, 'e1', now() - interval '5 min', now() - interval '5 min', `+active+`, `+left+`)`,
			uuid.UUID(e.org), id, m.rule, h[:])
	}
	return id
}

type incMember struct {
	rule uuid.UUID
	n    uint64
}

// groupNow folds the outbox with a grouper whose clock is past every event (a minute from now).
func (e *fenv) groupNow(t *testing.T) {
	t.Helper()
	g, err := incidents.New(incidents.Options{DB: e.db, Clock: func() time.Time { return time.Now().Add(time.Minute) }})
	if err != nil {
		t.Fatal(err)
	}
	w := &incidentstest.Writer{DB: e.db, F: incidentstest.Lease(t, e.tdb.SuperURL)}
	if err := g.Pass(itestCtx(t), w); err != nil {
		t.Fatalf("grouper pass: %v", err)
	}
}

// fire writes rule's instance n firing on entity e1 and its outbox event five minutes ago.
func (e *fenv) fire(t *testing.T, rule uuid.UUID, n byte, sev string) {
	t.Helper()
	e.insert(t, rule, uint64(n), "firing", "entity_id", "e1")
	incidentstest.Emit(t, e.tdb.SuperURL, e.org, incidentstest.Event{Rule: rule, Series: n, To: "firing", At: time.Now().Add(-5 * time.Minute),
		Entity: "e1", Severity: sev})
}

func ids(rows []map[string]any) []string {
	out := []string{}
	for _, r := range rows {
		s, _ := r["id"].(string)
		out = append(out, s)
	}
	return out
}

func num(r map[string]any, k string) float64 { f, _ := r[k].(float64); return f }

// TestFeedIncidentRows (AI-039, ALR-018): three rules firing on one entity become one incident row
// on the feed (alertCount 3, care 0.26), each alert row names it, and the counter is 1.
func TestFeedIncidentRows(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newFEnv(t, c)
			r := e.replica(t, nil)
			for _, title := range []string{"R1", "R2", "R3"} {
				id, _ := e.createRule(t, spec(title, "SEV3"))
				e.fire(t, id, 1, "SEV3")
			}
			cl := e.client(t, r)
			cl.isubscribe("i")
			_, rows, unacked := cl.isnapshot("i", 10*time.Second)
			if len(rows) != 0 || unacked != 0 {
				t.Fatalf("snapshot before grouping: %d rows, myUnacked %d; want none", len(rows), unacked)
			}
			cl.subscribe("a", nil, nil)
			cl.snapshot("a", 10*time.Second)
			e.groupNow(t)
			seen := map[string]string{}
			var inc map[string]any
			cl.until(15*time.Second, "the incident delta, the counter and three alert rows with INC-1", func(m msg) bool {
				switch {
				case m.Type == "incidents.delta" && m.ID == "i":
					for _, u := range m.Upsert {
						inc = u
					}
				case m.Type == "alerts.delta" && m.ID == "a":
					for _, u := range m.Upsert {
						s, _ := u["incident"].(string)
						seen[u["instance"].(string)+u["rule"].(string)] = s
					}
				case m.Type == "incidents.counters" && m.ID == "i":
					unacked = *m.MyUnacked
				}
				n := 0
				for _, s := range seen {
					if s == "INC-1" {
						n++
					}
				}
				return inc != nil && unacked == 1 && n == 3
			})
			if inc["id"] != "INC-1" || num(inc, "alertCount") != 3 || num(inc, "careScore") != 0.26 || inc["status"] != "open" {
				t.Errorf("incident row %v, want INC-1 with 3 alerts and care 0.26", inc)
			}
		})
	}
}

// TestFeedIncidentAckWithinOneSecond (T16-026, ALR-042): an ack through another replica reaches
// the socket's incident row and its counter within one second.
func TestFeedIncidentAckWithinOneSecond(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newFEnv(t, c)
			r, other := e.replica(t, nil), e.replica(t, nil)
			id, _ := e.createRule(t, spec("R1", "SEV2"))
			e.fire(t, id, 1, "SEV2")
			e.groupNow(t)
			cl := e.client(t, r)
			cl.isubscribe("i")
			_, rows, unacked := cl.isnapshot("i", 10*time.Second)
			if !slices.Equal(ids(rows), []string{"INC-1"}) || unacked != 1 {
				t.Fatalf("snapshot %v, myUnacked %d; want INC-1 and 1", ids(rows), unacked)
			}
			if _, err := other.hist.SetIncident(itestCtx(t), e.rc(), "INC-1", core.IncidentAck, core.AllRules, nil); err != nil {
				t.Fatalf("ack: %v", err)
			}
			acked := time.Now()
			var by any
			unacked = -1
			cl.until(5*time.Second, "the ack and the counter", func(m msg) bool {
				if m.Type == "incidents.delta" && m.ID == "i" && len(m.Upsert) == 1 {
					by = m.Upsert[0]["ackedBy"]
				}
				if m.Type == "incidents.counters" && m.ID == "i" {
					unacked = *m.MyUnacked
				}
				return by != nil && unacked == 0
			})
			if d := time.Since(acked); d > time.Second {
				t.Errorf("the ack reached the socket after %v, want within 1 s", d)
			}
			if by != core.LocalActor().ID.String() {
				t.Errorf("ackedBy %v, want the local actor", by)
			}
		})
	}
}

// TestFeedIncidentBuffered (#695 §4.2): an incident changed while the snapshot is between pages
// reaches the socket at its catch-up, and the client's rows then equal a fresh snapshot's.
func TestFeedIncidentBuffered(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newFEnv(t, c)
			rule, _ := e.createRule(t, spec("R1", "SEV2"))
			var inc3 uuid.UUID
			for i := 1; i <= 3; i++ {
				id := e.incident(t, i, true, false, incMember{rule, uint64(i)})
				if i == 3 {
					inc3 = id
				}
			}
			noticed := make(chan struct{}, 16)
			var held atomic.Bool
			r := e.replica(t, func(h *Hub) {
				h.hooks.dequeued = func(n core.Notice) {
					if n.Channel == core.NotifyIncidentFeed && strings.HasSuffix(n.Payload, inc3.String()) {
						noticed <- struct{}{}
					}
				}
				h.hooks.incPage = func(id string, page int) {
					if id != "i" || page != 1 || held.Swap(true) {
						return
					}
					if _, err := h.hist.SetIncident(context.Background(), e.rc(), "INC-3", core.IncidentAck, core.AllRules, nil); err != nil {
						t.Errorf("ack between pages: %v", err)
					}
					select {
					case <-noticed:
					case <-time.After(5 * time.Second):
						t.Error("the ack's notice was not taken within 5 s")
					}
				}
			})
			history.SetIncidentPage(r.h.hist, 2)
			cl := e.client(t, r)
			cl.isubscribe("i")
			_, rows, _ := cl.isnapshot("i", 10*time.Second)
			state := map[string]map[string]any{}
			for _, row := range rows {
				state[row["id"].(string)] = row
			}
			if state["INC-3"]["ackedBy"] != nil {
				t.Fatalf("INC-3 was read acked in page 1: the hook ran too early")
			}
			cl.until(5*time.Second, "INC-3's catch-up delta", func(m msg) bool {
				if m.Type != "incidents.delta" || m.ID != "i" {
					return false
				}
				for _, u := range m.Upsert {
					state[u["id"].(string)] = u
				}
				return state["INC-3"]["ackedBy"] != nil
			})
			cl.isubscribe("j")
			_, fresh, _ := cl.isnapshot("j", 10*time.Second)
			if len(fresh) != len(state) {
				t.Fatalf("fresh snapshot %v, client state %d rows", ids(fresh), len(state))
			}
			for _, f := range fresh {
				if got := state[f["id"].(string)]; !equalJSON(got, f) {
					t.Errorf("client row %v, fresh %v", got, f)
				}
			}
		})
	}
}

func equalJSON(a, b map[string]any) bool {
	if len(a) != len(b) {
		return false
	}
	for k, v := range a {
		w, ok := b[k]
		if !ok {
			return false
		}
		switch x := v.(type) {
		case []any:
			y, _ := w.([]any)
			if len(x) != len(y) {
				return false
			}
			for i := range x {
				if x[i] != y[i] {
					return false
				}
			}
		default:
			if v != w {
				return false
			}
		}
	}
	return true
}

// TestFeedIncidentSnapshotPaged (#695 r1 #3): every visible open incident is sent, in pages of
// 500 reads and frames of at most 500 rows, without a cap; hidden-only and resolved incidents are
// never sent, and the counter covers them all.
func TestFeedIncidentSnapshotPaged(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newFEnv(t, c)
			visible, _ := e.createRule(t, spec("V", "SEV2"))
			hidden, _ := e.createRule(t, spec("H", "SEV2"))
			var pages atomic.Int64
			r := e.replica(t, func(h *Hub) {
				h.o.RuleRead = func(_ context.Context, _ *core.RequestCtx, in []uuid.UUID) ([]uuid.UUID, error) {
					out := []uuid.UUID{}
					for _, id := range in {
						if id != hidden {
							out = append(out, id)
						}
					}
					return out, nil
				}
				h.hooks.incPage = func(id string, page int) { pages.Store(int64(page)) }
			})
			org := uuid.UUID(e.org)
			// 1 200 open (900 visible, 50 of them acked; 300 hidden-only) and 100 resolved.
			storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO incidents (org_id, id, number, title, severity, status, opened_at, last_onset_at,
				last_activity_at, resolved_at, acked_at, acked_by)
				SELECT $1, gen_random_uuid(), n, 'I', 'SEV2', CASE WHEN n > 1200 THEN 'resolved' ELSE 'open' END, now(), now(), now(),
				  CASE WHEN n > 1200 THEN now() END, CASE WHEN n <= 50 THEN now() END,
				  CASE WHEN n <= 50 THEN '00000000-0000-0000-0000-000000000001'::uuid END
				FROM generate_series(1, 1300) AS n`, org)
			storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO incident_alerts (org_id, incident_id, rule_id, labels_hash, entity_key, joined_at, last_enter_at,
				active, left_at)
				SELECT i.org_id, i.id, CASE WHEN i.number BETWEEN 901 AND 1200 THEN $2::uuid ELSE $3::uuid END, int8send(i.number), 'e1', now(), now(),
				  i.status = 'open', CASE WHEN i.status = 'resolved' THEN now() END FROM incidents i WHERE i.org_id = $1`, org, hidden, visible)
			cl := e.client(t, r)
			cl.isubscribe("i")
			frames, rows, unacked := cl.isnapshot("i", 60*time.Second)
			if len(rows) != 900 || unacked != 850 {
				t.Errorf("%d rows, myUnacked %d; want 900 and 850", len(rows), unacked)
			}
			for _, f := range frames {
				if len(f.Rows) > 500 {
					t.Errorf("a frame of %d rows", len(f.Rows))
				}
			}
			for _, row := range rows {
				n, _ := core.ParseIncidentID(row["id"].(string))
				if n > 900 || row["status"] != "open" {
					t.Errorf("row %v: hidden or resolved", row["id"])
				}
			}
			if p := pages.Load(); p != 3 {
				t.Errorf("%d read pages, want 3", p)
			}
		})
	}
}

// TestFeedIncidentRuleAccess (#695 r1 #4): a rule notice re-reads every open incident of the rule:
// a rule that became readable adds its incidents (and its members to the incidents already sent);
// one that became unreadable removes the incidents it alone made visible. Nothing is written.
func TestFeedIncidentRuleAccess(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newFEnv(t, c)
			r1, _ := e.createRule(t, spec("R1", "SEV2"))
			r2, _ := e.createRule(t, spec("R2", "SEV2"))
			var readable atomic.Bool
			r := e.replica(t, func(h *Hub) {
				h.o.RuleRead = func(_ context.Context, _ *core.RequestCtx, in []uuid.UUID) ([]uuid.UUID, error) {
					out := []uuid.UUID{}
					for _, id := range in {
						if id != r1 || readable.Load() {
							out = append(out, id)
						}
					}
					return out, nil
				}
			})
			e.incident(t, 1, true, false, incMember{r1, 1})
			e.incident(t, 2, true, false, incMember{r1, 2}, incMember{r2, 1})
			before := storetest.QueryString(t, e.tdb.SuperURL, "SELECT string_agg(i::text, ';' ORDER BY number) FROM incidents i")
			cl := e.client(t, r)
			cl.isubscribe("i")
			_, rows, unacked := cl.isnapshot("i", 10*time.Second)
			if !slices.Equal(ids(rows), []string{"INC-2"}) || num(rows[0], "alertCount") != 1 || unacked != 1 {
				t.Fatalf("snapshot %v, myUnacked %d; want INC-2 of one alert and 1", rows, unacked)
			}
			notice := func() {
				storetest.Exec(t, e.tdb.SuperURL, "SELECT pg_notify('dash_alerting_rules', $1)", e.org.String()+":"+r1.String())
			}
			readable.Store(true)
			notice()
			got := map[string]map[string]any{}
			cl.until(10*time.Second, "INC-1 and INC-2 upserted and the counter at 2", func(m msg) bool {
				if m.Type == "incidents.delta" && m.ID == "i" {
					for _, u := range m.Upsert {
						got[u["id"].(string)] = u
					}
				}
				if m.Type == "incidents.counters" && m.ID == "i" {
					unacked = *m.MyUnacked
				}
				return got["INC-1"] != nil && got["INC-2"] != nil && num(got["INC-2"], "alertCount") == 2 && unacked == 2
			})
			readable.Store(false)
			notice()
			var removed []string
			got = map[string]map[string]any{}
			cl.until(10*time.Second, "INC-1 removed, INC-2 at one alert, the counter at 1", func(m msg) bool {
				if m.Type == "incidents.delta" && m.ID == "i" {
					removed = append(removed, m.IncRemove...)
					for _, u := range m.Upsert {
						got[u["id"].(string)] = u
					}
				}
				if m.Type == "incidents.counters" && m.ID == "i" {
					unacked = *m.MyUnacked
				}
				return slices.Equal(removed, []string{"INC-1"}) && got["INC-2"] != nil && num(got["INC-2"], "alertCount") == 1 && unacked == 1
			})
			if after := storetest.QueryString(t, e.tdb.SuperURL, "SELECT string_agg(i::text, ';' ORDER BY number) FROM incidents i"); after != before {
				t.Errorf("incidents written:\nbefore %s\nafter  %s", before, after)
			}
		})
	}
}

// TestFeedIncidentHiddenChange (#695 r1 #1): a hidden member's change builds the same row and
// sends nothing.
func TestFeedIncidentHiddenChange(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newFEnv(t, c)
			ra, _ := e.createRule(t, spec("A", "SEV2"))
			rb, _ := e.createRule(t, spec("B", "SEV1"))
			r := e.replica(t, func(h *Hub) {
				h.o.RuleRead = func(_ context.Context, _ *core.RequestCtx, in []uuid.UUID) ([]uuid.UUID, error) {
					out := []uuid.UUID{}
					for _, id := range in {
						if id == ra {
							out = append(out, id)
						}
					}
					return out, nil
				}
			})
			inc := e.incident(t, 1, true, false, incMember{ra, 1}, incMember{rb, 1})
			cl := e.client(t, r)
			cl.isubscribe("i")
			_, rows, _ := cl.isnapshot("i", 10*time.Second)
			if !slices.Equal(ids(rows), []string{"INC-1"}) {
				t.Fatalf("snapshot %v, want INC-1", ids(rows))
			}
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE incident_alerts SET active = false, left_at = now() WHERE incident_id = $1 AND rule_id = $2", inc, rb)
			for _, m := range cl.quiet(2 * time.Second) {
				if strings.HasPrefix(m.Type, "incidents.") {
					t.Errorf("a frame after the hidden member left: %s", m.raw)
				}
			}
		})
	}
}

// TestFeedIncidentHiddenActiveChange (#695 code review r1 #1): an incident resolved for the caller
// (its readable member left) while a hidden member is still active is never sent, however often
// the hidden member changes: its timing does not leak.
func TestFeedIncidentHiddenActiveChange(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newFEnv(t, c)
			ra, _ := e.createRule(t, spec("A", "SEV2"))
			rb, _ := e.createRule(t, spec("B", "SEV1"))
			r := e.replica(t, func(h *Hub) {
				h.o.RuleRead = func(_ context.Context, _ *core.RequestCtx, in []uuid.UUID) ([]uuid.UUID, error) {
					out := []uuid.UUID{}
					for _, id := range in {
						if id == ra {
							out = append(out, id)
						}
					}
					return out, nil
				}
			})
			inc := e.incident(t, 1, true, false, incMember{ra, 1}, incMember{rb, 1})
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE incident_alerts SET active = false, left_at = now() WHERE incident_id = $1 AND rule_id = $2", inc, ra)
			cl := e.client(t, r)
			cl.isubscribe("i")
			_, rows, _ := cl.isnapshot("i", 10*time.Second)
			if len(rows) != 0 {
				t.Fatalf("snapshot %v, want none (INC-1 is resolved for the caller)", ids(rows))
			}
			for i := range 3 {
				storetest.Exec(t, e.tdb.SuperURL, "UPDATE incident_alerts SET last_enter_at = now() + $3 * interval '1 second' WHERE incident_id = $1 AND rule_id = $2",
					inc, rb, i+1)
			}
			for _, m := range cl.quiet(2 * time.Second) {
				if strings.HasPrefix(m.Type, "incidents.") {
					t.Errorf("a frame after the hidden member's changes: %s", m.raw)
				}
			}
		})
	}
}

// TestFeedIncidentMerged (#693 §4.5): two held incidents; the second merges into the first through
// the grouper: the merged one is removed, the survivor's row takes the moved member, and the
// counter drops to one.
func TestFeedIncidentMerged(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newFEnv(t, c)
			r := e.replica(t, nil)
			r1, _ := e.createRule(t, spec("R1", "SEV2"))
			r2, _ := e.createRule(t, spec("R2", "SEV2"))
			i1 := e.incident(t, 1, true, false, incMember{rule: r1, n: 1})
			i2 := e.incident(t, 2, true, false, incMember{rule: r2, n: 1})
			cl := e.client(t, r)
			cl.isubscribe("i")
			_, rows, unacked := cl.isnapshot("i", 10*time.Second)
			if !slices.Equal(ids(rows), []string{"INC-2", "INC-1"}) || unacked != 2 {
				t.Fatalf("snapshot %v, myUnacked %d; want INC-2, INC-1 and 2", ids(rows), unacked)
			}
			now := time.Now()
			incidentstest.WriteOrigin(t, e.tdb.SuperURL, e.org, i1, "u", "e1", []string{"e1"}, now.Add(-4*time.Minute))
			incidentstest.WriteOrigin(t, e.tdb.SuperURL, e.org, i2, "u", "e1", []string{"e1"}, now.Add(-3*time.Minute))
			e.groupNow(t)
			if got := storetest.QueryString(t, e.tdb.SuperURL, "SELECT coalesce(merged_into::text, 'null') FROM incidents WHERE id = $1", i2); got != i1.String() {
				t.Fatalf("INC-2 merged into %s, want INC-1", got)
			}
			var removed []string
			var up map[string]any
			unacked = -1
			cl.until(10*time.Second, "INC-2 removed, INC-1 with two alerts, the counter at 1", func(m msg) bool {
				switch {
				case m.Type == "incidents.delta" && m.ID == "i":
					removed = append(removed, m.IncRemove...)
					for _, u := range m.Upsert {
						if u["id"] == "INC-1" {
							up = u
						}
						if u["id"] == "INC-2" {
							t.Errorf("INC-2 sent as a row: %v", u)
						}
					}
				case m.Type == "incidents.counters" && m.ID == "i":
					unacked = *m.MyUnacked
				}
				return slices.Contains(removed, "INC-2") && up != nil && num(up, "alertCount") == 2 && unacked == 1
			})
		})
	}
}
