//go:build itest

package feed

import (
	"bytes"
	"encoding/json"
	"slices"
	"strconv"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// ackFrames are the alerts.ack messages of ms, in order.
func ackFrames(ms []msg) []msg {
	var out []msg
	for _, m := range ms {
		if m.Type == "alerts.ack" {
			out = append(out, m)
		}
	}
	return out
}

func seqs(ms []msg) []int64 {
	out := make([]int64, 0, len(ms))
	for _, m := range ms {
		out = append(out, m.Seq)
	}
	return out
}

func seqRange(lo, hi int64) []int64 {
	var out []int64
	for s := lo; s <= hi; s++ {
		out = append(out, s)
	}
	return out
}

// TestFeedSnapshotDelta (T16 §4.15): three rules with 10 live instances each; a subscription to
// two of them gets a 20-row snapshot; a tick moving one row pending → normal and one firing →
// resolved, and an ack of a third, arrive as one remove, one upsert resolved, and one alerts.ack
// followed by that row's upsert; nothing of the third rule.
func TestFeedSnapshotDelta(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newFEnv(t, c)
			var ids [3]struct {
				id  [16]byte
				uid string
			}
			for i := range ids {
				id, uid := e.createRule(t, spec("rule-"+strconv.Itoa(i), "SEV2"))
				ids[i].id, ids[i].uid = id, uid
				for n := uint64(1); n <= 10; n++ {
					st := "firing"
					if n == 1 {
						st = "pending"
					}
					e.insert(t, id, n, st)
				}
			}
			r := e.replica(t, nil)
			cl := e.client(t, r)
			cl.subscribe("s", []string{ids[0].uid, ids[1].uid}, nil)
			_, frames, rows := cl.snapshot("s", 10*time.Second)
			if len(rows) != 20 || frames[0].Seq != 0 || frames[0].Resumed == nil || *frames[0].Resumed {
				t.Fatalf("snapshot: %d rows, seq %d, resumed %v; want 20 rows, seq 0, resumed false", len(rows), frames[0].Seq, frames[0].Resumed)
			}
			for _, row := range rows {
				if _, has := row["annotations"]; has || row["instance"] == "" || row["rule"] == ids[2].uid {
					t.Errorf("snapshot row %v: want no annotations, an instance id, a subscribed rule", row)
				}
			}
			e.setState(t, ids[0].id, 1, "normal")
			e.setState(t, ids[0].id, 2, "resolved")
			e.setState(t, ids[2].id, 3, "resolved")
			e.ack(t, e.hist, ids[1].uid, 4, true)
			got := cl.until(10*time.Second, "the ack's upsert", func(m msg) bool {
				return m.Type == "alerts.delta" && slices.ContainsFunc(m.Upsert, func(u map[string]any) bool {
					return job(u) == "j4" && slices.Contains(flagsOf(u), "acked")
				})
			})
			got = append(got, cl.quiet(500*time.Millisecond)...)
			var removes, resolved, acked, ackAt, upAt int
			ackAt, upAt = -1, -1
			for i, m := range got {
				switch m.Type {
				case "alerts.ack":
					if m.Rule != ids[1].uid || !m.Acked || m.Seq != 1 {
						t.Errorf("ack frame %s, want seq 1 acked of %s", m.raw, ids[1].uid)
					}
					acked++
					ackAt = i
				case "alerts.delta":
					for _, rm := range m.Remove {
						if rm["rule"] == ids[2].uid {
							t.Errorf("a remove of the unsubscribed rule: %s", m.raw)
						}
						removes++
					}
					for _, u := range m.Upsert {
						switch {
						case u["rule"] == ids[2].uid:
							t.Errorf("an upsert of the unsubscribed rule: %s", m.raw)
						case job(u) == "j2" && u["state"] == "resolved":
							resolved++
						case job(u) == "j4" && slices.Contains(flagsOf(u), "acked"):
							upAt = i
						default:
							t.Errorf("an unexpected upsert %v", u)
						}
					}
				default:
					t.Errorf("unexpected message %s", m.raw)
				}
			}
			if removes != 1 || resolved != 1 || acked != 1 || ackAt < 0 || upAt < ackAt {
				t.Errorf("deltas: %d removes, %d resolved upserts, %d ack frames (at %d, upsert at %d); want 1, 1, 1, the ack before its upsert; got %s",
					removes, resolved, acked, ackAt, upAt, summary(got))
			}
		})
	}
}

