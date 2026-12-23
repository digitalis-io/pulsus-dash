//go:build itest

package history_test

import (
	"context"
	"encoding/hex"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/leader"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The refusals and the carry's ack snapshot (#666 §4.1, §4.2 step 3, step 6), over hourly rules
// driven by the evaluator; "hour k" is a rule's k-th tick from its first.

// hourly is an env with hourly rules created four days before their first tick k0 (aligned to
// their grid), the coverage seeded up to it and the evaluator over a script.
type hourly struct {
	e   *henv
	k0  time.Time
	sc  *script
	ids []uuid.UUID
	uid []string
	n   *evalNode
}

func newHourly(t *testing.T, c storetest.Cluster, start time.Time, titles ...string) *hourly {
	t.Helper()
	h := &hourly{e: newHEnv(t, c), sc: &script{}}
	h.k0 = start.UTC().Truncate(time.Hour)
	h.e.clock.Set(h.k0.Add(-time.Hour))
	for _, title := range titles {
		id, uid := h.e.createRule(t, ruleSpec(title, "1h", "SEV2", "", nil))
		h.e.setCreated(t, id, h.k0.Add(-4*24*time.Hour))
		h.ids, h.uid = append(h.ids, id), append(h.uid, uid)
	}
	h.e.seedCoverage(t, h.k0.Add(-4*24*time.Hour), h.k0, h.ids...)
	return h
}

// hour is the end of hour k: every rule's k-th tick is at or before it.
func (h *hourly) hour(k int) time.Time {
	return h.k0.Add(time.Duration(k+1)*time.Hour - time.Millisecond)
}

// tick is rule i's tick of hour k.
func (h *hourly) tick(i, k int) time.Time { return tickOf(h.ids[i], time.Hour, h.hour(k)) }

func (h *hourly) start(t *testing.T, wrap ...func(leader.FencedDB) leader.FencedDB) {
	t.Helper()
	h.n = h.e.startEval(t, h.sc.source(), wrap...)
}

// step evaluates hours from..to of the given rules (all when none).
func (h *hourly) step(t *testing.T, from, to int, ids ...uuid.UUID) {
	t.Helper()
	if len(ids) == 0 {
		ids = h.ids
	}
	for k := from; k <= to; k++ {
		h.e.stepAt(t, h.hour(k), time.Hour, ids...)
	}
}

// k is the hour of a tick time t (from k0).
func (h *hourly) k(t time.Time) int { return int(t.Sub(h.k0) / time.Hour) }

func constant(hosts map[string]float64) func(time.Time) (map[string]float64, bool) {
	return func(time.Time) (map[string]float64, bool) { return hosts, false }
}

// TestStateAtIncomplete (r2 #1, §4.2 steps 3 and 6): every case the stored history cannot prove is
// refused with its reason, and answered once it can.
func TestStateAtIncomplete(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			base := dayD().Add(-10 * 24 * time.Hour)
			t.Run("a before coverage", func(t *testing.T) {
				e := newHEnv(t, c)
				now := dayD().Add(12 * time.Hour)
				e.clock.Set(now)
				id, _ := e.createRule(t, ruleSpec("a", "1h", "SEV2", "", nil))
				e.setCreated(t, id, now.Add(-10*24*time.Hour))
				e.seedCoverage(t, now.Add(-40*time.Hour), now, id)
				if r := e.stateAt(t, now); r.incomplete() != core.StateAtBeforeCoverage {
					t.Errorf("at now: %d %s, want 422 beforeCoverage", r.status, r.raw)
				}
			})
			t.Run("b evaluator gap", func(t *testing.T) {
				h := newHourly(t, c, base, "b")
				h.sc.set(h.ids[0], func(at time.Time) (map[string]float64, bool) {
					return map[string]float64{"x": b2f(h.k(at) < 30), "z": 1}, false
				})
				h.start(t)
				h.step(t, 0, 5)
				// The leader stops for 30 h: no tick, no replay hour, no stats; X resolves at the
				// restart's tick (hour 35).
				h.step(t, 35, 35+50)
				g0, g1 := h.tick(0, 5), h.tick(0, 35)
				for _, at := range []time.Time{g0.Add(25 * time.Hour), g1.Add(20 * time.Hour)} {
					if r := h.e.stateAt(t, at); r.incomplete() != core.StateAtEvaluatorGap {
						t.Errorf("at %v (stop %v–%v): %d %s, want 422 evaluatorGap", at, g0, g1, r.status, r.raw)
					}
				}
				for _, at := range []time.Time{g1.Add(30 * time.Hour), g1.Add(49 * time.Hour)} {
					rows := h.e.stateAt(t, at).rows(t)
					if len(rows) != 1 || hostRow(rows, h.uid[0], "z") == nil || !msOf(rows[0]["since"]).Equal(h.tick(0, 0)) {
						t.Errorf("at %v: %v, want Z alone, firing since hour 0", at, rows)
					}
				}
			})
			t.Run("c rule deleted and restored", func(t *testing.T) {
				h := newHourly(t, c, base, "deleted", "live")
				h.sc.set(h.ids[0], constant(map[string]float64{"r": 1}))
				h.sc.set(h.ids[1], constant(map[string]float64{"s": 1}))
				h.start(t)
				h.step(t, 0, 3)
				storetest.Exec(t, h.e.tdb.SuperURL, "UPDATE alert_rules SET deleted_at = $2 WHERE id = $1", h.ids[0], h.hour(3))
				time.Sleep(2500 * time.Millisecond)
				h.step(t, 4, 33, h.ids[1])
				// The restore (#682): live again under a new evaluation epoch.
				storetest.Exec(t, h.e.tdb.SuperURL, "UPDATE alert_rules SET deleted_at = NULL, eval_epoch = eval_epoch + 1 WHERE id = $1", h.ids[0])
				time.Sleep(2500 * time.Millisecond)
				h.step(t, 34, 40)
				at := h.hour(40)
				if r := h.e.stateAt(t, at, h.uid[0]); r.incomplete() != core.StateAtRuleGap {
					t.Errorf("rule=deleted: %d %s, want 422 ruleGap", r.status, r.raw)
				}
				if rows := h.e.stateAt(t, at, h.uid[1]).rows(t); len(rows) != 1 {
					t.Errorf("rule=live: %v, want its row", rows)
				}
			})
			t.Run("d previous release leading 25 h", func(t *testing.T) {
				h := newHourly(t, c, base, "d")
				h.sc.set(h.ids[0], constant(map[string]float64{"x": 1}))
				h.start(t)
				h.step(t, 0, 32)
				// The previous release led hours 3 to 27: it writes stats, never replay hours.
				storetest.Exec(t, h.e.tdb.SuperURL, "DELETE FROM alert_replay_hours WHERE hour >= $1 AND hour < $2", h.k0.Add(3*time.Hour), h.k0.Add(28*time.Hour))
				if r := h.e.stateAt(t, h.hour(32)); r.incomplete() != core.StateAtEvaluatorGap {
					t.Errorf("%d %s, want 422 evaluatorGap", r.status, r.raw)
				}
			})
			t.Run("e previous release flag row", func(t *testing.T) {
				h := newHourly(t, c, base, "e", "other")
				h.sc.set(h.ids[0], constant(map[string]float64{"x": 1}))
				h.sc.set(h.ids[1], constant(map[string]float64{"y": 1}))
				h.start(t)
				h.step(t, 0, 3)
				h.n.stop()
				// The previous release's flag row (no state_since) opens X's interval.
				lhx := lhOf(t, h, h.ids[0], "x")
				at := h.tick(0, 3).Add(10 * time.Minute)
				h.e.insertEvalRow(t, evalRow{rule: h.ids[0], hash: lhx, at: at, kind: "flag", from: "firing", to: "firing",
					labels: map[string]string{"host": "x"}})
				h.e.clock.Set(at.Add(2 * time.Minute))
				if r := h.e.stateAt(t, at.Add(time.Minute)); r.incomplete() != core.StateAtOlderRelease {
					t.Errorf("%d %s, want 422 olderRelease", r.status, r.raw)
				}
				if rows := h.e.stateAt(t, at.Add(time.Minute), h.uid[1]).rows(t); len(rows) != 1 {
					t.Errorf("rule=other: %v, want its row", rows)
				}
			})
			t.Run("f two-hour rollback", func(t *testing.T) {
				h := newHourly(t, c, base, "rolled", "other")
				h.sc.set(h.ids[0], func(at time.Time) (map[string]float64, bool) {
					k := h.k(at)
					return map[string]float64{"x": b2f(k >= 4), "y": b2f(k < 5)}, false
				})
				h.sc.set(h.ids[1], constant(map[string]float64{"o": 1}))
				h.start(t)
				h.step(t, 0, 3)
				before := storetest.QueryRows(t, h.e.tdb.SuperURL, `SELECT encode(labels_hash, 'hex'), coalesce(history_version::text, ''), coalesce(carry_since::text, '')
					FROM alert_instances WHERE rule_id = $1`, h.ids[0])
				h.step(t, 4, 5)
				h.n.stop()
				// Hours 4 and 5 were the previous release's: its rows have no timers, it writes no
				// carry and no replay hour, and leaves history_version and carry_since as they were.
				from, to := h.k0.Add(4*time.Hour), h.k0.Add(6*time.Hour)
				storetest.Exec(t, h.e.tdb.SuperURL, `UPDATE alert_transitions SET state_since = NULL, fired_at = NULL, resolved_at = NULL
					WHERE at >= $1 AND at < $2 AND actor_kind IS NULL`, from, to)
				storetest.Exec(t, h.e.tdb.SuperURL, "DELETE FROM alert_transition_carries WHERE at >= $1 AND at < $2", from, to)
				storetest.Exec(t, h.e.tdb.SuperURL, "DELETE FROM alert_replay_hours WHERE hour >= $1 AND hour < $2", from, to)
				for _, r := range before {
					storetest.Exec(t, h.e.tdb.SuperURL, `UPDATE alert_instances SET history_version = nullif($3, '')::bigint, carry_since = nullif($4, '')::timestamptz
						WHERE rule_id = $1 AND labels_hash = decode($2, 'hex')`, h.ids[0], r[0], r[1], r[2])
				}
				if n := storetest.QueryInt(t, h.e.tdb.SuperURL, "SELECT count(*) FROM alert_transitions WHERE rule_id = $1 AND at >= $2 AND at < $3 AND state_since IS NULL",
					h.ids[0], from, to); n < 2 {
					t.Fatalf("%d previous-release rows, want X's fire and Y's resolve", n)
				}
				// This release leads again: it restores the instances from their rows.
				h.e.clock.Set(h.hour(5).Add(time.Millisecond))
				h.start(t)
				h.step(t, 6, 8)
				for _, at := range []time.Time{h.tick(0, 4).Add(30 * time.Minute), h.tick(0, 5).Add(30 * time.Minute)} {
					if r := h.e.stateAt(t, at); r.incomplete() != core.StateAtOlderRelease {
						t.Errorf("at hour %d: %d %s, want 422 olderRelease", h.k(at), r.status, r.raw)
					}
					if rows := h.e.stateAt(t, at, h.uid[1]).rows(t); len(rows) != 1 {
						t.Errorf("rule=other at hour %d: %v, want its row", h.k(at), rows)
					}
				}
				rows := h.e.stateAt(t, h.tick(0, 6).Add(30*time.Minute), h.uid[0]).rows(t)
				x := hostRow(rows, h.uid[0], "x")
				if len(rows) != 1 || x == nil || x["state"] != "firing" || !msOf(x["since"]).Equal(h.tick(0, 4)) || !msOf(x["firedAt"]).Equal(h.tick(0, 4)) {
					t.Errorf("at hour 6: %v, want X alone, firing since hour 4 (the restored instance's rule carry)", rows)
				}
			})
		})
	}
}

