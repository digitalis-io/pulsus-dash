//go:build itest

package eval_test

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The heartbeat's evaluator itests (#645 §4.1, T16-006): the event a tick commits is fenced and
// idempotent, and only the organisations with a live heartbeat contact point tick.

// hbPoint seeds org's heartbeat contact point (superuser SQL, no secrets: it is never sent).
func (e *ienv) hbPoint(t *testing.T, org core.OrgID, uid string) uuid.UUID {
	t.Helper()
	id := uuid.New()
	storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO contact_points (org_id, id, uid, name, integrations, delivery, is_heartbeat, version, created_at, updated_at)
		VALUES ($1, $2, $3, $3, '[{"uid":"hook","kind":"webhook","disabled":false,"settings":{"url":{"ref":"00000000-0000-0000-0000-000000000000"}}}]',
		'{"retries":2,"timeoutSeconds":5,"sendResolved":true}', true, 1, now(), now())`, uuid.UUID(org), id, uid)
	return id
}

// takeLease takes the alerting lease for a new holder (superuser SQL) and returns its fence.
func (e *ienv) takeLease(t *testing.T) core.Fence {
	t.Helper()
	holder := uuid.New()
	tok := e.q(`UPDATE job_leases SET holder = $1, fencing = fencing + 1, acquired_at = now(), renewed_at = now(),
		expires_at = now() + interval '1 hour' WHERE job_key = $2 RETURNING fencing::text`, holder, core.JobAlertingLeader)
	var n int64
	if err := json.Unmarshal([]byte(tok), &n); err != nil {
		t.Fatalf("lease: %q", tok)
	}
	return core.Fence{JobKey: core.JobAlertingLeader, Holder: holder, Token: n}
}

// TestHeartbeatFencedEvent (T16-006): a heartbeat event is written only under the current token
// (a stale one is ErrFenced and writes nothing), once per tick (a replay inserts nothing), and the
// evaluator's commit stamps it visible.
func TestHeartbeatFencedEvent(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newIEnv(t, c)
			e.hbPoint(t, e.org, "hb")
			old := e.takeLease(t)
			cur := e.takeLease(t)
			tick := base.Truncate(30 * time.Second)
			insert := func(f core.Fence, at time.Time) (int64, bool, error) {
				var id int64
				var ok bool
				err := e.app.FencedTx(itestCtx(t), e.org, f, func(ctx context.Context, tx *store.OrgTx) error {
					var err error
					id, ok, err = tx.InsertHeartbeatEvent(ctx, core.HeartbeatEvent{Tick: at, Fencing: f.Token})
					return err
				})
				return id, ok, err
			}
			if _, _, err := insert(old, tick); !errors.Is(err, core.ErrFenced) {
				t.Fatalf("stale token: %v, want core.ErrFenced", err)
			}
			if n := e.n(t, "SELECT count(*) FROM alert_events WHERE kind = 'heartbeat'"); n != 0 {
				t.Fatalf("%d heartbeat events after the stale write, want 0", n)
			}
			id, ok, err := insert(cur, tick)
			if err != nil || !ok || id == 0 {
				t.Fatalf("first insert: id %d ok %v err %v", id, ok, err)
			}
			if _, ok, err := insert(cur, tick); err != nil || ok {
				t.Fatalf("replay: ok %v err %v, want nothing inserted", ok, err)
			}
			if n := e.n(t, "SELECT count(*) FROM alert_events WHERE kind = 'heartbeat'"); n != 1 {
				t.Fatalf("%d heartbeat events after the replay, want 1", n)
			}
			row := e.q(`SELECT json_build_array(rule_id IS NULL, labels_hash IS NULL, fencing, body, octet_length(idem_key))::text
				FROM alert_events WHERE kind = 'heartbeat'`)
			var got []any
			if err := json.Unmarshal([]byte(row), &got); err != nil {
				t.Fatal(err)
			}
			body, _ := got[3].(map[string]any)
			if got[0] != true || got[1] != true || got[2] != float64(cur.Token) || body["v"] != float64(1) ||
				body["t"] != tick.UTC().Format(time.RFC3339Nano) || got[4] != float64(32) {
				t.Errorf("event row %s", row)
			}
			key := core.HeartbeatEventKey(e.org, tick)
			if n := e.n(t, "SELECT count(*) FROM alert_events WHERE kind = 'heartbeat' AND idem_key = $1", key[:]); n != 1 {
				t.Errorf("the event's idem_key is not HeartbeatEventKey")
			}

			// Through the evaluator: its commit stamps the event visible, under the node's token.
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE job_leases SET expires_at = '-infinity' WHERE job_key = $1", core.JobAlertingLeader)
			e.clock.Real()
			n := e.start(t, nodeOpts{})
			waitFor(t, 20*time.Second, "an evaluator heartbeat", func() bool {
				return e.n(t, "SELECT count(*) FROM alert_events WHERE kind = 'heartbeat' AND fencing > $1", cur.Token) > 0
			})
			if v := e.q("SELECT bool_and(visible_at IS NOT NULL)::text FROM alert_events WHERE kind = 'heartbeat' AND fencing > $1", cur.Token); v != "true" {
				t.Errorf("the evaluator's heartbeat events are not all stamped visible")
			}
			n.stop()
		})
	}
}

// TestHeartbeatOrgDiscovery (tenancy): heartbeat_org_ids lists only the organisations with a live
// heartbeat point (B; not A with rules only, not C whose point is deleted) and returns ids only;
// organisation A's transaction cannot see B's points; B ticks within 30 s of its point's save.
func TestHeartbeatOrgDiscovery(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newIEnv(t, c)
			orgB, orgC := uuid.New(), uuid.New()
			storetest.Exec(t, e.tdb.SuperURL, "INSERT INTO orgs (id, slug, name) VALUES ($1, 'org-b', 'B'), ($2, 'org-c', 'C')", orgB, orgC)
			ruleSpec := defaultSpec()
			e.createRule(t, ruleSpec) // organisation A (the bootstrap one): rules only
			e.hbPoint(t, core.OrgID(orgC), "hb-c")
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE contact_points SET deleted_at = now() WHERE uid = 'hb-c'")
			ids, err := e.app.HeartbeatOrgIDs(itestCtx(t))
			if err != nil {
				t.Fatal(err)
			}
			if len(ids) != 0 {
				t.Fatalf("heartbeat organisations %v before B's point, want none", ids)
			}
			e.clock.Real()
			n := e.start(t, nodeOpts{refresh: time.Hour})
			waitFor(t, 20*time.Second, "leading", n.leading)
			saved := time.Now()
			e.hbPoint(t, core.OrgID(orgB), "hb-b")
			storetest.Exec(t, e.tdb.SuperURL, "SELECT pg_notify('dash_alerting_rules', '')")
			ids, err = e.app.HeartbeatOrgIDs(itestCtx(t))
			if err != nil {
				t.Fatal(err)
			}
			if !slices.Equal(ids, []core.OrgID{core.OrgID(orgB)}) {
				t.Errorf("heartbeat organisations %v, want [B]", ids)
			}
			var seen int64
			err = e.app.Tx(itestCtx(t), e.org, func(ctx context.Context, tx *store.OrgTx) error {
				var err error
				seen, err = tx.QueryIntForTest(ctx, "SELECT count(*) FROM contact_points WHERE uid = 'hb-b'")
				return err
			})
			if err != nil || seen != 0 {
				t.Errorf("organisation A sees %d of B's points (err %v), want 0", seen, err)
			}
			waitFor(t, 35*time.Second, "B's first heartbeat", func() bool {
				return e.n(t, "SELECT count(*) FROM alert_events WHERE kind = 'heartbeat' AND org_id = $1", orgB) > 0
			})
			if d := time.Since(saved); d > 32*time.Second {
				t.Errorf("B's first heartbeat %v after its point's save, want ≤ 30 s (+ commit)", d)
			}
			if k := e.n(t, "SELECT count(*) FROM alert_events WHERE kind = 'heartbeat' AND org_id <> $1", orgB); k != 0 {
				t.Errorf("%d heartbeat events of other organisations", k)
			}
			n.stop()
		})
	}
}