// pauser blocks a hub's batches while on.
type pauser struct {
	mu      sync.Mutex
	on      bool
	release chan struct{}
	waiting atomic.Int64
}

func newPauser() *pauser { return &pauser{release: make(chan struct{})} }

func (p *pauser) hook(core.OrgID) {
	p.mu.Lock()
	on, ch := p.on, p.release
	p.mu.Unlock()
	if on {
		p.waiting.Add(1)
		<-ch
		p.waiting.Add(-1)
	}
}

func (p *pauser) pause() {
	p.mu.Lock()
	p.on, p.release = true, make(chan struct{})
	p.mu.Unlock()
}

func (p *pauser) resume() {
	p.mu.Lock()
	p.on = false
	close(p.release)
	p.mu.Unlock()
}

func waitFor(t *testing.T, d time.Duration, what string, ok func() bool) {
	t.Helper()
	end := time.Now().Add(d)
	for !ok() {
		if time.Now().After(end) {
			t.Fatalf("timed out after %v waiting for %s", d, what)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

// TestFeedAckFrames (T16-026, #640 r1 #2): two replicas on one database, a socket on each; with
// both loops paused, an ack through replica 1 and an unack of the same instance through replica 2
// commit; released, each socket gets alerts.ack n (acked), n+1 (unacked), then the row's upsert
// without the ack: the two changes never collapse into the row.
func TestFeedAckFrames(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newFEnv(t, c)
			id, uid := e.createRule(t, spec("frames", "SEV2"))
			e.insert(t, id, 1, "firing")
			p1, p2 := newPauser(), newPauser()
			r1 := e.replica(t, func(h *Hub) { h.hooks.beforeBatch = p1.hook })
			r2 := e.replica(t, func(h *Hub) { h.hooks.beforeBatch = p2.hook })
			c1, c2 := e.client(t, r1), e.client(t, r2)
			c1.subscribe("a", nil, nil)
			c2.subscribe("b", []string{uid}, nil)
			c1.snapshot("a", 10*time.Second)
			c2.snapshot("b", 10*time.Second)
			c1.quiet(200 * time.Millisecond)
			c2.quiet(200 * time.Millisecond)
			n := e.ackSeq() + 1
			p1.pause()
			p2.pause()
			e.ack(t, r1.hist, uid, 1, true)
			waitFor(t, 10*time.Second, "both loops paused in a batch", func() bool { return p1.waiting.Load() == 1 && p2.waiting.Load() == 1 })
			e.ack(t, r2.hist, uid, 1, false)
			p1.resume()
			p2.resume()
			for name, cl := range map[string]*client{"replica 1": c1, "replica 2": c2} {
				got := cl.until(10*time.Second, "the row's upsert", func(m msg) bool { return m.Type == "alerts.delta" && len(m.Upsert) > 0 })
				acks := ackFrames(got)
				if len(acks) != 2 || acks[0].Seq != n || !acks[0].Acked || acks[1].Seq != n+1 || acks[1].Acked {
					t.Errorf("%s: ack frames %s, want %d acked then %d unacked", name, summary(acks), n, n+1)
				}
				up := got[len(got)-1].Upsert[0]
				if slices.Contains(flagsOf(up), "acked") || up["ackedBy"] != nil {
					t.Errorf("%s: upsert %v, want the row not acked", name, up)
				}
			}
		})
	}
}