func b2f(b bool) float64 {
	if b {
		return 1
	}
	return 0
}

// lhOf is the labels_hash of rule's instance whose host label is host.
func lhOf(t *testing.T, h *hourly, rule uuid.UUID, host string) [8]byte {
	t.Helper()
	var out [8]byte
	b, err := hex.DecodeString(h.e.super.String("SELECT encode(labels_hash, 'hex') FROM alert_instances WHERE rule_id = $1 AND labels->>'host' = $2", rule, host))
	if err != nil || len(b) != len(out) {
		t.Fatalf("no instance %s", host)
	}
	copy(out[:], b)
	return out
}

// holdCommit wraps a FencedDB: while armed, the next tick transaction signals held after its work
// (its instance rows locked, before COMMIT) and waits for release.
type holdCommit struct {
	inner   leader.FencedDB
	mu      sync.Mutex
	armed   bool
	held    chan struct{}
	release chan struct{}
}

func (h *holdCommit) FencedTx(ctx context.Context, org core.OrgID, f core.Fence, fn func(context.Context, *store.OrgTx) error) error {
	return h.inner.FencedTx(ctx, org, f, func(ctx context.Context, tx *store.OrgTx) error {
		if err := fn(ctx, tx); err != nil {
			return err
		}
		h.mu.Lock()
		armed := h.armed
		h.armed = false
		h.mu.Unlock()
		if armed {
			close(h.held)
			<-h.release
		}
		return nil
	})
}

