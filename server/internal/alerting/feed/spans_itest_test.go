//go:build itest

package feed

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The snapshot's spans (#670 §4.1): the live rows read as concurrent key ranges, encoded outside
// the transaction and sent by one consumer in key order.

// insertRange writes rule's instances from .. to (job label "j<n>", labels_hash n) in state.
func (e *fenv) insertRange(t *testing.T, rule uuid.UUID, from, to int, state string) {
	t.Helper()
	storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO alert_instances (org_id, rule_id, labels_hash, labels, series_labels, state, state_since,
		last_eval_at, last_value, fencing, eval_state, history_since)
		SELECT r.org_id, r.id, int8send(k::bigint), jsonb_build_object('job', 'j' || k), '{}', $4, now(), now(), k, 1, '{}'::jsonb, now()
		FROM alert_rules r, generate_series($2::int, $3::int) AS k WHERE r.id = $1`, rule, from, to, state)
}

// orderedRules creates n rules and returns their ids and uids in id order (a snapshot's order).
func (e *fenv) orderedRules(t *testing.T, n int, prefix string) ([]uuid.UUID, []string) {
	t.Helper()
	type rule struct {
		id  uuid.UUID
		uid string
	}
	var rs []rule
	for i := range n {
		id, uid := e.createRule(t, spec(fmt.Sprintf("%s-%d", prefix, i), "SEV2"))
		rs = append(rs, rule{id, uid})
	}
	slices.SortFunc(rs, func(a, b rule) int { return bytes.Compare(a.id[:], b.id[:]) })
	ids, uids := make([]uuid.UUID, n), make([]string, n)
	for i, r := range rs {
		ids[i], uids[i] = r.id, r.uid
	}
	return ids, uids
}

// rowKey is a row's place in key order: its rule's rank and its job number (the labels_hash).
func rowKey(t *testing.T, rank map[string]int, row map[string]any) [2]int {
	t.Helper()
	r, ok := rank[row["rule"].(string)]
	n, err := strconv.Atoi(strings.TrimPrefix(job(row), "j"))
	if !ok || err != nil {
		t.Fatalf("row %v: unknown rule or job", row)
	}
	return [2]int{r, n}
}

// checkInOrder asserts rows are want rows, each once, in key order.
func checkInOrder(t *testing.T, rank map[string]int, rows []map[string]any, want int) {
	t.Helper()
	seen := map[string]bool{}
	var prev [2]int
	for i, r := range rows {
		k := rowKey(t, rank, r)
		if i > 0 && (k[0] < prev[0] || k[0] == prev[0] && k[1] <= prev[1]) {
			t.Fatalf("row %d %v follows %v: not in key order", i, k, prev)
		}
		prev = k
		seen[r["instance"].(string)] = true
	}
	if len(rows) != want || len(seen) != want {
		t.Fatalf("%d rows, %d distinct; want %d", len(rows), len(seen), want)
	}
}

// spanCounts counts the span readers that started and exited and the bounds goroutines that
// exited.
type spanCounts struct{ start, end, bounds atomic.Int64 }

func (c *spanCounts) install(h *Hub) {
	h.hooks.spanStart = func() { c.start.Add(1) }
	h.hooks.spanEnd = func() { c.end.Add(1) }
	h.hooks.boundsEnd = func() { c.bounds.Add(1) }
}

// joined waits up to d for every span reader to have exited and bounds goroutines to have ended.
func (c *spanCounts) joined(t *testing.T, d time.Duration, bounds int64) {
	t.Helper()
	waitFor(t, d, "the snapshot's goroutines to exit", func() bool {
		return c.start.Load() == c.end.Load() && c.bounds.Load() >= bounds
	})
}

// TestSnapshotSpansInOrder (#670): spans of 7 rows in frames of 5 over 3 rules × 40: full frames
// but the last, one last frame, the 120 rows once in key order.
func TestSnapshotSpansInOrder(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newFEnv(t, c)
			ids, uids := e.orderedRules(t, 3, "order")
			rank := map[string]int{}
			for i, id := range ids {
				rank[uids[i]] = i
				e.insertRange(t, id, 1, 40, "firing")
			}
			var counts spanCounts
			rep := e.replica(t, func(h *Hub) {
				h.lim.snapshotPage, h.lim.frame = 7, 5
				counts.install(h)
			})
			cl := e.client(t, rep)
			cl.subscribe("all", nil, nil)
			_, frames, rows := cl.snapshot("all", 30*time.Second)
			lasts := 0
			for i, f := range frames {
				if (i < len(frames)-1 && len(f.Rows) != 5) || len(f.Rows) > 5 {
					t.Errorf("frame %d has %d rows, want 5 (the last at most 5)", i, len(f.Rows))
				}
				if f.Last {
					lasts++
				}
			}
			if lasts != 1 {
				t.Errorf("%d last frames, want 1", lasts)
			}
			checkInOrder(t, rank, rows, 120)
			counts.joined(t, 2*time.Second, 1)
		})
	}
}

// TestSnapshotSpansChurn (#670): rows inserted across the key space and rows resolved while the
// snapshot is paused after its first page: after the catch-up the client holds the live set.
func TestSnapshotSpansChurn(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newFEnv(t, c)
			id, _ := e.createRule(t, spec("churn", "SEV2"))
			// Even numbers 2 … 120, leaving room between them.
			storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO alert_instances (org_id, rule_id, labels_hash, labels, series_labels, state, state_since,
				last_eval_at, last_value, fencing, eval_state, history_since)
				SELECT r.org_id, r.id, int8send(k::bigint), jsonb_build_object('job', 'j' || k), '{}', 'firing', now(), now(), k, 1, '{}'::jsonb, now()
				FROM alert_rules r, generate_series(2, 120, 2) AS k WHERE r.id = $1`, id)
			p := newSnapPause()
			rep := e.replica(t, func(h *Hub) {
				h.lim.snapshotPage = 5
				h.hooks.snapshotPage = p.hook
			})
			t.Cleanup(func() {
				select {
				case <-p.release:
				default:
					close(p.release)
				}
			})
			cl := e.client(t, rep)
			cl.subscribe("all", nil, nil)
			waitReached(t, p)
			for n := 0; n < 20; n++ {
				e.insertRange(t, id, 6*n+1, 6*n+1, "firing") // odd numbers 1 … 115
			}
			for n := 1; n <= 10; n++ {
				e.setState(t, id, uint64(12*n), "normal")
			}
			close(p.release)
			want := map[string]bool{}
			for _, j := range strings.Split(e.super.String(`SELECT string_agg(labels->>'job', ',') FROM alert_instances WHERE state <> 'normal'`), ",") {
				want[j] = true
			}
			if len(want) != 70 {
				t.Fatalf("%d live rows in the database, want 70", len(want))
			}
			jobs := map[string]string{} // instance id → job
			end := time.Now().Add(30 * time.Second)
			for time.Now().Before(end) {
				m, ok := cl.next(time.Until(end))
				if !ok {
					break
				}
				for _, r := range append(m.Rows, m.Upsert...) {
					jobs[r["instance"].(string)] = job(r)
				}
				for _, r := range m.Remove {
					delete(jobs, r["instance"].(string))
				}
				got := map[string]bool{}
				for _, j := range jobs {
					got[j] = true
				}
				if len(got) == len(want) && len(jobs) == len(want) {
					same := true
					for j := range want {
						same = same && got[j]
					}
					if same {
						return
					}
				}
			}
			t.Errorf("the client holds %d rows, want the database's %d live rows", len(jobs), len(want))
		})
	}
}