// TestFeedResume (§4.3, #640 r3 #2): resuming on another replica replays the missed ack frames
// before a snapshot; a cursor below the prune floor, or past the sequence, gets none; time order
// and seq order of the log may differ; a dropped LISTEN connection resyncs every subscription.
func TestFeedResume(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newFEnv(t, c)
			id, uid := e.createRule(t, spec("resume", "SEV2"))
			for n := uint64(1); n <= 3; n++ {
				e.insert(t, id, n, "firing")
			}
			r1, r2 := e.replica(t, nil), e.replica(t, nil)
			resume := func(r *replica, from int64) (acks []msg, snap msg) {
				t.Helper()
				cl := e.client(t, r)
				cl.subscribe("r", []string{uid}, ptr(from))
				all, frames, _ := cl.snapshot("r", 10*time.Second)
				cl.s.Close()
				return ackFrames(all), frames[0]
			}
			resumed := func(m msg) bool { return m.Resumed != nil && *m.Resumed }

			// (a) A socket at seq n closes; three acks; the other replica replays n+1..n+3.
			a := e.client(t, r1)
			a.subscribe("a", nil, nil)
			_, fr, _ := a.snapshot("a", 10*time.Second)
			n := fr[0].Seq
			a.s.Close()
			for k := uint64(1); k <= 3; k++ {
				e.ack(t, e.hist, uid, k, true)
			}
			acks, snap := resume(r2, n)
			if !slices.Equal(seqs(acks), seqRange(n+1, n+3)) || !resumed(snap) || snap.Seq != n+3 {
				t.Errorf("(a) frames %v then snapshot seq %d resumed %v; want %v, seq %d, resumed", seqs(acks), snap.Seq, snap.Resumed, seqRange(n+1, n+3), n+3)
			}
			// Below the floor: seqs up to n+1 pruned.
			e.age(t, 0, n+1, 8*24*time.Hour)
			e.prune(t)
			acks, snap = resume(r2, n)
			if len(acks) != 0 || resumed(snap) {
				t.Errorf("(a) below the floor: frames %v, resumed %v; want none, false", seqs(acks), snap.Resumed)
			}

			// (c) Every log row pruned: H−2 is below the floor, H is current; the rows carry the acks.
			h := e.ackSeq()
			e.age(t, 0, h, 8*24*time.Hour)
			e.prune(t)
			if n := storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM alert_ack_log"); n != 0 {
				t.Fatalf("%d log rows after pruning all, want 0", n)
			}
			acks, snap = resume(r1, h-2)
			if len(acks) != 0 || resumed(snap) {
				t.Errorf("(c) H−2: frames %v, resumed %v; want none, false", seqs(acks), snap.Resumed)
			}
			cl := e.client(t, r1)
			cl.subscribe("c", []string{uid}, ptr(h))
			all, frames, rows := cl.snapshot("c", 10*time.Second)
			if len(ackFrames(all)) != 0 || !resumed(frames[0]) || len(rows) != 3 {
				t.Errorf("(c) H: %s, want no frames, resumed, 3 rows", summary(all))
			}
			for _, row := range rows {
				if !slices.Contains(flagsOf(row), "acked") {
					t.Errorf("(c) row %v, want acked (the rows carry the current acks)", row)
				}
			}
			cl.s.Close()

			// (d) A cursor past the sequence.
			acks, snap = resume(r2, e.ackSeq()+5)
			if len(acks) != 0 || resumed(snap) {
				t.Errorf("(d) H+5: frames %v, resumed %v; want none, false", seqs(acks), snap.Resumed)
			}

			// (b) The LISTEN backend is killed; rows change and two acks commit in the gap.
			b := e.client(t, r1)
			b.subscribe("b", []string{uid}, nil)
			_, fr, _ = b.snapshot("b", 10*time.Second)
			base := fr[0].Seq
			storetest.Exec(t, e.tdb.SuperURL, `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
				WHERE datname = current_database() AND query LIKE 'LISTEN dash_alert_feed%'`)
			e.setState(t, id, 3, "resolved")
			e.ack(t, e.hist, uid, 1, false)
			e.ack(t, e.hist, uid, 2, false)
			got := b.until(15*time.Second, "the reset snapshot", func(m msg) bool { return m.Type == "alerts.snapshot" && m.Reset && m.Last })
			ga := ackFrames(got)
			if !slices.Equal(seqs(ga), []int64{base + 1, base + 2}) {
				t.Errorf("(b) ack frames %v, want %d, %d", seqs(ga), base+1, base+2)
			}
			var reset []map[string]any
			for _, m := range got {
				if m.Type == "alerts.snapshot" && m.Reset {
					reset = append(reset, m.Rows...)
				}
			}
			states := map[string]string{}
			for _, row := range reset {
				states[job(row)] = row["state"].(string)
				if (job(row) == "j1" || job(row) == "j2") && slices.Contains(flagsOf(row), "acked") {
					t.Errorf("(b) reset row %v still acked", row)
				}
			}
			if len(reset) != 3 || states["j1"] != "firing" || states["j2"] != "firing" || states["j3"] != "resolved" {
				t.Errorf("(b) reset snapshot %v, want j1 and j2 firing, j3 resolved (as the database)", states)
			}
		})
	}
}