// TestCarryAckSnapshot (r1 #2, r2 #3): a carry copies the episode's effective ack, so an ack older
// than the window still shows. Firing from hour 0, acked at hour 1, carries at 24 h and 48 h: at
// 50 h it is acked by the hour-1 actor at hour 1 (the human row is before the window); unacked at
// 52 h, at 53 h it is not. An ack that waits on a tick's lock is written after the tick's carry,
// whose snapshot is not acked, and its human row wins.
func TestCarryAckSnapshot(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			h := newHourly(t, c, time.Now().UTC().Add(-60*time.Hour), "snap")
			h.sc.set(h.ids[0], constant(map[string]float64{"x": 1}))
			hold := &holdCommit{}
			h.start(t, func(f leader.FencedDB) leader.FencedDB { hold.inner = f; return hold })
			uid := h.uid[0]
			h.step(t, 0, 1)
			acked := h.tick(0, 1).Add(30 * time.Minute)
			h.e.ackAt(t, uid, "x", true, acked)
			h.step(t, 2, 50)
			carries := storetest.QueryRows(t, h.e.tdb.SuperURL, `SELECT reason, coalesce(acked_by::text, ''), (acked_at = $2)::text, (at = $3 OR at = $4)::text
				FROM alert_transition_carries WHERE rule_id = $1 ORDER BY at`, h.ids[0], acked, h.tick(0, 24), h.tick(0, 48))
			if len(carries) != 2 || carries[0][1] != core.LocalPrincipalID.String() || carries[0][2] != "true" || carries[0][3] != "true" ||
				carries[1][1] != core.LocalPrincipalID.String() || carries[1][3] != "true" {
				t.Fatalf("carries %v, want interval carries at 24 h and 48 h with the hour-1 ack", carries)
			}
			x := func(at time.Time) map[string]any {
				t.Helper()
				// The read may be past the clock's hour end (a late tick offset); no tick is due
				// before the next hour's.
				if h.e.clock.Now().Before(at) {
					h.e.clock.Set(at)
				}
				r := hostRow(h.e.stateAt(t, at).rows(t), uid, "x")
				if r == nil {
					t.Fatalf("no X at %v", at)
				}
				return r
			}
			if r := x(h.tick(0, 50).Add(30 * time.Minute)); !slices.Contains(flagsOf(r), "acked") || r["ackedBy"] != core.LocalPrincipalID.String() ||
				!msOf(r["ackedAt"]).Equal(acked) {
				t.Errorf("at 50 h: %v, want acked at hour 1 by the local principal (from the 48 h carry)", r)
			}
			h.step(t, 51, 52)
			h.e.ackAt(t, uid, "x", false, h.tick(0, 52).Add(30*time.Minute))
			h.step(t, 53, 53)
			if r := x(h.tick(0, 53).Add(30 * time.Minute)); slices.Contains(flagsOf(r), "acked") || r["ackedAt"] != nil {
				t.Errorf("at 53 h: %v, want not acked", r)
			}
			// The waiting ack: a rule edit makes hour 54's tick write a rule carry; the tick holds its
			// locks while an ack of X waits on them.
			inst := h.e.hostInstance(t, uid, "x")
			h.e.editRule(t, h.ids[0], uid, ruleSpec("snap", "1h", "SEV1", "", nil), h.tick(0, 53).Add(40*time.Minute))
			hold.mu.Lock()
			hold.armed, hold.held, hold.release = true, make(chan struct{}), make(chan struct{})
			hold.mu.Unlock()
			h.e.clock.Set(h.hour(54))
			select {
			case <-hold.held:
			case <-time.After(30 * time.Second):
				t.Fatal("hour 54's tick did not reach its commit")
			}
			ackErr := make(chan error, 1)
			go func() {
				_, err := h.e.svc.SetAck(context.Background(), h.e.rc(), uid, inst, true, nil)
				ackErr <- err
			}()
			h.e.waitLockWaiter(t)
			close(hold.release)
			if err := <-ackErr; err != nil {
				t.Fatalf("the waiting ack: %v", err)
			}
			h.step(t, 54, 54)
			if got := storetest.QueryString(t, h.e.tdb.SuperURL, "SELECT reason || ' ' || (acked_by IS NULL)::text FROM alert_transition_carries WHERE rule_id = $1 AND at = $2",
				h.ids[0], h.tick(0, 54)); got != "rule true" {
				t.Fatalf("hour 54's carry %q, want a rule carry without the ack (written before it)", got)
			}
			now := time.Now().UTC().Add(time.Minute)
			h.e.clock.Set(now)
			if r := x(now); !slices.Contains(flagsOf(r), "acked") || r["ackedBy"] != core.LocalPrincipalID.String() {
				t.Errorf("after the waiting ack: %v, want acked (its human row is later than the carry)", r)
			}
		})
	}
}
