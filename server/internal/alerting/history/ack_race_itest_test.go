//go:build itest

package history_test

import (
	"context"
	"encoding/json"
	"net/http"
	"slices"
	"strconv"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/feed"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/history"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// leaderBatch is a leader tick at tick of instance lh of rule: an upsert to state with the stored
// flag bits, its transition (a state row when the state changes, else a flag row) and its outbox
// event.
func leaderBatch(rule uuid.UUID, lh [8]byte, from, to string, bits int16, tick time.Time) core.EvalBatch {
	v := 1.0
	kind := "state"
	if from == to {
		kind = "flag"
	}
	labels := []byte(`{"job":"a"}`)
	var idem [32]byte
	a, b := uuid.New(), uuid.New()
	copy(idem[:16], a[:])
	copy(idem[16:], b[:])
	return core.EvalBatch{Fencing: 1, Marks: []core.EvalMark{{Rule: rule, At: tick, Status: "ok"}},
		Upserts: []core.InstanceRow{{Rule: rule, LabelsHash: lh, Labels: labels, SeriesLabels: labels, State: to, StateSince: tick,
			LastEvalAt: &tick, LastValue: &v, FiredAt: &tick, Flags: bits, EvalState: []byte(`{}`), HistorySince: tick}},
		Transitions: []core.TransitionRow{{At: tick, ID: uuid.New(), Rule: rule, RuleVersion: 1, LabelsHash: lh, Kind: kind, From: &from, To: to,
			FromSince: tick, FlagsAfter: bits, Severity: "SEV2", Binding: uuid.New(), Labels: labels, DataStatus: "ok"}},
		Events: []core.EventRow{{Rule: rule, LabelsHash: lh, Kind: "transition", IdemKey: idem,
			Body: []byte(`{"v":1,"labels":{"job":"a"},"from":"` + from + `","to":"` + to + `","flags":[],"t":"` + tick.UTC().Format(time.RFC3339Nano) + `"}`)}},
	}
}

// lockWaiters counts the backends of the test database waiting on a lock.
func (e *henv) lockWaiters() int {
	n, _ := strconv.Atoi(e.super.String("SELECT count(*) FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database()"))
	return n
}

func (e *henv) waitLockWaiter(t *testing.T) {
	t.Helper()
	end := time.Now().Add(10 * time.Second)
	for e.lockWaiters() == 0 {
		if time.Now().After(end) {
			t.Fatal("no lock waiter within 10 s")
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// feedRow subscribes to uid on a fresh hub and returns the snapshot's row of inst.
func (e *henv) feedRow(t *testing.T, uid, inst string) map[string]any {
	t.Helper()
	h := feed.New(feed.Options{DB: e.db, Policies: e.pol, Secrets: e.sec, RuleRead: core.AllRuleIDsReadable, Logger: e.logger, Now: e.clock.Now})
	ctx, cancel := context.WithCancel(itestCtx(t))
	defer cancel()
	go func() { _ = h.Run(ctx) }()
	s, err := h.Open(e.rc())
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	defer s.Close()
	if err := s.Handle(ctx, []byte(`{"type":"alerts.subscribe","id":"s","filter":{"ruleUids":["`+uid+`"]}}`)); err != nil {
		t.Fatalf("subscribe: %v", err)
	}
	var found map[string]any
	for {
		select {
		case m := <-s.Out():
			var f struct {
				Type string           `json:"type"`
				Rows []map[string]any `json:"rows"`
				Last bool             `json:"last"`
			}
			if err := json.Unmarshal(m, &f); err != nil {
				t.Fatal(err)
			}
			if f.Type != "alerts.snapshot" {
				t.Fatalf("unexpected message %s", m)
			}
			for _, r := range f.Rows {
				if r["instance"] == inst {
					found = r
				}
			}
			if f.Last {
				return found
			}
		case <-time.After(10 * time.Second):
			t.Fatal("no complete snapshot within 10 s")
		}
	}
}

// itest:ack-during-tick (TestAckDuringTick, acceptance 2, #640 r1 #1): an ack and a leader write
// of the same firing instance serialise on its row and both persist. (a) The leader holds the row
// (setting silenced); the ack waits. (b) The ack holds it; the leader waits. Both: firing with
// bits 0 and 1, acked, both transitions and events, event ids in commit order. (c) As (b), the
// leader moving the instance to error with a tick time before acked_at: both stored, error,
// episode + 1, not acked in the reads and the feed.
func TestAckDuringTick(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			for _, sc := range []string{"a", "b", "c"} {
				t.Run(sc, func(t *testing.T) {
					e := newHEnv(t, c)
					id, uid := e.createRule(t, spec("race-"+sc))
					hash := lh(1)
					e.insertInstance(t, instanceRow{rule: id, hash: hash, labels: map[string]string{"job": "a"}, state: "firing"})
					inst := e.instanceID(t, uid, "a")
					tick := base.Add(time.Minute)
					to, bits := "firing", int16(2)
					if sc == "c" {
						to, bits, tick = "error", 0, base.Add(-time.Hour)
					}
					hold := make(chan struct{})
					var releaseOnce sync.Once
					release := func() { releaseOnce.Do(func() { close(hold) }) }
					t.Cleanup(release) // a failed wait never leaves a transaction open
					leaderDone := make(chan error, 1)
					leader := func(wait bool) {
						leaderDone <- e.db.Tx(context.Background(), e.org, func(ctx context.Context, tx *store.OrgTx) error {
							if _, _, _, err := tx.WriteEvalBatch(ctx, leaderBatch(id, hash, "firing", to, bits, tick)); err != nil {
								return err
							}
							if wait {
								<-hold
							}
							return nil
						})
					}
					ackDone := make(chan resp, 1)
					switch sc {
					case "a":
						go leader(true)
						time.Sleep(200 * time.Millisecond)
						go func() { ackDone <- post(t, e.h, ackPath(uid, inst, "ack"), nil) }()
						e.waitLockWaiter(t)
						release()
					default:
						entered := make(chan struct{})
						history.SetAfterAckWrite(e.svc, func() {
							close(entered)
							<-hold
						})
						go func() { ackDone <- post(t, e.h, ackPath(uid, inst, "ack"), nil) }()
						select {
						case <-entered:
						case r := <-ackDone:
							t.Fatalf("the ack answered %d %s before its write", r.status, r.raw)
						case <-time.After(10 * time.Second):
							t.Fatal("the ack did not reach its write within 10 s")
						}
						go leader(false)
						e.waitLockWaiter(t)
						release()
					}
					if err := <-leaderDone; err != nil {
						t.Fatalf("leader write: %v", err)
					}
					r := <-ackDone
					if r.status != http.StatusOK {
						t.Fatalf("ack: %d %s", r.status, r.raw)
					}
					row := e.super.String("SELECT state || ' ' || flags || ' ' || episode FROM alert_instances WHERE rule_id = $1", id)
					leaderFirst := sc == "a"
					ids := storetest.QueryRows(t, e.tdb.SuperURL, "SELECT id::text, (body ? 'actor')::text FROM alert_events WHERE rule_id = $1 ORDER BY id", id)
					if len(ids) != 2 || (ids[0][1] == "false") != leaderFirst {
						t.Errorf("events %v, want the %s's event first (commit order)", ids, map[bool]string{true: "leader", false: "ack"}[leaderFirst])
					}
					if n := e.super.String("SELECT count(*) FROM alert_transitions WHERE rule_id = $1", id); n != "2" {
						t.Errorf("%s transitions, want 2", n)
					}
					one := get(t, e.h, rulesRoute+"/"+uid+"/instances/"+inst)
					if sc != "c" {
						if row != "firing 3 0" || !slices.Contains(flagsOf(one.body), "acked") || !slices.Contains(flagsOf(one.body), "silenced") {
							t.Errorf("row %q, read %s; want firing 3 0, acked and silenced", row, one.raw)
						}
						return
					}
					if row != "error 1 1" {
						t.Errorf("row %q, want error 1 1 (the ack bit stored, a new episode)", row)
					}
					if one.body["state"] != "error" || slices.Contains(flagsOf(one.body), "acked") || one.body["ackedBy"] != nil {
						t.Errorf("read %s, want error and not acked", one.raw)
					}
					fr := e.feedRow(t, uid, inst)
					if fr == nil || fr["state"] != "error" || slices.Contains(flagsOf(fr), "acked") || fr["ackedBy"] != nil {
						t.Errorf("feed row %v, want error and not acked", fr)
					}
				})
			}
		})
	}
}