// TestFeedResumeOrder (TestFeedResume (e), #640 r4 #2): seqs 1–9 and 11 at −8 d and 10 at −1 d (time
// order ≠ seq order): the prune keeps 10 and 11 (pruned_through 9) and a resume from 9 replays 10,
// 11; once 10 ages too, pruned_through is 11 and resumes from 9 and 10 replay nothing.
func TestFeedResumeOrder(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newFEnv(t, c)
			id, uid := e.createRule(t, spec("order", "SEV2"))
			e.insert(t, id, 1, "firing")
			e.logRows(t, id, 1, 0, 11, 8*24*time.Hour)
			e.age(t, 10, 10, 24*time.Hour)
			e.prune(t)
			if got := e.super.String("SELECT string_agg(seq::text, ',' ORDER BY seq) || ' ' || (SELECT pruned_through FROM alert_ack_seq) FROM alert_ack_log"); got != "10,11 9" {
				t.Fatalf("after the prune: %s, want 10,11 9", got)
			}
			r := e.replica(t, nil)
			try := func(from int64) ([]int64, bool) {
				cl := e.client(t, r)
				cl.subscribe("e", []string{uid}, ptr(from))
				all, frames, _ := cl.snapshot("e", 10*time.Second)
				cl.s.Close()
				return seqs(ackFrames(all)), frames[0].Resumed != nil && *frames[0].Resumed
			}
			if s, ok := try(9); !slices.Equal(s, []int64{10, 11}) || !ok {
				t.Errorf("from 9: frames %v resumed %v, want 10, 11 and resumed", s, ok)
			}
			e.age(t, 10, 10, 8*24*time.Hour)
			e.prune(t)
			if pt := e.super.String("SELECT pruned_through FROM alert_ack_seq"); pt != "11" {
				t.Errorf("pruned_through %s, want 11", pt)
			}
			for _, from := range []int64{9, 10} {
				if s, ok := try(from); len(s) != 0 || ok {
					t.Errorf("from %d: frames %v resumed %v, want none and not resumed", from, s, ok)
				}
			}
		})
	}
}