// TestSnapshotReadSlots (#670 §3.5): with 2 read slots, 4 snapshots of 300 rows in pages of 10
// never have more than 2 page reads in flight, and all complete.
func TestSnapshotReadSlots(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newFEnv(t, c)
			id, _ := e.createRule(t, spec("slots", "SEV2"))
			e.insertRange(t, id, 1, 300, "firing")
			var peak atomic.Int64
			var reads atomic.Int64
			rep := e.replica(t, func(h *Hub) {
				h.lim.readSlots, h.lim.snapshotPage = 2, 10
				h.hooks.pageRead = func(n int) {
					reads.Add(1)
					for {
						p := peak.Load()
						if int64(n) <= p || peak.CompareAndSwap(p, int64(n)) {
							return
						}
					}
				}
			})
			cls := make([]*client, 4)
			for i := range cls {
				cls[i] = e.client(t, rep)
			}
			for _, cl := range cls {
				cl.subscribe("all", nil, nil)
			}
			var wg sync.WaitGroup
			counts := make([]int, len(cls))
			for i, cl := range cls {
				wg.Add(1)
				go func() {
					defer wg.Done()
					counts[i] = snapshotRows(cl, "all", 30*time.Second)
				}()
			}
			wg.Wait()
			for i, n := range counts {
				if n != 300 {
					t.Errorf("session %d: %d rows, want 300", i, n)
				}
			}
			if p := peak.Load(); p < 1 || p > 2 || reads.Load() < 4*30 {
				t.Errorf("peak %d page reads in flight over %d reads; want 1…2 over at least 120", p, reads.Load())
			}
		})
	}
}

