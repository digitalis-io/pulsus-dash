//go:build itest

package feed

import (
	"bytes"
	"strconv"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The subscription lifecycle against a snapshot in flight (#640 code review r1 #1–#3). Each test
// pauses the first snapshot after its first page (one row a page and a frame, so a row is held
// unsent), changes the subscription or its rules, then releases the snapshot.

// snapPause blocks the first snapshotPage call until released.
type snapPause struct {
	once    sync.Once
	reached chan struct{}
	release chan struct{}
}

func newSnapPause() *snapPause {
	return &snapPause{reached: make(chan struct{}), release: make(chan struct{})}
}

func (p *snapPause) hook(string, int) {
	first := false
	p.once.Do(func() { first = true })
	if !first {
		return
	}
	close(p.reached)
	<-p.release
}

// pausedReplica is a hub whose snapshots read one row a page into one-row frames, its first
// snapshot paused after the first page.
func (e *fenv) pausedReplica(t *testing.T) (*replica, *snapPause) {
	t.Helper()
	p := newSnapPause()
	r := e.replica(t, func(h *Hub) {
		h.lim.snapshotPage, h.lim.frame = 1, 1
		h.hooks.snapshotPage = p.hook
	})
	t.Cleanup(func() {
		select {
		case <-p.release:
		default:
			close(p.release)
		}
	})
	return r, p
}

func waitReached(t *testing.T, p *snapPause) {
	t.Helper()
	select {
	case <-p.reached:
	case <-time.After(10 * time.Second):
		t.Fatal("the snapshot did not reach its first page")
	}
}

// ruleOf is the uid of the rule with the lower id (its rows come first in a snapshot).
func lowerFirst(a, b uuid.UUID, ua, ub string) (string, string) {
	if bytes.Compare(a[:], b[:]) < 0 {
		return ua, ub
	}
	return ub, ua
}

// TestUnsubscribeDuringSnapshot (review r1 #1): a subscription unsubscribed while its snapshot is
// paused sends nothing more; its id, reused at once for another rule, gets only the new
// subscription's frames.
func TestUnsubscribeDuringSnapshot(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newFEnv(t, c)
			a, ua := e.createRule(t, spec("unsub-a", "SEV2"))
			b, ub := e.createRule(t, spec("unsub-b", "SEV2"))
			for n := uint64(1); n <= 3; n++ {
				e.insert(t, a, n, "firing")
			}
			e.insert(t, b, 9, "firing")
			rep, p := e.pausedReplica(t)
			cl := e.client(t, rep)
			cl.subscribe("u", []string{ua}, nil)
			waitReached(t, p)
			cl.send(`{"type":"alerts.unsubscribe","id":"u"}`)
			cl.subscribe("u", []string{ub}, nil)
			close(p.release)
			got := cl.quiet(1500 * time.Millisecond)
			last := 0
			for _, m := range got {
				for _, r := range append(m.Rows, m.Upsert...) {
					if r["rule"] == ua {
						t.Errorf("a row of the ended subscription's rule after the unsubscribe: %s", m.raw)
					}
				}
				if m.Type == "alerts.snapshot" && m.Last {
					last++
				}
			}
			var rows []map[string]any
			for _, m := range got {
				rows = append(rows, m.Rows...)
			}
			if last != 1 || len(rows) != 1 || rows[0]["rule"] != ub {
				t.Errorf("after reusing the id: %s; want one complete snapshot of rule b's one row", summary(got))
			}
		})
	}
}

// TestRuleRemovedDuringSnapshot (review r1 #2): a rule deleted while a snapshot holds one of its
// rows unsent: after alerts.ruleRemoved no row of that rule arrives, and the subscription ends
// with a snapshot of the other rule only.
func TestRuleRemovedDuringSnapshot(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newFEnv(t, c)
			a, ua := e.createRule(t, spec("removed-a", "SEV2"))
			b, ub := e.createRule(t, spec("removed-b", "SEV2"))
			for n := uint64(1); n <= 3; n++ {
				e.insert(t, a, n, "firing")
				e.insert(t, b, 10+n, "firing")
			}
			first, other := lowerFirst(a, b, ua, ub)
			rep, p := e.pausedReplica(t)
			cl := e.client(t, rep)
			cl.subscribe("r", []string{ua, ub}, nil)
			waitReached(t, p) // a row of the first rule is held unsent
			etag, _ := strconv.ParseInt(e.super.String("SELECT etag::text FROM alert_rules WHERE uid = $1", first), 10, 64)
			if err := e.rules.DeleteRule(itestCtx(t), e.rc(), first, etag); err != nil {
				t.Fatal(err)
			}
			removed := false
			go func() {
				time.Sleep(500 * time.Millisecond)
				close(p.release)
			}()
			got := cl.until(15*time.Second, "alerts.ruleRemoved", func(m msg) bool { return m.Type == "alerts.ruleRemoved" && m.Rule == first })
			got = append(got, cl.quiet(2*time.Second)...)
			final := map[string]bool{}
			for _, m := range got {
				if m.Type == "alerts.ruleRemoved" {
					removed = true
					continue
				}
				if m.Type == "alerts.snapshot" && m.Reset {
					final = map[string]bool{}
				}
				for _, r := range append(m.Rows, m.Upsert...) {
					if removed && r["rule"] == first {
						t.Errorf("a row of the removed rule after alerts.ruleRemoved: %s", m.raw)
					}
					final[r["rule"].(string)+"/"+r["instance"].(string)] = true
				}
			}
			n := 0
			for k := range final {
				if len(k) > len(other) && k[:len(other)] == other {
					n++
				}
			}
			if !removed || n != 3 {
				t.Errorf("messages %s; want ruleRemoved and the other rule's 3 rows", summary(got))
			}
		})
	}
}

// TestDuplicateSubscription (review r1 #3): a second subscribe with an id in use ends the first
// subscription (its paused snapshot sends nothing more) and answers alerts.error with that id and
// duplicate_subscription; a later subscribe with the id works.
func TestDuplicateSubscription(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newFEnv(t, c)
			id, uid := e.createRule(t, spec("dup", "SEV2"))
			for n := uint64(1); n <= 3; n++ {
				e.insert(t, id, n, "firing")
			}
			rep, p := e.pausedReplica(t)
			cl := e.client(t, rep)
			cl.subscribe("d", []string{uid}, nil)
			waitReached(t, p)
			cl.subscribe("d", []string{uid}, nil)
			close(p.release)
			got := cl.quiet(1500 * time.Millisecond)
			errs := 0
			for _, m := range got {
				switch {
				case m.Type == "alerts.error" && m.ID == "d" && m.Code == "duplicate_subscription":
					errs++
				case m.ID == "d" && errs > 0:
					t.Errorf("a frame of the ended subscription after its error: %s", m.raw)
				}
			}
			if errs != 1 {
				t.Fatalf("messages %s; want one alerts.error duplicate_subscription for d", summary(got))
			}
			cl.subscribe("d", []string{uid}, nil)
			_, _, rows := cl.snapshot("d", 10*time.Second)
			if len(rows) != 3 {
				t.Errorf("a new subscription with the id: %d rows, want 3", len(rows))
			}
		})
	}
}