// TestAckPruneRace (#640 r5 #1, r6 #1): a prune that commits between two pages of a replay or a
// live read never yields a gap. (a) A resume with 2 500 frames to replay, a prune past r+1 500
// between pages 1 and 2: frames r+1..r+1 000, then resumed false; without the prune all 2 500 and
// resumed true. (b) A live subscription at n, a prune past n+10, one notice: no frames of the
// pruned range, a reset snapshot (resumed false) equal to the database, resyncs{pruned} + 1. (c)
// As (a) and (b) with every requested row pruned (the pages read empty): never drained.
func TestAckPruneRace(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			for _, sc := range []string{"a", "a-clean", "b", "c-resume", "c-live"} {
				t.Run(sc, func(t *testing.T) {
					e := newFEnv(t, c)
					id, uid := e.createRule(t, spec("prune-race", "SEV2"))
					e.insert(t, id, 1, "firing")
					const r = int64(100)
					var hookFn atomic.Value
					rep := e.replica(t, func(h *Hub) {
						h.hooks.ackPage = func(kind string, page int) {
							if f, ok := hookFn.Load().(func(string, int)); ok && f != nil {
								f(kind, page)
							}
						}
					})
					switch sc {
					case "a", "a-clean", "c-resume":
						e.logRows(t, id, 1, 0, r+2500, time.Hour)
						if sc != "a-clean" {
							var once sync.Once
							hookFn.Store(func(kind string, page int) {
								if kind != "resume" || page != 1 {
									return
								}
								once.Do(func() {
									past := r + 1500
									if sc == "c-resume" {
										past = r + 2500
									}
									e.age(t, 0, past, 8*24*time.Hour)
									e.prune(t)
								})
							})
						}
						cl := e.client(t, rep)
						cl.subscribe("p", []string{uid}, ptr(r))
						all, frames, _ := cl.snapshot("p", 20*time.Second)
						got := seqs(ackFrames(all))
						res := frames[0].Resumed != nil && *frames[0].Resumed
						switch sc {
						case "a-clean":
							if !slices.Equal(got, seqRange(r+1, r+2500)) || !res {
								t.Errorf("no prune: %d frames (first %v), resumed %v; want r+1..r+2500 and resumed", len(got), got[:min(3, len(got))], res)
							}
						default:
							if !slices.Equal(got, seqRange(r+1, r+1000)) || res {
								t.Errorf("prune between pages: %d frames, resumed %v; want r+1..r+1000 and not resumed", len(got), res)
							}
						}
					case "b", "c-live":
						cl := e.client(t, rep)
						cl.subscribe("p", []string{uid}, nil)
						_, frames, _ := cl.snapshot("p", 10*time.Second)
						n := frames[0].Seq
						before := rep.counter("dash_alert_feed_resyncs_total", "reason", "pruned")
						e.logRows(t, id, 1, n, n+20, time.Hour)
						past := n + 10
						if sc == "c-live" {
							past = n + 20
						}
						e.age(t, n+1, past, 8*24*time.Hour)
						e.prune(t)
						e.notify(t, id, 1)
						got := cl.until(10*time.Second, "the reset snapshot", func(m msg) bool { return m.Type == "alerts.snapshot" && m.Reset && m.Last })
						for _, a := range ackFrames(got) {
							if a.Seq <= past {
								t.Errorf("a frame %d from the pruned range (≤ %d)", a.Seq, past)
							}
						}
						for _, m := range got {
							if m.Type == "alerts.snapshot" && m.Reset && (m.Resumed == nil || *m.Resumed || m.Seq != n+20) {
								t.Errorf("reset frame %s, want resumed false and seq %d", m.raw, n+20)
							}
						}
						if after := rep.counter("dash_alert_feed_resyncs_total", "reason", "pruned"); after != before+1 {
							t.Errorf("resyncs{pruned} %v → %v, want + 1", before, after)
						}
					}
				})
			}
		})
	}
}

// TestCatchupWake (#640 r4 #1): the only notice, an ack's, is dequeued while the subscription
// streams its snapshot; with no later notice the subscription still goes live within 1 s and
// gets the ack frame and the row.
func TestCatchupWake(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newFEnv(t, c)
			id, uid := e.createRule(t, spec("wake", "SEV2"))
			e.insert(t, id, 1, "firing")
			dequeued := make(chan struct{}, 16)
			var once sync.Once
			rep := e.replica(t, func(h *Hub) {
				h.hooks.dequeued = func(core.Notice) {
					select {
					case dequeued <- struct{}{}:
					default:
					}
				}
				h.hooks.snapshotPage = func(string, int) {
					once.Do(func() {
						for len(dequeued) > 0 {
							<-dequeued
						}
						e.ack(t, e.hist, uid, 1, true)
						select {
						case <-dequeued:
						case <-time.After(10 * time.Second):
							t.Error("the ack's notice was not dequeued during the snapshot")
						}
					})
				}
			})
			cl := e.client(t, rep)
			cl.subscribe("w", []string{uid}, nil)
			cl.snapshot("w", 10*time.Second)
			start := time.Now()
			got := cl.until(5*time.Second, "the acked row", func(m msg) bool {
				return m.Type == "alerts.delta" && len(m.Upsert) == 1 && slices.Contains(flagsOf(m.Upsert[0]), "acked")
			})
			if len(ackFrames(got)) != 1 || time.Since(start) > time.Second {
				t.Errorf("after the snapshot: %s in %v; want the ack frame and the row within 1 s", summary(got), time.Since(start))
			}
		})
	}
}