// snapshotRows reads cl's snapshot id until its last frame (from any goroutine, without
// failing the test) and returns its rows; −1 when it did not complete within d.
func snapshotRows(cl *client, id string, d time.Duration) int {
	end := time.Now().Add(d)
	n := 0
	for {
		select {
		case b, ok := <-cl.s.Out():
			if !ok {
				return -1
			}
			var m msg
			if err := json.Unmarshal(b, &m); err != nil {
				return -1
			}
			if m.Type == "alerts.snapshot" && m.ID == id {
				n += len(m.Rows)
				if m.Last {
					return n
				}
			}
		case <-time.After(time.Until(end)):
			return -1
		}
	}
}

// TestSnapshotRedactionFailClosed (T16-019): an unusable policy set before subscribing ends the
// subscription with redaction_policy_failed and sends no snapshot frame.
func TestSnapshotRedactionFailClosed(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newFEnv(t, c)
			id, _ := e.createRule(t, spec("failclosed", "SEV2"))
			e.insertRange(t, id, 1, 30, "firing")
			storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO redaction_policies (org_id, version, schema_version, doc, updated_at, updated_by_kind)
				SELECT bootstrap_org_id, 1, 1, '{"schemaVersion":99}'::jsonb, now(), 'local' FROM install_state`)
			rep := e.replica(t, func(h *Hub) { h.lim.snapshotPage = 5 })
			cl := e.client(t, rep)
			cl.subscribe("r", nil, nil)
			got := cl.until(10*time.Second, "alerts.error", func(m msg) bool { return m.Type == "alerts.error" && m.ID == "r" })
			if m := got[len(got)-1]; m.Code != core.ReasonRedactionFailed {
				t.Errorf("error %s, want %s", m.Code, core.ReasonRedactionFailed)
			}
			for _, m := range append(got, cl.quiet(500*time.Millisecond)...) {
				if m.Type == "alerts.snapshot" {
					t.Errorf("a snapshot frame of a failed policy: %s", m.raw)
				}
			}
		})
	}
}

// TestSnapshotSpanEdges (#670 §4.1): an empty organisation, rows filling exactly two pages, and
// closed spans on a deleted rule's rows only: complete snapshots, every live row once in key
// order, no deleted rule's row, every span reader joined.
func TestSnapshotSpanEdges(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		for _, tc := range []string{"empty", "exact", "deleted"} {
			t.Run(c.Name+"/"+tc, func(t *testing.T) {
				e := newFEnv(t, c)
				rank := map[string]int{}
				want := 0
				var deletedUID string
				switch tc {
				case "exact":
					id, uid := e.createRule(t, spec("exact", "SEV2"))
					rank[uid] = 0
					e.insertRange(t, id, 1, 10, "firing")
					want = 10
				case "deleted":
					ids, uids := e.orderedRules(t, 3, "edges")
					rank[uids[0]], rank[uids[2]] = 0, 2
					deletedUID = uids[1]
					e.insertRange(t, ids[0], 1, 4, "firing")
					e.insertRange(t, ids[1], 1, 10, "firing")
					e.insertRange(t, ids[2], 1, 6, "firing")
					storetest.Exec(t, e.tdb.SuperURL, "UPDATE alert_rules SET deleted_at = now() WHERE id = $1", ids[1])
					want = 10
				}
				var counts spanCounts
				rep := e.replica(t, func(h *Hub) {
					h.lim.snapshotPage, h.lim.frame = 5, 3
					counts.install(h)
				})
				cl := e.client(t, rep)
				cl.subscribe("all", nil, nil)
				all, frames, rows := cl.snapshot("all", 15*time.Second)
				for _, m := range all {
					if m.Type == "alerts.error" {
						t.Fatalf("error %s", m.raw)
					}
				}
				lasts := 0
				for _, f := range frames {
					if f.Last {
						lasts++
					}
				}
				if lasts != 1 || (tc == "empty" && (len(frames) != 1 || len(rows) != 0)) {
					t.Errorf("%d frames, %d last, %d rows", len(frames), lasts, len(rows))
				}
				for _, r := range rows {
					if r["rule"] == deletedUID {
						t.Fatalf("a deleted rule's row: %v", r)
					}
				}
				checkInOrder(t, rank, rows, want)
				counts.joined(t, 2*time.Second, 1)
			})
		}
	}
}

// TestSnapshotSpanAuthz (#530, #640): rules a principal may not read are dropped from every span,
// spans of their rows only included; an explicit filter whose rule becomes unreadable restarts
// without it.
func TestSnapshotSpanAuthz(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newFEnv(t, c)
			// In key order: B (10 rows, two whole spans of 5), A (12), C (15), D (8).
			ids, uids := e.orderedRules(t, 4, "authz")
			b, a, cr, d := ids[0], ids[1], ids[2], ids[3]
			ub, ua, uc := uids[0], uids[1], uids[2]
			e.insertRange(t, b, 1, 10, "firing")
			e.insertRange(t, a, 101, 112, "firing")
			e.insertRange(t, cr, 201, 215, "firing")
			e.insertRange(t, d, 301, 308, "firing")
			var hidden sync.Map
			hidden.Store(b, true)
			hidden.Store(d, true)
			filter := func(_ context.Context, _ *core.RequestCtx, in []uuid.UUID) ([]uuid.UUID, error) {
				var out []uuid.UUID
				for _, id := range in {
					if _, h := hidden.Load(id); !h {
						out = append(out, id)
					}
				}
				return out, nil
			}
			rep := e.replica(t, func(h *Hub) {
				h.lim.snapshotPage, h.lim.frame = 5, 3
				h.o.RuleRead = filter
			})
			cl := e.client(t, rep)
			cl.subscribe("all", nil, nil)
			all, _, rows := cl.snapshot("all", 15*time.Second)
			for _, m := range all {
				if bytes.Contains(m.raw, []byte(ub)) || bytes.Contains(m.raw, []byte(uids[3])) {
					t.Fatalf("a row of an unreadable rule: %s", m.raw)
				}
			}
			checkInOrder(t, map[string]int{ua: 1, uc: 2}, rows, 27)

			// The explicit filter [A, B]: B readable at subscribe, then not.
			hidden.Delete(b)
			p := newSnapPause()
			rep2 := e.replica(t, func(h *Hub) {
				h.lim.snapshotPage, h.lim.frame = 5, 3
				h.o.RuleRead = filter
				h.hooks.snapshotPage = p.hook
			})
			t.Cleanup(func() {
				select {
				case <-p.release:
				default:
					close(p.release)
				}
			})
			c2 := e.client(t, rep2)
			c2.subscribe("f", []string{ua, ub}, nil)
			waitReached(t, p)
			hidden.Store(b, true)
			storetest.Exec(t, e.tdb.SuperURL, "SELECT pg_notify('dash_alerting_rules', $1)", e.org.String()+":"+b.String())
			c2.until(10*time.Second, "alerts.ruleRemoved", func(m msg) bool { return m.Type == "alerts.ruleRemoved" && m.Rule == ub })
			close(p.release)
			got := c2.until(15*time.Second, "the restarted snapshot", func(m msg) bool { return m.Type == "alerts.snapshot" && m.Last })
			var after []map[string]any
			for _, m := range got {
				if m.Type == "alerts.snapshot" && m.Reset {
					after = append(after, m.Rows...)
				}
				for _, r := range m.Rows {
					if r["rule"] == ub {
						t.Errorf("a row of rule B after alerts.ruleRemoved: %s", m.raw)
					}
				}
			}
			checkInOrder(t, map[string]int{ua: 1}, after, 12)
		})
	}
}

// TestSnapshotTimeNoWait (#670 §3.5): a client that reads nothing for 200 ms after the first frame
// is queued makes the snapshot wait at least 150 ms, counted in snapWaited and within the
// snapshot time (never subtracted); a client draining at once leaves snapWaited at 0.
func TestSnapshotTimeNoWait(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newFEnv(t, c)
			id, _ := e.createRule(t, spec("nowait", "SEV2"))
			e.insertRange(t, id, 1, 50, "firing")
			slow := e.replica(t, func(h *Hub) { h.lim.snapshotHigh, h.lim.frame = 1024, 5 })
			cl := e.client(t, slow)
			cl.subscribe("s", nil, nil)
			// The 200 ms without reads start once the first frame is queued, whatever the
			// snapshot's start-up costs on a loaded host.
			waitFor(t, 10*time.Second, "the first frame", func() bool { return cl.s.queuedBytes() > 0 })
			time.Sleep(200 * time.Millisecond)
			if _, _, rows := cl.snapshot("s", 10*time.Second); len(rows) != 50 {
				t.Fatalf("%d rows, want 50", len(rows))
			}
			if w, st := cl.s.snapshotWaited(), cl.s.snapshotTime(); w < 150*time.Millisecond || st < w {
				t.Errorf("waited %v, snapshot time %v; want ≥ 150 ms and the time ≥ the wait", w, st)
			}
			fast := e.replica(t, nil)
			c2 := e.client(t, fast)
			c2.subscribe("f", nil, nil)
			if _, _, rows := c2.snapshot("f", 10*time.Second); len(rows) != 50 {
				t.Fatalf("%d rows, want 50", len(rows))
			}
			if w := c2.s.snapshotWaited(); w != 0 {
				t.Errorf("a draining client: waited %v, want 0", w)
			}
		})
	}
}

// TestSnapshotTimePublished (#670 code review r1 #1): the snapshot's server time is recorded
// before its last frame can reach the client, so a client that has the last frame, here held
// 300 ms past the frame's queueing, reads the recorded time at once; the bench gate takes that
// time and rejects a zero or missing one.
func TestSnapshotTimePublished(t *testing.T) {
	if _, err := benchGate([]time.Duration{0, time.Millisecond, time.Millisecond}, time.Second); !errors.Is(err, errNoTiming) {
		t.Errorf("a zero run: gate error %v, want errNoTiming", err)
	}
	if _, err := benchGate(nil, time.Second); !errors.Is(err, errNoTiming) {
		t.Errorf("no runs: gate error %v, want errNoTiming", err)
	}
	if m, err := benchGate([]time.Duration{3 * time.Millisecond, time.Millisecond, 2 * time.Millisecond}, time.Second); err != nil || m != 2*time.Millisecond {
		t.Errorf("gate = %v, %v; want the median 2 ms", m, err)
	}
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newFEnv(t, c)
			id, _ := e.createRule(t, spec("published", "SEV2"))
			e.insertRange(t, id, 1, 30, "firing")
			rep := e.replica(t, func(h *Hub) {
				h.lim.snapshotPage, h.lim.frame = 7, 5
				h.hooks.finalQueued = func(string) { time.Sleep(300 * time.Millisecond) }
			})
			cl := e.client(t, rep)
			cl.subscribe("p", nil, nil)
			if _, ok := cl.rawSnapshot("p", 10*time.Second); !ok {
				t.Fatal("no complete snapshot")
			}
			d, err := benchTiming(cl.s)
			if err != nil {
				t.Fatalf("the client has the last frame: %v", err)
			}
			if m, err := benchGate([]time.Duration{d, d, d}, time.Minute); err != nil || m != d {
				t.Errorf("gate = %v, %v; want the recorded %v", m, err, d)
			}
		})
	}
}