// TestFeedOrdering (#640 r2 #1): a batch whose keys were gathered before a subscription registers
// finishes after the subscription read its last page and after an ack and a state change
// committed; with no later notice the socket ends with the change applied and the ack frame
// (seq n+1) after the snapshot (seq n).
func TestFeedOrdering(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newFEnv(t, c)
			id, uid := e.createRule(t, spec("ordering", "SEV2"))
			for n := uint64(1); n <= 3; n++ {
				e.insert(t, id, n, "firing")
			}
			p := newPauser()
			snapDone := make(chan struct{})
			var once sync.Once
			rep := e.replica(t, func(h *Hub) {
				h.hooks.beforeBatch = p.hook
				h.hooks.snapshotPage = func(id string, _ int) {
					if id == "o" {
						once.Do(func() { close(snapDone) })
					}
				}
			})
			// A live subscription the paused batch serves (a batch without one reads nothing).
			other := e.client(t, rep)
			other.subscribe("x", nil, nil)
			other.snapshot("x", 10*time.Second)
			other.quiet(300 * time.Millisecond)
			p.pause()
			e.notify(t, id, 3)
			waitFor(t, 10*time.Second, "the batch paused", func() bool { return p.waiting.Load() == 1 })
			cl := e.client(t, rep)
			cl.subscribe("o", []string{uid}, nil)
			<-snapDone
			_, frames, _ := cl.snapshot("o", 10*time.Second)
			n := frames[0].Seq
			e.ack(t, e.hist, uid, 1, true)
			e.setState(t, id, 2, "resolved")
			p.resume()
			got := cl.quiet(2 * time.Second)
			acks := ackFrames(got)
			if len(acks) != 1 || acks[0].Seq != n+1 {
				t.Errorf("ack frames %v, want one with seq %d", seqs(acks), n+1)
			}
			final := map[string]map[string]any{}
			for _, row := range frames {
				for _, r := range row.Rows {
					final[job(r)] = r
				}
			}
			for _, m := range got {
				for _, u := range m.Upsert {
					final[job(u)] = u
				}
				for _, rm := range m.Remove {
					for k, v := range final {
						if v["instance"] == rm["instance"] {
							delete(final, k)
						}
					}
				}
			}
			if final["j2"]["state"] != "resolved" || !slices.Contains(flagsOf(final["j1"]), "acked") || final["j3"]["state"] != "firing" {
				t.Errorf("final set %v, want j1 acked, j2 resolved, j3 firing", final)
			}
		})
	}
}

// TestAckLogPaging (#640 r2 #2): a live subscription at n, the LISTEN quiet while 2 500 acks
// commit, then one notice: frames n+1..n+2 500 in order, from one batch, with no further notice;
// a filtered subscription gets its rule's frames only; a resume from n replays all 2 500.
func TestAckLogPaging(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newFEnv(t, c)
			a, _ := e.createRule(t, spec("paging-a", "SEV2"))
			b, ub := e.createRule(t, spec("paging-b", "SEV2"))
			e.insert(t, a, 1, "firing")
			e.insert(t, b, 1, "firing")
			var batches atomic.Int64
			rep := e.replica(t, func(h *Hub) { h.hooks.beforeBatch = func(core.OrgID) { batches.Add(1) } })
			all, only := e.client(t, rep), e.client(t, rep)
			all.subscribe("all", nil, nil)
			only.subscribe("b", []string{ub}, nil)
			_, fr, _ := all.snapshot("all", 10*time.Second)
			only.snapshot("b", 10*time.Second)
			all.quiet(300 * time.Millisecond)
			only.quiet(100 * time.Millisecond)
			n := fr[0].Seq
			e.logRows(t, a, 1, n, n+2000, time.Hour)
			e.logRows(t, b, 1, n+2000, n+2500, time.Hour)
			b0 := batches.Load()
			e.notify(t, a, 1)
			got := all.until(20*time.Second, "frame n+2500", func(m msg) bool { return m.Type == "alerts.ack" && m.Seq == n+2500 })
			if s := seqs(ackFrames(got)); !slices.Equal(s, seqRange(n+1, n+2500)) {
				t.Errorf("all rules: %d frames, want n+1..n+2500 in order", len(s))
			}
			if d := batches.Load() - b0; d != 1 {
				t.Errorf("%d batches, want 1", d)
			}
			gotB := only.until(20*time.Second, "frame n+2500", func(m msg) bool { return m.Type == "alerts.ack" && m.Seq == n+2500 })
			sb := seqs(ackFrames(gotB))
			if !slices.Equal(sb, seqRange(n+2001, n+2500)) {
				t.Errorf("rule b only: %d frames (first %v), want n+2001..n+2500", len(sb), sb[:min(3, len(sb))])
			}
			for _, m := range ackFrames(gotB) {
				if m.Rule != ub {
					t.Errorf("filtered frame of %s", m.Rule)
				}
			}
			re := e.client(t, rep)
			re.subscribe("re", nil, ptr(n))
			allRe, _, _ := re.snapshot("re", 20*time.Second)
			if s := seqs(ackFrames(allRe)); !slices.Equal(s, seqRange(n+1, n+2500)) {
				t.Errorf("resume from n: %d frames, want n+1..n+2500", len(s))
			}
		})
	}
}

// TestFeedRuleEvents (§4.3): a deleted rule sends alerts.ruleRemoved; a severity edit resyncs the
// subscription (a reset snapshot with the new severity).
func TestFeedRuleEvents(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newFEnv(t, c)
			a, ua := e.createRule(t, spec("events-a", "SEV2"))
			b, ub := e.createRule(t, spec("events-b", "SEV2"))
			e.insert(t, a, 1, "firing")
			e.insert(t, b, 1, "firing")
			rep := e.replica(t, nil)
			cl := e.client(t, rep)
			cl.subscribe("x", []string{ua, ub}, nil)
			cl.snapshot("x", 10*time.Second)
			etag, _ := strconv.ParseInt(e.super.String("SELECT etag::text FROM alert_rules WHERE uid = $1", ua), 10, 64)
			if err := e.rules.DeleteRule(itestCtx(t), e.rc(), ua, etag); err != nil {
				t.Fatal(err)
			}
			cl.until(10*time.Second, "alerts.ruleRemoved", func(m msg) bool { return m.Type == "alerts.ruleRemoved" && m.Rule == ua && m.ID == "x" })
			s := spec("events-b", "SEV1")
			body, _ := json.Marshal(s)
			etag, _ = strconv.ParseInt(e.super.String("SELECT etag::text FROM alert_rules WHERE uid = $1", ub), 10, 64)
			if _, err := e.rules.SaveRule(itestCtx(t), e.rc(), ub, etag, body); err != nil {
				t.Fatal(err)
			}
			got := cl.until(10*time.Second, "the resync", func(m msg) bool { return m.Type == "alerts.snapshot" && m.Reset && m.Last })
			var rows []map[string]any
			for _, m := range got {
				if m.Type == "alerts.snapshot" && m.Reset {
					rows = append(rows, m.Rows...)
				}
			}
			if len(rows) != 1 || rows[0]["severity"] != "SEV1" || rows[0]["rule"] != ub {
				t.Errorf("reset rows %v, want rule b's row at SEV1", rows)
			}
		})
	}
}

// TestFeedRedacted (T16-019): a protected label is masked in snapshot and delta rows; an unusable
// policy ends the subscription with alerts.error redaction_policy_failed.
func TestFeedRedacted(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newFEnv(t, c)
			id, uid := e.createRule(t, spec("redacted", "SEV2"))
			setPolicy := func(doc string) {
				storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO redaction_policies (org_id, version, schema_version, doc, updated_at, updated_by_kind)
					SELECT bootstrap_org_id, 1, 1, $1::jsonb, now(), 'local' FROM install_state
					ON CONFLICT (org_id) DO UPDATE SET version = redaction_policies.version + 1, doc = EXCLUDED.doc, updated_at = now()`, doc)
			}
			setPolicy(`{"schemaVersion":1,"detectors":{"phone":true,"ip":false},"protectedKeys":["tier"],"rules":[]}`)
			e.insert(t, id, 1, "firing", "tier", "gold")
			rep := e.replica(t, nil)
			cl := e.client(t, rep)
			cl.subscribe("r", []string{uid}, nil)
			_, _, rows := cl.snapshot("r", 10*time.Second)
			check := func(where string, row map[string]any) {
				l, _ := row["labels"].(map[string]any)
				if l["tier"] != "[redacted]" {
					t.Errorf("%s: tier %v, want [redacted]", where, l["tier"])
				}
			}
			if len(rows) != 1 {
				t.Fatalf("snapshot %d rows, want 1", len(rows))
			}
			check("snapshot", rows[0])
			e.insert(t, id, 2, "firing", "tier", "silver")
			got := cl.until(10*time.Second, "the new row", func(m msg) bool { return m.Type == "alerts.delta" && len(m.Upsert) > 0 })
			for _, u := range got[len(got)-1].Upsert {
				check("delta", u)
			}
			for _, m := range got {
				if bytes.Contains(m.raw, []byte("gold")) || bytes.Contains(m.raw, []byte("silver")) {
					t.Errorf("a raw tier value in %s", m.raw)
				}
			}
			setPolicy(`{"schemaVersion":99}`)
			e.setState(t, id, 1, "resolved")
			cl.until(10*time.Second, "alerts.error", func(m msg) bool {
				return m.Type == "alerts.error" && m.ID == "r" && m.Code == core.ReasonRedactionFailed
			})
		})
	}
}

// TestFeedLimits (T06-021, the hub's part): the 17th subscription of a socket, a filter of 51 uids,
// 33 MiB of unread deltas and a snapshot unread past its wait.
func TestFeedLimits(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newFEnv(t, c)
			id, uid := e.createRule(t, spec("limits", "SEV2"))
			e.insert(t, id, 1, "firing")
			rep := e.replica(t, nil)
			cl := e.client(t, rep)
			for i := range 16 {
				cl.subscribe("s"+strconv.Itoa(i), []string{uid}, nil)
				cl.snapshot("s"+strconv.Itoa(i), 10*time.Second)
			}
			cl.subscribe("s16", []string{uid}, nil)
			cl.until(5*time.Second, "feed.tooManySubscriptions", func(m msg) bool {
				return m.Type == "alerts.error" && m.Code == "feed.tooManySubscriptions"
			})
			uids := make([]string, 51)
			for i := range uids {
				uids[i] = uid
			}
			c2 := e.client(t, rep)
			c2.subscribe("u", uids, nil)
			c2.until(5*time.Second, "alerts.subscribe.invalid", func(m msg) bool {
				return m.Type == "alerts.error" && m.Code == "alerts.subscribe.invalid"
			})

			// 33 MiB of deltas nobody reads.
			c3 := e.client(t, rep)
			big := make([]byte, 1<<20)
			for range 33 {
				c3.s.deliver(big)
			}
			select {
			case <-c3.s.Done():
				if r := c3.s.Reason(); r.Code != 4001 {
					t.Errorf("unread deltas: close %d, want 4001", r.Code)
				}
			case <-time.After(5 * time.Second):
				t.Error("33 MiB unread: the session is still open")
			}

			// A snapshot nobody reads, its wait shortened.
			slow := e.replica(t, func(h *Hub) { h.lim.snapshotHigh, h.lim.snapshotWait, h.lim.frame = 1, 300*time.Millisecond, 1 })
			e.insert(t, id, 2, "firing")
			c4 := e.client(t, slow)
			c4.subscribe("slow", []string{uid}, nil)
			select {
			case <-c4.s.Done():
				if r := c4.s.Reason(); r.Code != 4001 {
					t.Errorf("unread snapshot: close %d, want 4001", r.Code)
				}
			case <-time.After(5 * time.Second):
				t.Error("an unread snapshot: the session is still open")
			}
		})
	}
}
